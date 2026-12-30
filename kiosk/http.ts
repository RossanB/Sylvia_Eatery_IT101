import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createSession, lockedOut, passwordMatches, readCredential, readSession, registerFailure, type SessionRow } from "./auth.js";
import type { KioskHandle } from "./db.js";
import { LedgerError, addAlias, cancelImport, clock, completePosTask, correctShift, decideCount, editProduct, exportImportReview, findByBarcode, guardClock, manilaDay, observeClock, postCount, postOpening, postProduction, postReceipt, postRemoval, recoverClock, reselectImport, resumeImport, reviewImport, reverseMovement, saveActiveProduct, saveClosing, saveDraft, setCost, setRestockTarget, setTracking, setUnit, stageImport, toggleBreak, toggleRestock } from "./ledger.js";
import type { CloudApi } from "./cloud.js";
import { describeConflictValues, reconcileConflict, refuseUnversionedImportCommand, releaseUnversionedImportReview, syncBanner } from "./sync.js";

let syncRunner: ((db: KioskSqlite) => Promise<void>) | null = null;
let syncConfigured = false;
let deviceCloud: CloudApi | null = null;

export function setSyncRunner(runner: ((db: KioskSqlite) => Promise<void>) | null, configured = false, cloud: CloudApi | null = null): void {
  syncRunner = runner;
  syncConfigured = configured;
  deviceCloud = cloud;
}

type Ready = { handle: KioskHandle | null };

function send(response: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    ...extra,
  });
  response.end(payload);
}

function cookie(header: string | undefined): string {
  const match = header?.match(/(?:^|;\s*)sylvia_session=([^;]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : "";
}

function readBody(request: http.IncomingMessage, maxBytes = 64_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) { reject(new LedgerError("That request is too large.")); return; }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (chunks.length === 0) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>); }
      catch (error) { reject(error); }
    });
    request.on("error", reject);
  });
}

function denied(status: "unauthenticated" | "locked") {
  return {
    ok: false,
    error: status === "locked" ? "This session is locked." : "Sign in first.",
    signedIn: false,
    role: "staff",
    displayName: "",
    sessionStatus: status,
    mode: "kiosk",
    people: [],
    products: [],
    movements: [],
    stocktakes: [],
    posTasks: [],
    attendance: { events: [] },
    restockChecked: {},
    notice: null,
  };
}

