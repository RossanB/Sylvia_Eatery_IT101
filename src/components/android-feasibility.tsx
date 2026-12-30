"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { androidFeasibility } from "@/adapters/android-store";
import type { FeasibilitySnapshot } from "@/adapters/android-sqlite";
import { usePreview } from "@/components/preview-provider";
import { AppFrame } from "@/components/shell";
import { Button, Field, PageIntro, Panel, StatusBlock, controlClass } from "@/components/ui";
import { pendingActionMessage, pendingHistoryMessage } from "@/domain/android-pending-status";
import { formatPeso } from "@/domain/format";

function useSnapshot() {
  const preview = usePreview();
  const [snapshot, setSnapshot] = useState<FeasibilitySnapshot | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (preview.sessionStatus !== "ready") return;
    const api = androidFeasibility();
    if (!api) return;
    void api.snapshot().then(setSnapshot).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : "The feasibility snapshot could not be read.");
    });
  }, [preview.inventoryRevision, preview.sessionStatus]);
  return { preview, snapshot, error };
}

export function AndroidHome() {
  const { preview, snapshot, error } = useSnapshot();
  if (preview.sessionStatus === "error") {
    return (
      <main className="mx-auto grid min-h-screen w-full max-w-md content-center gap-4 px-4 pt-[var(--sylvia-safe-top)] pr-[var(--sylvia-safe-right)] pb-[var(--sylvia-safe-bottom)] pl-[var(--sylvia-safe-left)]">
        <PageIntro eyebrow="Android feasibility" title="Configuration failed" text={preview.notice ?? "The native Android store is unavailable."} />
        <StatusBlock title="No fallback mode" text="Preview, kiosk, and hosted mode are not used when the Android bridge is missing." />
      </main>
    );
  }
  return (
    <AppFrame>
      <PageIntro
        eyebrow="Android feasibility"
        title="Sylvia Feasibility"
        text="This debug application is not the production shop app. Records are synthetic. Changes are saved on this device and have not been synchronized."
      />
      {preview.sessionStatus === "loading" ? <StatusBlock title="Opening native storage" text="Reading the bundled application and the device database." /> : null}
      {error ? <StatusBlock title="Snapshot failed" text={error} /> : null}
      <div className="grid gap-3">
        <Panel>
          <p className="text-xs text-ink">Presentation</p>
          <p className="font-display text-2xl">{preview.role === "staff" ? "Synthetic staff" : "Synthetic administrator"}</p>
          <p className="mt-2 text-sm text-ink">This role switch is labeled synthetic. It is not production role enforcement.</p>
        </Panel>
        <Panel>
          <p className="text-xs text-ink">Restart persistence</p>
          <p className="text-sm">Last open: {snapshot?.lastRestartAt ?? "Not recorded yet"}</p>
          <p className="text-sm">Schema version: {snapshot?.schemaVersion ?? "…"}</p>
          <p className="text-sm">Pending local operations: {snapshot ? snapshot.pending.length : "…"}</p>
        </Panel>
        <Panel>
          <p className="text-sm">Last sync: not part of this prototype. Last count is the synthetic on-hand value after a local write.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link href="/inventory" className="inline-flex min-h-11 items-center rounded-full bg-terracotta px-4 text-sm font-semibold text-cream">Open inventory</Link>
            <Link href="/feasibility/proof" className="inline-flex min-h-11 items-center rounded-full bg-paper px-4 text-sm font-semibold ring-1 ring-line">Pending operation</Link>
            <Link href="/feasibility/csv" className="inline-flex min-h-11 items-center rounded-full bg-paper px-4 text-sm font-semibold ring-1 ring-line">Choose a CSV</Link>
          </div>
        </Panel>
      </div>
    </AppFrame>
  );
}

export function AndroidInventory() {
  const { preview, snapshot } = useSnapshot();
  return (
    <AppFrame>
      <PageIntro eyebrow="Synthetic inventory" title="Inventory" text="These rows come from native SQLite. Unknown quantity stays distinct from a counted zero. Prices that are not set stay distinct from ₱0.00." />
      <div className="grid gap-3">
        {(snapshot?.products ?? preview.products.map((product) => ({
          id: product.id,
          name: product.name,
          barcode: product.barcode ?? "",
          sellingPriceCentavos: product.sellingPriceCentavos,
          onHand: product.onHand,
          counted: product.onHand !== null,
          upgradeNote: product.reviewNote,
        }))).map((product) => (
          <Panel key={product.id}>
            <p className="font-semibold">{product.name}</p>
            <p className="text-sm text-ink">Barcode {product.barcode}</p>
            <p className="text-sm">{product.sellingPriceCentavos == null ? "Price not set" : formatPeso(product.sellingPriceCentavos)}</p>
            <p className="text-sm">{product.counted ? `In stock: ${product.onHand}` : "Not counted"}</p>
            {product.upgradeNote ? <p className="text-sm text-ink">Upgrade note: {product.upgradeNote}</p> : null}
          </Panel>
        ))}
      </div>
    </AppFrame>
  );
}