function snapshot(handle: KioskHandle, session: SessionRow) {
  const db = handle.db;
  const staff = session.role !== "admin";
  const products = db.prepare(staff
    ? "select id, sku, name, status, base_unit, track_stock, selling_price_centavos, barcode, source_label, record_version, category, review_note from products where status = 'active'"
    : "select id, sku, name, status, base_unit, track_stock, selling_price_centavos, barcode, source_label, record_version, category, review_note from products where status != 'archived'"
  ).all() as Array<Record<string, unknown>>;
  const batches = db.prepare("select * from stock_batches").all() as Array<Record<string, unknown>>;
  const movements = db.prepare("select * from stock_movements order by created_at").all() as Array<Record<string, unknown>>;
  const counts = db.prepare(staff
    ? "select * from count_submissions where submitter_id = ?"
    : "select * from count_submissions"
  ).all(...(staff ? [session.identity_id] : [])) as Array<Record<string, unknown>>;
  const people = db.prepare(staff
    ? "select id, display_name, active from identities where id = ?"
    : "select id, display_name, active from identities"
  ).all(...(staff ? [session.identity_id] : [])) as Array<{ id: string; display_name: string; active: number }>;
  const shifts = db.prepare(staff
    ? "select id, employee_id, clock_in, clock_out from attendance_shifts where employee_id = ?"
    : "select id, employee_id, clock_in, clock_out from attendance_shifts"
  ).all(...(staff ? [session.employee_id] : [])) as Array<{ id: string; employee_id: string; clock_in: string | null; clock_out: string | null }>;
  const events = db.prepare("select id, employee_id, event_type, occurred_at from attendance_events where employee_id = ? order by occurred_at desc")
    .all(session.employee_id) as Array<{ id: string; employee_id: string; event_type: string; occurred_at: string }>;
  const visibleShifts = shifts;
  const shiftIds = visibleShifts.map((shift) => shift.id);
  const breaks = shiftIds.length === 0
    ? []
    : db.prepare(`select id, shift_id, started_at, ended_at from attendance_breaks where shift_id in (${shiftIds.map(() => "?").join(",")})`).all(...shiftIds) as Array<{ id: string; shift_id: string; started_at: string; ended_at: string | null }>;
  const closing = staff ? undefined : db.prepare("select * from closing_days where business_date = ?").get(manilaDay()) as { day_status: string; checklist: string; sync_status: string } | undefined;
  const tasks = staff ? [] : db.prepare("select * from pos_tasks").all() as Array<{ id: string; product_id: string; status: string }>;
  const restock = staff ? [] : db.prepare("select id, checked, target_quantity from restock_items").all() as Array<{ id: string; checked: number; target_quantity: number | null }>;
  const aliases = staff ? [] : db.prepare("select product_id, alias from product_aliases").all() as Array<{ product_id: string; alias: string }>;
  const units = staff ? [] : db.prepare("select product_id, pack_factor from product_units").all() as Array<{ product_id: string; pack_factor: number }>;
  const costs = staff ? [] : db.prepare("select product_id, cost_centavos from product_costs").all() as Array<{ product_id: string; cost_centavos: number | null }>;
  const priceHistory = staff ? [] : db.prepare("select price_history.id, price_history.product_id, price_history.old_centavos, price_history.new_centavos, price_history.created_at, identities.display_name as actor_name from price_history left join identities on identities.id = price_history.actor_id").all() as Array<{ id: string; product_id: string; old_centavos: number | null; new_centavos: number | null; created_at: string; actor_name: string | null }>;
  const pendingEvents = staff ? 0 : (db.prepare("select count(*) as n from outbox where status = 'pending' and generation = (select generation from device_state where id = 1)").get() as { n: number }).n;
  const rejectedEvents = staff ? 0 : (db.prepare("select count(*) as n from outbox where status in ('rejected', 'conflict') and generation = (select generation from device_state where id = 1)").get() as { n: number }).n;
  const imports = staff ? [] : db.prepare("select id, import_type, source_name, file_name, status, row_count, source_state from import_jobs order by created_at").all() as Array<{ id: string; import_type: string; source_name: string; file_name: string; status: string; row_count: number; source_state: string }>;
  const importRows = staff ? [] : db.prepare("select id, job_id, row_number, normalized, match_status, review_status, duplicate_note, draft_id, record_version from import_rows order by row_number").all() as Array<{ id: string; job_id: string; row_number: number; normalized: string; match_status: string; review_status: string; duplicate_note: string | null; draft_id: string | null; record_version: number }>;
  const names = new Map(products.map((item) => [String(item.id), String(item.name)]));
  const open = shifts.find((shift) => shift.employee_id === session.employee_id && shift.clock_out === null);
  const openBreak = open ? breaks.find((item) => item.shift_id === open.id && item.ended_at === null) : undefined;
  const checklist = closing ? JSON.parse(closing.checklist) as Record<string, unknown> : {};
  return {
    signedIn: true,
    role: session.role,
    displayName: session.display_name,
    sessionStatus: "ready",
    mode: "kiosk",
    people: people.map((person) => ({ profileId: person.id, displayName: person.display_name, disabled: person.active === 0 })),
    openShiftId: open?.id ?? null,
    openShiftCount: visibleShifts.filter((shift) => shift.clock_out === null).length,
    products: products.map((item) => ({
      id: item.id, sku: item.sku ?? null, sourceLabel: item.source_label ?? item.name, name: item.name, category: item.category,
      status: item.status, reviewStatus: item.status === "draft" ? "needs_review" : null, reviewNote: item.review_note ?? null, reviewHistory: [],
      sellingPriceCentavos: item.selling_price_centavos, onHand: (db.prepare("select quantity from stock_balances where product_id = ?").get(item.id) as { quantity: number | null } | undefined)?.quantity ?? null,
      trackingEnabled: item.track_stock === 1, restockTarget: restock.find((line) => line.id === item.id)?.target_quantity ?? null,
      batches: batches.filter((batch) => batch.product_id === item.id).map((batch) => ({ id: batch.id, quantityBase: batch.quantity, expiryOn: batch.expires_on, receivedAt: batch.created_at ?? "" })),
      baseUnit: item.base_unit, origin: "database", recordVersion: item.record_version, barcode: item.barcode ?? null,
      aliases: aliases.filter((alias) => alias.product_id === item.id).map((alias) => alias.alias),
      packFactor: units.find((unit) => unit.product_id === item.id)?.pack_factor ?? null,
      ...(staff ? {} : {
        costCentavos: costs.find((cost) => cost.product_id === item.id)?.cost_centavos ?? null,
        priceHistory: priceHistory.filter((row) => row.product_id === item.id).map((row) => ({ id: row.id, oldCentavos: row.old_centavos, newCentavos: row.new_centavos, at: row.created_at, actorName: row.actor_name })),
      }),
    })),
    movements: movements.map((item) => ({
      id: item.id, productId: item.product_id, type: String(item.movement_type).replace("stock_", ""), quantityBase: item.quantity,
      note: item.note ?? "", at: item.created_at, appliesToOnHand: item.affects_balance === 1, submissionId: null,
    })),
    inventoryRevision: 0,
    stocktakes: counts.map((item) => {
      const recorded = item.recorded_quantity === undefined || item.recorded_quantity === null ? null : Number(item.recorded_quantity);
      const submitted = Number(item.counted);
      return {
        id: item.id, productId: item.product_id, productName: names.get(String(item.product_id)) ?? "",
        recordedQuantity: recorded, submittedQuantity: submitted,
        difference: recorded === null ? null : submitted - recorded, at: item.created_at, revision: item.inventory_revision, status: item.status,
      };
    }),
    posTasks: tasks.map((task) => {
      const history = priceHistory.find((row) => row.id === task.id);
      return {
        id: task.id, productId: task.product_id, productName: names.get(task.product_id) ?? "",
        oldPriceCentavos: history?.old_centavos ?? null, newPriceCentavos: history?.new_centavos ?? null, done: task.status === "done",
        at: history?.created_at ?? null, actorName: history?.actor_name ?? null,
      };
    }),
    attendance: {
      shifts: visibleShifts.map((shift) => ({ id: shift.id, employeeId: shift.employee_id, clockIn: shift.clock_in, clockOut: shift.clock_out })),
      events: events.map((item) => ({
        id: item.id,
        kind: item.event_type.replace("attendance_", "").replace("clock_", "").replace("break_start", "break-start").replace("break_end", "break-end"),
        at: item.occurred_at,
        reason: null,
      })),
    },
    shift: openBreak ? "break" : open ? "on" : "off",
    closing: {
      posImported: checklist.posImported === true, importSkipped: checklist.importSkipped === true, skipReason: String(checklist.skipReason ?? ""),
      pendingProductsNoted: checklist.pendingProductsNoted === true, spoilageNoted: checklist.spoilageNoted === true,
      shiftsChecked: checklist.shiftsChecked === true, shiftException: Boolean(checklist.shiftExceptionReason),
      shiftExceptionReason: String(checklist.shiftExceptionReason ?? ""), backupNoted: checklist.backupNoted === true,
      note: "", dayClosed: closing?.day_status === "closed",
      closingEventStatus: closing?.sync_status ?? "unsynced", pendingEvents, rejectedEvents,
    },
    imports: imports.map((job) => ({
      ...job,
      rows: importRows.filter((row) => row.job_id === job.id).map((row) => {
        const normalized = JSON.parse(row.normalized) as { name?: string | null; barcode?: string | null; code?: string | null };
        const draftName = row.draft_id ? (db.prepare("select name from products where id = ?").get(row.draft_id) as { name: string } | undefined)?.name : undefined;
        const name = normalized.name || draftName || (normalized.code ? `Incomplete: ${normalized.code}` : normalized.barcode ? `Incomplete: ${normalized.barcode}` : "");
        const note = row.duplicate_note?.startsWith("possible:") ? null : row.duplicate_note;
        return { id: row.id, rowNumber: row.row_number, name, matchStatus: row.match_status, reviewStatus: row.review_status, note, draftId: row.draft_id, recordVersion: row.record_version };
      }),
    })),
    restockChecked: Object.fromEntries(restock.map((item) => [item.id, item.checked === 1])),
    notice: null,
    lastSuccessfulSyncAt: (db.prepare("select last_successful_sync_at from device_state where id = 1").get() as { last_successful_sync_at: string | null }).last_successful_sync_at,
    syncBanner: syncBanner(db),
    conflicts: (db.prepare(`select conflicts.id, conflicts.reason, conflicts.record_id as recordId, conflicts.status,
        conflicts.event_id as eventId, conflicts.command_id as commandId, conflicts.local_value as localValue, conflicts.remote_value as remoteValue,
        coalesce(outbox.cloud_void_confirmed, 0) as cloudVoidConfirmed, outbox.event_type as eventType
      from sync_conflicts conflicts left join outbox on outbox.event_id = conflicts.event_id where conflicts.status = 'open'`).all() as Array<{ id: string; reason: string; recordId: string | null; status: string; eventId: string | null; commandId: string | null; localValue: string | null; remoteValue: string | null; cloudVoidConfirmed: number; eventType: string | null }>).map((row) => {
      const described = describeConflictValues(row.localValue, row.remoteValue, staff ? "staff" : "admin");
      const recordName = row.recordId ? (db.prepare("select name from products where id = ?").get(row.recordId) as { name: string } | undefined)?.name ?? null : null;
      return {
        id: row.id, reason: row.reason, recordId: row.recordId, recordName, status: row.status, eventId: row.eventId,
        eventType: row.eventType, commandId: row.commandId, commandType: described.commandType, cloudVoidConfirmed: row.cloudVoidConfirmed,
        localSummary: described.localSummary, remoteSummary: described.remoteSummary,
      };
    }),
  };
}

function requireHost(request: http.IncomingMessage, port: number): string | null {
  if (request.headers.host !== `127.0.0.1:${port}`) return "This request was rejected.";
  return null;
}

function requireMutation(request: http.IncomingMessage, port: number): string | null {
  const origin = request.headers.origin;
  const marker = request.headers["x-sylvia-request"];
  if (requireHost(request, port) || origin !== `http://127.0.0.1:${port}` || marker !== "1") return "This request was rejected.";
  return null;
}

export function createKioskServer(ready: Ready, port: number, staticDir: string): http.Server {
  const server = http.createServer(async (request, response) => {
    const bound = server.address();
    const livePort = typeof bound === "object" && bound ? bound.port : port;
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    try {
      if (request.method === "GET" && url.pathname === "/api/health") {
        send(response, 200, { ok: true, ready: Boolean(ready.handle?.ready) });
        return;
      }
      if (!ready.handle?.ready) { send(response, 503, { ok: false, error: "The kiosk is not ready." }); return; }
      const handle = ready.handle;
      if (request.method === "GET" && url.pathname === "/api/ready") { send(response, 200, { ok: true, ready: true }); return; }
      const session = readSession(handle.db, cookie(request.headers.cookie));
      if (request.method === "POST" && url.pathname === "/api/session/sign-in") {
        const rejected = requireMutation(request, livePort);
        if (rejected) { send(response, 403, { ok: false, error: rejected }); return; }
        const body = await readBody(request);
        const loginName = String(body.loginName ?? "");
        const password = String(body.password ?? "");
        if (lockedOut(handle.db, loginName)) { send(response, 429, { ok: false, error: "Sign-in is temporarily locked." }); return; }
        try { observeClock(handle.db); } catch (error) { send(response, 409, { ok: false, error: error instanceof Error ? error.message : "Clock hold." }); return; }
        const identity = handle.db.prepare("select id from identities where login_name = ? and active = 1").get(loginName) as { id: string } | undefined;
        const secret = identity ? readCredential(handle.db, identity.id) : undefined;
        if (!identity || !secret || !passwordMatches(password, secret.password_salt, secret.password_hash)) {
          registerFailure(handle.db, loginName);
          send(response, 401, { ok: false, error: "The login name or password is not valid." });
          return;
        }
        let token: string;
        try { token = createSession(handle.db, identity.id); }
        catch (error) { send(response, 401, { ok: false, error: error instanceof Error ? error.message : "The offline verifier has expired." }); return; }
        send(response, 200, { ok: true }, { "set-cookie": `sylvia_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/` });
        return;
      }
      if (request.method === "POST" && (url.pathname === "/api/session/sign-out" || url.pathname === "/api/session/lock" || url.pathname === "/api/session/unlock")) {
        const rejected = requireMutation(request, livePort);
        if (rejected || !session) { send(response, 401, { ok: false, error: rejected ?? "Sign in first." }); return; }
        if (url.pathname === "/api/session/sign-out") {
          handle.db.prepare("delete from sessions where token_hash = ?").run(session.token_hash);
          send(response, 200, { ok: true }, { "set-cookie": "sylvia_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" });
          return;
        }
        if (url.pathname === "/api/session/lock") {
          handle.db.prepare("update sessions set locked = 1 where token_hash = ?").run(session.token_hash);
          send(response, 200, { ok: true });
          return;
        }
        const body = await readBody(request);
        if (lockedOut(handle.db, session.login_name)) { send(response, 429, { ok: false, error: "Sign-in is temporarily locked." }); return; }
        try { guardClock(handle.db); } catch (error) { send(response, 409, { ok: false, error: error instanceof Error ? error.message : "The kiosk clock is behind the last observed time." }); return; }
        const secret = readCredential(handle.db, session.identity_id);
        if (!secret || !passwordMatches(String(body.password ?? ""), secret.password_salt, secret.password_hash)) {
          registerFailure(handle.db, session.login_name);
          send(response, 401, { ok: false, error: "The login name or password is not valid." });
          return;
        }
        let token: string;
        try { token = createSession(handle.db, session.identity_id); }
        catch (error) { send(response, 401, { ok: false, error: error instanceof Error ? error.message : "The offline verifier has expired." }); return; }
        send(response, 200, { ok: true }, { "set-cookie": `sylvia_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/` });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/sync") {
        const rejected = requireMutation(request, livePort);
        if (rejected || !session) { send(response, 401, { ok: false, error: rejected ?? "Sign in first." }); return; }
        if (!syncRunner) handle.db.prepare("update device_state set sync_phase = 'unavailable', sync_error = ? where id = 1").run("The cloud is not configured.");
        else await syncRunner(handle.db);
        send(response, 200, { ok: true, syncBanner: syncBanner(handle.db) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/sync/reconcile") {
        const rejected = requireMutation(request, livePort);
        if (rejected || !session) { send(response, 401, { ok: false, error: rejected ?? "Sign in first." }); return; }
        if (session.role !== "admin") { send(response, 403, { ok: false, error: "Only an admin can reconcile a conflict." }); return; }
        const body = await readBody(request);
        const action = body.action;
        const conflictId = String(body.conflictId ?? "");
        const reason = String(body.reason ?? "");
        if (action === "release-unversioned-import-review") {
          if (!deviceCloud) { send(response, 200, { ok: true, held: true }); return; }
          const result = await releaseUnversionedImportReview(handle.db, deviceCloud, session.identity_id, { conflictId, reason });
          send(response, 200, result);
          return;
        }
        if (action === "refuse-unversioned-import-command") {
          if (!deviceCloud) { send(response, 200, { ok: true, held: true }); return; }
          const result = await refuseUnversionedImportCommand(handle.db, deviceCloud, session.identity_id, { conflictId, reason });
          send(response, 200, result);
          return;
        }
        if (action !== "correct" && action !== "void" && action !== "accept-remote") {
          send(response, 422, { ok: false, error: "Choose correct, void, or accept the remote record." });
          return;
        }
        const result = reconcileConflict(handle.db, session.identity_id, {
          conflictId, reason, action,
          replacement: body.replacement && typeof body.replacement === "object" ? body.replacement as Record<string, unknown> : undefined,
        });
        send(response, 200, result);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/state") {
        if (requireHost(request, livePort)) { send(response, 403, denied("unauthenticated")); return; }
        const current = readSession(handle.db, cookie(request.headers.cookie));
        if (!current || current.locked) { send(response, current?.locked ? 423 : 401, denied(current?.locked ? "locked" : "unauthenticated")); return; }
        try { guardClock(handle.db); } catch (error) { send(response, 409, { ok: false, error: error instanceof Error ? error.message : "The kiosk clock is behind the last observed time.", signedIn: false, sessionStatus: "unavailable", products: [], movements: [], attendance: { events: [] } }); return; }
        send(response, 200, snapshot(handle, current));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/clock-recovery") {
        const rejected = requireMutation(request, livePort);
        if (rejected) { send(response, 403, { ok: false, error: rejected }); return; }
        const body = await readBody(request);
        const loginName = String(body.loginName ?? "");
        const password = String(body.password ?? "");
        if (lockedOut(handle.db, loginName)) { send(response, 429, { ok: false, error: "Sign-in is temporarily locked." }); return; }
        const identity = handle.db.prepare("select id, role, active from identities where login_name = ?").get(loginName) as { id: string; role: string; active: number } | undefined;
        const secret = identity ? readCredential(handle.db, identity.id) : undefined;
        if (!identity || identity.active !== 1 || identity.role !== "admin" || !secret || !passwordMatches(password, secret.password_salt, secret.password_hash)) {
          registerFailure(handle.db, loginName);
          send(response, 401, { ok: false, error: "The login name or password is not valid." });
          return;
        }
        recoverClock(handle.db, identity.id, String(body.reason ?? ""));
        send(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/imports/export") {
        if (requireHost(request, livePort) || !session || session.role !== "admin") { send(response, 403, { ok: false, error: "Only an admin can review an import." }); return; }
        const csv = exportImportReview(handle.db, session, text(url.searchParams.get("jobId"), "An import"));
        response.writeHead(200, { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" });
        response.end(csv);
        return;
      }
      if (request.method !== "POST") {
        if (request.method === "GET") { serveStatic(staticDir, url.pathname, response); return; }
        send(response, 405, { ok: false, error: "Method not allowed." });
        return;
      }
      const rejected = requireMutation(request, livePort);
      if (rejected || !session || session.locked) { send(response, session?.locked ? 423 : 403, denied(session?.locked ? "locked" : "unauthenticated")); return; }
      const body = await readBody(request, url.pathname.startsWith("/api/imports") ? 2_200_000 : 64_000);
      const current = readSession(handle.db, cookie(request.headers.cookie));
      if (!current || current.locked) { send(response, current?.locked ? 423 : 401, denied(current?.locked ? "locked" : "unauthenticated")); return; }
      const operationId = String(body.operationId ?? "");
      if (!operationId) { send(response, 422, { ok: false, error: "This action needs an operation id." }); return; }
      const result = dispatch(handle, current, url.pathname, operationId, body);
      if (url.pathname === "/api/closing" && result && typeof result === "object" && "ok" in result && result.ok && syncConfigured && syncRunner) {
        try { await syncRunner(handle.db); } catch { /* Closing is already saved. */ }
      }
      send(response, 200, result);
    } catch (error) {
      const message = error instanceof LedgerError ? error.message : "The kiosk could not complete that request.";
      send(response, error instanceof LedgerError ? 422 : 500, { ok: false, error: message });
    }
  });
  return server;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new LedgerError(`${label} is required.`);
  return value.trim();
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new LedgerError("That request is not valid.");
  return value;
}

function wholeNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new LedgerError(`${label} must be a whole number.`);
  return value;
}

function flag(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new LedgerError("That confirmation is not valid.");
  return value;
}

function money(value: unknown): number | null | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) throw new LedgerError("That amount is not a whole number of centavos.");
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== "string") throw new LedgerError(`${label} is not valid.`);
  const match = allowed.find((item) => item === value);
  if (!match) throw new LedgerError(`${label} is not valid.`);
  return match;
}

function requiredFlag(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new LedgerError(`${label} is not valid.`);
  return value;
}

function receiptLine(value: unknown): { productId: string; quantity: number; note: string; expiresOn?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LedgerError("That receipt line is not valid.");
  const line = value as Record<string, unknown>;
  const expiresOn = optionalText(line.expiresOn);
  return { productId: text(line.productId, "A product"), quantity: wholeNumber(line.quantity, "A quantity"), note: optionalText(line.note) ?? "", expiresOn };
}

function mappingBody(value: unknown): { name?: string; barcode?: string; code?: string; category?: string; quantity?: string; amount?: string; transactionId?: string; lineId?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const next: { name?: string; barcode?: string; code?: string; category?: string; quantity?: string; amount?: string; transactionId?: string; lineId?: string } = {};
  for (const key of ["name", "barcode", "code", "category", "quantity", "amount", "transactionId", "lineId"] as const) {
    if (typeof source[key] === "string" && source[key].trim() !== "") next[key] = source[key].trim();
  }
  return next;
}

function checklistBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LedgerError("That checklist is not valid.");
  const source = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const key of ["posImported", "importSkipped", "pendingProductsNoted", "spoilageNoted", "shiftsChecked", "backupNoted", "shiftException"]) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== "boolean") throw new LedgerError("That checklist is not valid.");
    next[key] = source[key];
  }
  for (const key of ["skipReason", "shiftExceptionReason", "note"]) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== "string") throw new LedgerError("That checklist is not valid.");
    next[key] = source[key];
  }
  return next;
}