export function AndroidProof() {
  const { preview, snapshot } = useSnapshot();
  const [actionMessage, setActionMessage] = useState("");
  const [secret, setSecret] = useState("synthetic-keystore-value");
  const pendingCount = snapshot?.pending.length ?? 0;
  const historyMessage = snapshot ? pendingHistoryMessage(pendingCount) : "Reading saved changes on this device.";
  if (preview.role === "staff") {
    return (
      <AppFrame>
        <PageIntro eyebrow="Synthetic staff" title="Pending status" text="Staff presentation can see that a local operation is pending. Administrator proof tools stay hidden." />
        <Panel>
          <p className="text-sm">{historyMessage}</p>
          <p className="text-sm">Pending local operations: {snapshot ? pendingCount : "…"}</p>
          <p className="text-sm">This prototype does not upload. Saved changes stay on this device and have not been synchronized.</p>
        </Panel>
      </AppFrame>
    );
  }
  return (
    <AppFrame>
      <PageIntro eyebrow="Durability proof" title="Pending operation" text="A successful write stores the business row, the outbox row, and the operation identity together. The label stays pending locally." />
      <Panel className="grid gap-3">
        <p className="text-sm">{historyMessage}</p>
        {actionMessage ? <p className="text-sm">{actionMessage}</p> : null}
        <p className="text-sm">Pending rows: {snapshot ? pendingCount : "…"}</p>
        <p className="text-sm">Saved changes stay on this device and have not been synchronized. This prototype does not upload.</p>
        {snapshot?.pending.map((row) => (
          <p key={row.id} className="break-all text-sm text-ink">Diagnostic operation {row.operationId} · {row.status}</p>
        ))}
        <Button
          type="button"
          onClick={() => {
            const api = androidFeasibility();
            if (!api) return;
            void api.recordPendingCount().then((result) => {
              setActionMessage(pendingActionMessage(result.ok ? { ok: true, duplicate: result.duplicate, operationId: result.operationId } : { ok: false, error: result.error }));
            });
          }}
        >
          Record pending synthetic count
        </Button>
      </Panel>
      <Panel className="mt-3 grid gap-3">
        <h2 className="font-display text-2xl">Synthetic secret</h2>
        <Field label="Synthetic Keystore value">
          <input className={controlClass} value={secret} onChange={(event) => setSecret(event.target.value)} />
        </Field>
        <Button
          type="button"
          tone="quiet"
          onClick={() => {
            const api = androidFeasibility();
            if (!api) return;
            void api.writeSecret(secret).then(() => api.readSecret()).then((value) => {
              setActionMessage(value === secret ? "The synthetic secret was stored and read back." : "The synthetic secret did not match.");
            });
          }}
        >
          Store synthetic secret
        </Button>
        <Button
          type="button"
          tone="quiet"
          onClick={() => {
            const api = androidFeasibility();
            if (!api) return;
            void api.clearSecret().then(() => setActionMessage("The synthetic secret was removed."));
          }}
        >
          Clear synthetic secret
        </Button>
      </Panel>
      {snapshot?.pragmas ? (
        <Panel className="mt-3">
          <h2 className="font-display text-2xl">Measured SQLite settings</h2>
          <p className="text-sm">journal_mode: {snapshot.pragmas.journalMode}</p>
          <p className="text-sm">synchronous: {snapshot.pragmas.synchronous}</p>
          <p className="text-sm">foreign_keys: {snapshot.pragmas.foreignKeys} then {snapshot.pragmas.foreignKeysAfterEnable}</p>
          <p className="text-sm">busy_timeout: {snapshot.pragmas.busyTimeout}</p>
          <p className="text-sm">sqlite_version: {snapshot.pragmas.sqliteVersion}</p>
        </Panel>
      ) : null}
    </AppFrame>
  );
}