function dispatch(handle: KioskHandle, session: SessionRow, pathname: string, operationId: string, body: Record<string, unknown>) {
  const db = handle.db;
  if (pathname === "/api/products") {
    const productId = text(body.productId, "A product");
    const seen = db.prepare("select operation_type from operation_results where operation_id = ?").get(operationId) as { operation_type: string | null } | undefined;
    const exists = Boolean(db.prepare("select 1 from products where id = ?").get(productId));
    const edit = seen?.operation_type === "product_edit" || (exists && seen?.operation_type !== "draft_upsert");
    if (edit) {
      return editProduct(db, session, {
        operationId, productId, name: text(body.name, "A product name"),
        category: optionalText(body.category), barcode: optionalText(body.barcode),
        priceCentavos: money(body.priceCentavos), confirmZero: flag(body.confirmZero), reviewNote: optionalText(body.reviewNote),
      });
    }
    return saveDraft(db, session, { operationId, productId, name: text(body.name, "A product name"), sourceLabel: optionalText(body.sourceLabel) ?? text(body.name, "A product name") });
  }
  if (pathname === "/api/products/active") return saveActiveProduct(db, session, { operationId, productId: text(body.productId, "A product"), name: text(body.name, "A product name"), priceCentavos: money(body.priceCentavos) ?? null, category: optionalText(body.category) ?? "" });
  if (pathname === "/api/stock/receipt") {
    const lines = Array.isArray(body.lines) ? body.lines.map(receiptLine) : [receiptLine(body)];
    return postReceipt(db, session, { operationId, lines });
  }
  if (pathname === "/api/stock/production") {
    const lines = Array.isArray(body.lines) ? body.lines.map(receiptLine) : [receiptLine(body)];
    return postProduction(db, session, { operationId, lines });
  }
  if (pathname === "/api/products/cost") return setCost(db, session, { operationId, productId: text(body.productId, "A product"), costCentavos: money(body.costCentavos) ?? null, confirmZero: flag(body.confirmZero) });
  if (pathname === "/api/products/alias") return addAlias(db, session, { operationId, productId: text(body.productId, "A product"), alias: text(body.alias, "An alias") });
  if (pathname === "/api/products/unit") return setUnit(db, session, { operationId, productId: text(body.productId, "A product"), packFactor: wholeNumber(body.packFactor, "A pack factor") });
  if (pathname === "/api/products/barcode") {
    const found = findByBarcode(db, text(body.barcode, "A barcode"));
    if (!found) throw new LedgerError("No product uses that barcode.");
    return { ok: true as const, ...found };
  }
  if (pathname === "/api/stock/removal") return postRemoval(db, session, { operationId, productId: text(body.productId, "A product"), quantity: wholeNumber(body.quantity, "A quantity"), note: optionalText(body.note) ?? "", type: oneOf(body.type, ["damage", "spoilage", "supplier_return", "manual_removal"], "A removal") });
  if (pathname === "/api/stock/opening") return postOpening(db, session, { operationId, productId: text(body.productId, "A product"), counted: wholeNumber(body.counted, "A count"), confirmZero: flag(body.confirmZero) });
  if (pathname === "/api/stock/count") return postCount(db, session, { operationId, submissionId: optionalText(body.submissionId) ?? crypto.randomUUID(), productId: text(body.productId, "A product"), counted: wholeNumber(body.counted, "A count"), confirmZero: flag(body.confirmZero) });
  if (pathname === "/api/stock/decision") return decideCount(db, session, { operationId, submissionId: text(body.submissionId, "A count"), decision: oneOf(body.decision, ["approved", "rejected"], "A decision"), reason: optionalText(body.reason) });
  if (pathname === "/api/stock/reversal") return reverseMovement(db, session, { operationId, movementId: text(body.movementId, "A movement") });
  if (pathname === "/api/attendance/clock") return clock(db, session, { operationId, kind: oneOf(body.kind, ["in", "out"], "A clock action") });
  if (pathname === "/api/attendance/break") return toggleBreak(db, session, { operationId });
  if (pathname === "/api/attendance/correction") return correctShift(db, session, { operationId, shiftId: text(body.shiftId, "A shift"), reason: text(body.reason, "A reason"), clockIn: text(body.clockIn, "A clock-in"), clockOut: optionalText(body.clockOut) ?? null, breakEnd: optionalText(body.breakEnd) ?? null });
  if (pathname === "/api/closing") return saveClosing(db, session, { operationId, dayStatus: oneOf(body.dayStatus, ["open", "closed"], "A day status"), checklist: checklistBody(body.checklist), reason: optionalText(body.reason) });
  if (pathname === "/api/clock-recovery") { recoverClock(db, session.identity_id, text(body.reason, "A reason")); return { ok: true }; }
  if (pathname === "/api/restock") return toggleRestock(db, session, { operationId, id: text(body.id, "A restock line"), label: optionalText(body.label) });
  if (pathname === "/api/restock-target") return setRestockTarget(db, session, { operationId, id: text(body.id, "A restock line"), label: optionalText(body.label), target: body.target === null ? null : wholeNumber(body.target, "A reorder target") });
  if (pathname === "/api/imports/stage") return stageImport(db, session, {
    operationId, importType: oneOf(body.importType, ["catalog", "sales", "inventory_balance", "unsupported"], "An import type"),
    sourceName: text(body.sourceName, "A source"), fileName: text(body.fileName, "A file name"),
    delimiter: oneOf(body.delimiter, [",", ";", "\t"], "A delimiter"), text: text(body.text, "A file"),
    mapping: mappingBody(body.mapping), sourceDir: handle.dataDir,
  });
  if (pathname === "/api/imports/cancel") return cancelImport(db, session, { operationId, jobId: text(body.jobId, "An import"), sourceDir: handle.dataDir });
  if (pathname === "/api/imports/resume") return resumeImport(db, session, { operationId, jobId: text(body.jobId, "An import"), sourceDir: handle.dataDir });
  if (pathname === "/api/imports/reselect") return reselectImport(db, session, { operationId, jobId: text(body.jobId, "An import"), text: text(body.text, "A file"), sourceDir: handle.dataDir });
  if (pathname === "/api/imports/review") return reviewImport(db, session, { operationId, rowId: text(body.rowId, "An import row"), action: oneOf(body.action, ["approve", "link", "reject"], "A review"), productId: optionalText(body.productId), expectedVersion: wholeNumber(body.expectedVersion, "A review version") });
  if (pathname === "/api/tracking") return setTracking(db, session, { operationId, productId: text(body.productId, "A product"), enabled: requiredFlag(body.enabled, "Tracking") });
  if (pathname === "/api/pos-task") return completePosTask(db, session, { operationId, id: text(body.id, "A task") });
  throw new LedgerError("That action is not available.");
}

function serveStatic(staticDir: string, pathname: string, response: http.ServerResponse): void {
  let relative = pathname.replace(/^\/+/, "");
  if (relative === "" || relative.endsWith("/")) relative += "index.html";
  else if (!path.extname(relative)) relative += "/index.html";
  const file = path.resolve(staticDir, relative);
  const root = path.resolve(staticDir);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    response.writeHead(404, { "cache-control": "no-store" });
    response.end("Not found");
    return;
  }
  response.writeHead(200, { "cache-control": "no-store" });
  fs.createReadStream(file).pipe(response);
}