export function AndroidCsv() {
  const { snapshot } = useSnapshot();
  const [message, setMessage] = useState("Choose a synthetic CSV. Cancelling the picker changes nothing.");
  const [previewText, setPreviewText] = useState("");
  return (
    <AppFrame>
      <PageIntro eyebrow="Document picker" title="Synthetic CSV" text="The system picker copies the file into application-private storage. Restart reads that copy. This is not a W&O import and does not change shop stock." />
      <Panel className="grid min-w-0 max-w-full gap-3">
        <p className="text-sm">{message}</p>
        <Button
          type="button"
          onClick={() => {
            const api = androidFeasibility();
            if (!api) return;
            void api.pickCsv().then(async (result) => {
              if (!result.ok) {
                setMessage(result.error);
                return;
              }
              if (result.cancelled) {
                setMessage("The picker was cancelled. No copy was stored.");
                return;
              }
              setPreviewText(result.text);
              setMessage(`Copied ${result.filename} (${result.size} bytes). Identifier ${result.identifier ?? "none"}.`);
            });
          }}
        >
          Choose CSV
        </Button>
        <label className="grid min-w-0 max-w-full gap-2 text-sm font-semibold">
          Or use the WebView file control
          <input
            className="min-h-11 w-full max-w-full min-w-0"
            type="file"
            accept=".csv,text/csv,text/plain"
            onChange={(event) => {
              const file = event.target.files?.[0];
              const api = androidFeasibility();
              if (!file || !api) {
                setMessage("The picker was cancelled. No copy was stored.");
                return;
              }
              void file.text().then((text) => api.copyCsvText({ filename: file.name, size: file.size, text, sourcePath: file.name })).then((result) => {
                if (!result.ok) {
                  setMessage(result.error);
                  return;
                }
                if (result.cancelled) return;
                setPreviewText(result.text);
                setMessage(`Copied ${result.filename} (${result.size} bytes). Identifier ${result.identifier ?? "none"}.`);
              });
            }}
          />
        </label>
        {previewText ? <pre className="max-w-full overflow-x-auto rounded-2xl bg-cream p-3 text-xs">{previewText}</pre> : null}
      </Panel>
      <div className="mt-3 grid gap-3">
        {(snapshot?.csvCopies ?? []).map((copy) => (
          <Panel key={copy.id}>
            <p className="font-semibold">{copy.filename}</p>
            <p className="text-sm">Identifier {copy.identifier ?? "none"} · {copy.size} bytes</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                type="button"
                tone="quiet"
                onClick={() => {
                  const api = androidFeasibility();
                  if (!api) return;
                  void api.readCopy(copy.privatePath).then((text) => {
                    setPreviewText(text);
                    setMessage("Restart and later reads use the private copy.");
                  });
                }}
              >
                Read private copy
              </Button>
              <Button
                type="button"
                tone="quiet"
                onClick={() => {
                  const api = androidFeasibility();
                  if (!api) return;
                  void api.cleanupCopy(copy.id).then(() => setMessage("The application-owned copy was removed."));
                }}
              >
                Clean up copy
              </Button>
            </div>
          </Panel>
        ))}
      </div>
    </AppFrame>
  );
}

export function AndroidAuth() {
  const preview = usePreview();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState(preview.notice ?? "Debug-only synthetic authentication.");
  return (
    <AppFrame>
      <PageIntro eyebrow="Debug authentication" title="Synthetic sign-in" text="This proof uses the isolated local authentication service when it is configured. The password is typed here. It is not compiled into the application." />
      <Panel className="grid max-w-xl gap-3">
        <p className="text-sm">{message}</p>
        <Field label="Email">
          <input className={controlClass} autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} />
        </Field>
        <Field label="Password">
          <input className={controlClass} type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </Field>
        <Button
          type="button"
          onClick={() => {
            const api = androidFeasibility();
            if (!api) return;
            void api.signInDebug(email, password).then(() => setMessage("Sign-in finished. Check the session label."));
          }}
        >
          Sign in synthetic administrator
        </Button>
        <Button
          type="button"
          tone="quiet"
          onClick={() => {
            preview.store.signOut();
            setMessage("Signed out. Synthetic secrets were cleared.");
          }}
        >
          Sign out
        </Button>
      </Panel>
    </AppFrame>
  );
}

export function AndroidUnavailable({ title }: { title: string }) {
  return (
    <AppFrame>
      <PageIntro eyebrow="Android feasibility" title={title} text="This operational screen is not part of the feasibility proof. Existing Windows and browser routes stay available outside this application." />
    </AppFrame>
  );
}
