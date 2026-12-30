type HoldDb = {
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
    run(...args: unknown[]): unknown;
  };
};

type Row = Record<string, unknown>;

type PayloadCoverage = {
  movementIds: string[];
  unresolvedMovementIds: string[];
  contradictory: boolean;
  usedFallback: boolean;
  directProducts: boolean;
  referencedShift: boolean;
  unresolvedShift: boolean;
};

export type RecoveryMutation = {
  type: string;
  payload?: Record<string, unknown>;
  movementId?: string;
  submissionId?: string;
  shiftId?: string;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asRecord(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}

function tablesReady(db: HoldDb): boolean {
  return Boolean(db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'recovery_holds'").get())
    && Boolean(db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'recovery_hold_products'").get())
    && Boolean(db.prepare("select 1 as present from sqlite_master where type = 'table' and name = 'recovery_hold_employees'").get());
}

function addId(target: Set<string>, value: unknown): void {
  const id = text(value);
  if (id) target.add(id);
}

function movementProduct(db: HoldDb, movementId: string): string {
  const row = db.prepare("select product_id from stock_movements where id = ?").get(movementId) as { product_id: string } | undefined;
  return row?.product_id ?? "";
}

function submissionProduct(db: HoldDb, submissionId: string): string {
  const row = db.prepare("select product_id from count_submissions where id = ?").get(submissionId) as { product_id: string } | undefined;
  return row?.product_id ?? "";
}

function shiftEmployee(db: HoldDb, shiftId: string): string {
  const row = db.prepare("select employee_id from attendance_shifts where id = ?").get(shiftId) as { employee_id: string } | undefined;
  return row?.employee_id ?? "";
}

function emptyCoverage(): PayloadCoverage {
  return {
    movementIds: [],
    unresolvedMovementIds: [],
    contradictory: false,
    usedFallback: false,
    directProducts: false,
    referencedShift: false,
    unresolvedShift: false,
  };
}

type MovementRow = { id: string; product_id: string; event_id: string | null };

type ReversalLink = { original_movement_id: string; reversal_movement_id: string; reversal_event_id: string };

type ReversalEvidence = {
  complete: boolean;
  contradictory: boolean;
  products: string[];
};

function collectMovement(db: HoldDb, movementId: string, products: Set<string>, coverage: PayloadCoverage): string {
  if (!movementId) return "";
  coverage.movementIds.push(movementId);
  const productId = movementProduct(db, movementId);
  if (!productId) coverage.unresolvedMovementIds.push(movementId);
  else addId(products, productId);
  return productId;
}

function movementRow(db: HoldDb, movementId: string): MovementRow | null {
  if (!movementId) return null;
  return db.prepare("select id, product_id, event_id from stock_movements where id = ?").get(movementId) as MovementRow | undefined ?? null;
}

function reversalLink(db: HoldDb, originalId: string): ReversalLink | null {
  if (!originalId) return null;
  return db.prepare("select original_movement_id, reversal_movement_id, reversal_event_id from stock_reversals where original_movement_id = ?").get(originalId) as ReversalLink | undefined ?? null;
}

function reversalLinksForEvent(db: HoldDb, eventId: string): ReversalLink[] {
  if (!eventId) return [];
  return db.prepare("select original_movement_id, reversal_movement_id, reversal_event_id from stock_reversals where reversal_event_id = ?").all(eventId) as ReversalLink[];
}

function evaluateReversalPair(db: HoldDb, eventId: string | undefined, originalEventId: string, originalId: string, reversalId: string, claimedProduct: string): ReversalEvidence {
  if (!originalId || !reversalId) return { complete: false, contradictory: false, products: [] };
  const original = movementRow(db, originalId);
  const reversal = movementRow(db, reversalId);
  const products = new Set<string>();
  if (original) addId(products, original.product_id);
  if (reversal) addId(products, reversal.product_id);
  if (!original || !reversal) return { complete: false, contradictory: false, products: [...products] };
  if (original.product_id !== reversal.product_id) return { complete: false, contradictory: true, products: [...products] };
  if (claimedProduct && claimedProduct !== original.product_id) return { complete: false, contradictory: true, products: [...products] };
  if (originalEventId && original.event_id !== originalEventId) return { complete: false, contradictory: true, products: [...products] };
  if (eventId && reversal.event_id !== eventId) return { complete: false, contradictory: true, products: [...products] };
  const link = reversalLink(db, originalId);
  if (eventId && !link) return { complete: false, contradictory: false, products: [...products] };
  if (link && (link.reversal_movement_id !== reversalId || (eventId && link.reversal_event_id !== eventId))) {
    return { complete: false, contradictory: true, products: [...products] };
  }
  return { complete: true, contradictory: false, products: [original.product_id] };
}

function mergeReversalEvidence(target: ReversalEvidence, source: ReversalEvidence): ReversalEvidence {
  return {
    complete: target.complete && source.complete,
    contradictory: target.contradictory || source.contradictory,
    products: [...new Set([...target.products, ...source.products])],
  };
}

function evaluateReversalLine(db: HoldDb, eventId: string | undefined, originalEventId: string, line: unknown): ReversalEvidence {
  const item = asRecord(line);
  if (!item) return { complete: false, contradictory: false, products: [] };
  const originalId = text(item.original_movement_id);
  const reversalId = text(item.reversal_movement_id);
  const claimedProduct = text(item.product_id);
  const movementId = text(item.movement_id);
  if (!originalId || !reversalId) {
    const products = new Set<string>();
    if (claimedProduct) addId(products, claimedProduct);
    if (movementId) addId(products, movementProduct(db, movementId));
    return { complete: false, contradictory: false, products: [...products] };
  }
  const pair = evaluateReversalPair(db, eventId, originalEventId, originalId, reversalId, claimedProduct);
  if (movementId && movementId !== originalId && movementId !== reversalId) {
    return { complete: false, contradictory: true, products: pair.products };
  }
  return pair;
}

function evaluateHistoricalReversal(db: HoldDb, eventId: string | undefined, payload: Row): ReversalEvidence | null {
  const originalEventId = text(payload.original_event_id);
  if (payload.lines !== undefined) return null;
  if (text(payload.original_movement_id) || text(payload.reversal_movement_id)) {
    return evaluateReversalPair(db, eventId, originalEventId, text(payload.original_movement_id), text(payload.reversal_movement_id), text(payload.product_id));
  }
  if (payload.movement_ids !== undefined) {
    if (!Array.isArray(payload.movement_ids) || payload.movement_ids.length === 0) {
      return { complete: false, contradictory: false, products: [] };
    }
    let evidence: ReversalEvidence = { complete: true, contradictory: false, products: [] };
    for (const value of payload.movement_ids) {
      const originalId = text(value);
      const link = reversalLink(db, originalId);
      if (!originalId || !link || (eventId && link.reversal_event_id !== eventId)) {
        evidence = mergeReversalEvidence(evidence, { complete: false, contradictory: Boolean(link && eventId && link.reversal_event_id !== eventId), products: [] });
        continue;
      }
      evidence = mergeReversalEvidence(evidence, evaluateReversalPair(db, eventId, originalEventId, originalId, link.reversal_movement_id, ""));
    }
    return evidence;
  }
  if (payload.complete === true) {
    if (!originalEventId || !eventId) return { complete: false, contradictory: false, products: [] };
    const originals = db.prepare("select id from stock_movements where event_id = ?").all(originalEventId) as Array<{ id: string }>;
    if (originals.length === 0) return { complete: false, contradictory: false, products: [] };
    let evidence: ReversalEvidence = { complete: true, contradictory: false, products: [] };
    for (const original of originals) {
      const link = reversalLink(db, original.id);
      if (!link || link.reversal_event_id !== eventId) {
        evidence = mergeReversalEvidence(evidence, { complete: false, contradictory: false, products: [] });
        continue;
      }
      evidence = mergeReversalEvidence(evidence, evaluateReversalPair(db, eventId, originalEventId, original.id, link.reversal_movement_id, ""));
    }
    return evidence;
  }
  if (originalEventId && eventId) {
    const originals = db.prepare("select id from stock_movements where event_id = ?").all(originalEventId) as Array<{ id: string }>;
    const links = reversalLinksForEvent(db, eventId);
    if (originals.length === 1 && links.length === 1 && links[0].original_movement_id === originals[0].id) {
      return evaluateReversalPair(db, eventId, originalEventId, originals[0].id, links[0].reversal_movement_id, "");
    }
  }
  return { complete: false, contradictory: false, products: [] };
}

function evaluateReversalEvidence(db: HoldDb, eventId: string | undefined, payload: Row | null): ReversalEvidence {
  if (!payload) return { complete: false, contradictory: false, products: [] };
  const originalEventId = text(payload.original_event_id);
  if (payload.lines !== undefined) {
    if (!Array.isArray(payload.lines) || payload.lines.length === 0) {
      return { complete: false, contradictory: payload.lines === null, products: [] };
    }
    let evidence: ReversalEvidence = { complete: true, contradictory: false, products: [] };
    for (const line of payload.lines) {
      evidence = mergeReversalEvidence(evidence, evaluateReversalLine(db, eventId, originalEventId, line));
    }
    return evidence;
  }
  return evaluateHistoricalReversal(db, eventId, payload) ?? { complete: false, contradictory: false, products: [] };
}

function collectReversalPair(db: HoldDb, originalId: string, reversalId: string, products: Set<string>, coverage: PayloadCoverage): void {
  if (!originalId && !reversalId) return;
  if (!originalId) coverage.unresolvedMovementIds.push(reversalId);
  if (!reversalId) coverage.unresolvedMovementIds.push(originalId);
  const originalProduct = collectMovement(db, originalId, products, coverage);
  const reversalProduct = collectMovement(db, reversalId, products, coverage);
  if (originalProduct && reversalProduct && originalProduct !== reversalProduct) coverage.contradictory = true;
}

function collectFromPayload(db: HoldDb, payload: Row, products: Set<string>, employees: Set<string>): PayloadCoverage {
  const coverage = emptyCoverage();
  if (text(payload.product_id)) {
    coverage.directProducts = true;
    addId(products, payload.product_id);
  }
  addId(employees, payload.employee_id);
  collectMovement(db, text(payload.movement_id), products, coverage);
  collectReversalPair(db, text(payload.original_movement_id), text(payload.reversal_movement_id), products, coverage);
  if (text(payload.submission_id)) {
    const submitted = submissionProduct(db, text(payload.submission_id));
    if (submitted) {
      coverage.directProducts = true;
      addId(products, submitted);
    }
  }
  if (text(payload.shift_id)) {
    coverage.referencedShift = true;
    const employeeId = shiftEmployee(db, text(payload.shift_id));
    if (!employeeId) coverage.unresolvedShift = true;
    else addId(employees, employeeId);
  }
  if (payload.lines !== undefined && payload.lines !== null) {
    if (!Array.isArray(payload.lines)) {
      coverage.unresolvedMovementIds.push("malformed-lines");
    } else {
      for (const line of payload.lines) {
        const item = asRecord(line);
        if (!item) {
          coverage.unresolvedMovementIds.push("malformed-line");
          continue;
        }
        if (text(item.product_id)) {
          coverage.directProducts = true;
          addId(products, item.product_id);
        }
        collectMovement(db, text(item.movement_id), products, coverage);
        collectReversalPair(db, text(item.original_movement_id), text(item.reversal_movement_id), products, coverage);
        if (!text(item.product_id) && !text(item.movement_id) && !text(item.original_movement_id) && !text(item.reversal_movement_id)) {
          coverage.unresolvedMovementIds.push("incomplete-line");
        }
      }
    }
  } else if (payload.lines === null) {
    coverage.unresolvedMovementIds.push("malformed-lines");
  }
  const movementsComplete = coverage.movementIds.length > 0 && coverage.unresolvedMovementIds.length === 0 && !coverage.contradictory;
  const needsFallback = Boolean(text(payload.original_event_id)) && !movementsComplete && (
    coverage.unresolvedMovementIds.length > 0
    || coverage.contradictory
    || (coverage.movementIds.length === 0 && !coverage.directProducts)
  );
  if (needsFallback) {
    coverage.usedFallback = true;
    for (const row of db.prepare("select product_id from stock_movements where event_id = ?").all(text(payload.original_event_id)) as Array<{ product_id: string }>) {
      addId(products, row.product_id);
    }
  }
  return coverage;
}

function mergeCoverage(target: PayloadCoverage, source: PayloadCoverage): void {
  target.movementIds.push(...source.movementIds);
  target.unresolvedMovementIds.push(...source.unresolvedMovementIds);
  target.contradictory = target.contradictory || source.contradictory;
  target.usedFallback = target.usedFallback || source.usedFallback;
  target.directProducts = target.directProducts || source.directProducts;
  target.referencedShift = target.referencedShift || source.referencedShift;
  target.unresolvedShift = target.unresolvedShift || source.unresolvedShift;
}

export function resolveRecoveryIdentities(db: HoldDb, input: { eventId?: string; eventType?: string; payloadText?: string; mutation?: RecoveryMutation }): {
  products: string[];
  employees: string[];
  stockEvent: boolean;
  attendanceEvent: boolean;
  stockConclusive: boolean;
  attendanceConclusive: boolean;
} {
  const products = new Set<string>();
  const employees = new Set<string>();
  const coverage = emptyCoverage();
  const eventType = input.eventType ?? input.mutation?.type ?? "";
  let payloadBody: Row | null = null;
  let payloadReadable = false;
  if (input.eventId) {
    for (const row of db.prepare("select product_id from stock_movements where event_id = ?").all(input.eventId) as Array<{ product_id: string }>) {
      addId(products, row.product_id);
    }
    const attendance = db.prepare("select employee_id, shift_id from attendance_events where id = ?").get(input.eventId) as { employee_id: string; shift_id: string } | undefined;
    if (attendance) {
      addId(employees, attendance.employee_id);
      addId(employees, shiftEmployee(db, attendance.shift_id));
    }
  }
  if (input.eventId && !input.payloadText) {
    coverage.unresolvedMovementIds.push("unreadable-payload");
  } else if (input.payloadText) {
    try {
      const envelope = asRecord(JSON.parse(input.payloadText));
      if (!envelope) coverage.unresolvedMovementIds.push("unreadable-payload");
      else {
        payloadBody = asRecord(envelope.payload) ?? envelope;
        payloadReadable = true;
        mergeCoverage(coverage, collectFromPayload(db, payloadBody, products, employees));
        mergeCoverage(coverage, collectFromPayload(db, envelope, products, employees));
      }
    } catch {
      coverage.unresolvedMovementIds.push("unreadable-payload");
    }
  }
  if (input.mutation) {
    mergeCoverage(coverage, collectFromPayload(db, input.mutation.payload ?? {}, products, employees));
    if (input.mutation.movementId) collectMovement(db, input.mutation.movementId, products, coverage);
    if (input.mutation.submissionId) {
      const submitted = submissionProduct(db, input.mutation.submissionId);
      if (submitted) addId(products, submitted);
    }
    if (input.mutation.shiftId) addId(employees, shiftEmployee(db, input.mutation.shiftId));
  }
  const stockEvent = eventType.startsWith("stock_");
  const attendanceEvent = eventType.startsWith("attendance_");
  const reversalEvidence = eventType === "stock_reversal"
    ? evaluateReversalEvidence(db, input.eventId, payloadReadable ? payloadBody : null)
    : { complete: true, contradictory: false, products: [] as string[] };
  if (eventType === "stock_reversal") {
    if (reversalEvidence.complete) {
      products.clear();
      for (const productId of reversalEvidence.products) addId(products, productId);
      coverage.usedFallback = false;
      coverage.unresolvedMovementIds = [];
      coverage.contradictory = false;
    } else {
      for (const productId of reversalEvidence.products) addId(products, productId);
      coverage.unresolvedMovementIds.push("incomplete-reversal");
      if (reversalEvidence.contradictory) coverage.contradictory = true;
      if (payloadBody && text(payloadBody.original_event_id)) {
        coverage.usedFallback = true;
        for (const row of db.prepare("select product_id from stock_movements where event_id = ?").all(text(payloadBody.original_event_id)) as Array<{ product_id: string }>) {
          addId(products, row.product_id);
        }
      }
    }
  }
  const movementsComplete = coverage.unresolvedMovementIds.length === 0 && !coverage.contradictory;
  const stockConclusive = stockEvent && products.size > 0 && movementsComplete && !coverage.usedFallback && reversalEvidence.complete;
  if (input.eventId && !stockConclusive) {
    for (const row of db.prepare("select product_id from recovery_hold_products where event_id = ?").all(input.eventId) as Array<{ product_id: string }>) {
      addId(products, row.product_id);
    }
  }
  const attendanceConclusive = attendanceEvent && employees.size > 0 && !coverage.unresolvedShift;
  if (input.eventId && (!stockConclusive || !attendanceConclusive)) {
    const hold = db.prepare("select product_id, employee_id from recovery_holds where event_id = ?").get(input.eventId) as { product_id: string | null; employee_id: string | null } | undefined;
    if (hold && !stockConclusive) addId(products, hold.product_id);
    if (hold && !attendanceConclusive) addId(employees, hold.employee_id);
  }
  return {
    products: [...products],
    employees: [...employees],
    stockEvent,
    attendanceEvent,
    stockConclusive,
    attendanceConclusive,
  };
}

function replaceCoverage(db: HoldDb, table: "recovery_hold_products" | "recovery_hold_employees", column: "product_id" | "employee_id", eventId: string, ids: string[]): void {
  const keep = new Set(ids);
  for (const row of db.prepare(`select ${column} as id from ${table} where event_id = ?`).all(eventId) as Array<{ id: string }>) {
    if (!keep.has(row.id)) db.prepare(`delete from ${table} where event_id = ? and ${column} = ?`).run(eventId, row.id);
  }
}

export function recordRecoveryHoldCoverage(db: HoldDb, eventId: string, eventType: string, payloadText: string): { productId: string | null; employeeId: string | null } {
  if (!tablesReady(db)) return { productId: null, employeeId: null };
  const resolved = resolveRecoveryIdentities(db, { eventId, eventType, payloadText });
  if (resolved.stockConclusive) replaceCoverage(db, "recovery_hold_products", "product_id", eventId, resolved.products);
  if (resolved.attendanceConclusive) replaceCoverage(db, "recovery_hold_employees", "employee_id", eventId, resolved.employees);
  for (const productId of resolved.products) {
    db.prepare("insert into recovery_hold_products (event_id, product_id) values (?, ?) on conflict(event_id, product_id) do nothing").run(eventId, productId);
  }
  for (const employeeId of resolved.employees) {
    db.prepare("insert into recovery_hold_employees (event_id, employee_id) values (?, ?) on conflict(event_id, employee_id) do nothing").run(eventId, employeeId);
  }
  const remainingProducts = (db.prepare("select count(*) as n from recovery_hold_products where event_id = ?").get(eventId) as { n: number }).n;
  const remainingEmployees = (db.prepare("select count(*) as n from recovery_hold_employees where event_id = ?").get(eventId) as { n: number }).n;
  const stockUnresolved = resolved.stockEvent && resolved.products.length === 0 && remainingProducts === 0 ? 1 : 0;
  const attendanceUnresolved = resolved.attendanceEvent && resolved.employees.length === 0 && remainingEmployees === 0 ? 1 : 0;
  const hold = db.prepare("select product_id, employee_id from recovery_holds where event_id = ?").get(eventId) as { product_id: string | null; employee_id: string | null } | undefined;
  const productId = resolved.stockConclusive
    ? (resolved.products[0] ?? null)
    : (hold?.product_id || resolved.products[0] || null);
  const employeeId = resolved.attendanceConclusive
    ? (resolved.employees[0] ?? null)
    : (hold?.employee_id || resolved.employees[0] || null);
  db.prepare("update recovery_holds set product_id = ?, employee_id = ?, stock_unresolved = ?, attendance_unresolved = ? where event_id = ?").run(
    productId, employeeId, stockUnresolved, attendanceUnresolved, eventId,
  );
  return { productId, employeeId };
}

export function refreshRecoveryHoldCoverage(db: HoldDb): void {
  if (!tablesReady(db)) return;
  const holds = db.prepare("select event_id, event_type from recovery_holds").all() as Array<{ event_id: string; event_type: string }>;
  for (const hold of holds) {
    const outbox = db.prepare("select payload, event_type from outbox where event_id = ?").get(hold.event_id) as { payload: string; event_type: string } | undefined;
    recordRecoveryHoldCoverage(db, hold.event_id, outbox?.event_type || hold.event_type, outbox?.payload ?? "");
  }
}

export function clearRecoveryHoldCoverage(db: HoldDb, eventId: string): void {
  if (!tablesReady(db)) return;
  db.prepare("delete from recovery_hold_products where event_id = ?").run(eventId);
  db.prepare("delete from recovery_hold_employees where event_id = ?").run(eventId);
}

export function assertRecoveryMutation(db: HoldDb, mutation: RecoveryMutation): void {
  if (!tablesReady(db)) return;
  if (!db.prepare("select 1 from recovery_holds").get()) return;
  const resolved = resolveRecoveryIdentities(db, { eventType: mutation.type, mutation });
  const stockMutation = mutation.type.startsWith("stock_");
  const attendanceMutation = mutation.type.startsWith("attendance_");
  const productScoped = resolved.products.length > 0 || stockMutation;
  if (productScoped && db.prepare("select 1 from recovery_holds where stock_unresolved = 1").get()) {
    throw new Error("This product is waiting for generation recovery reconciliation.");
  }
  if (stockMutation && resolved.products.length === 0) {
    throw new Error("This product is waiting for generation recovery reconciliation.");
  }
  for (const productId of resolved.products) {
    if (db.prepare("select 1 from recovery_hold_products where product_id = ?").get(productId)) {
      throw new Error("This product is waiting for generation recovery reconciliation.");
    }
  }
  if (attendanceMutation && db.prepare("select 1 from recovery_holds where attendance_unresolved = 1").get()) {
    throw new Error("This attendance record is waiting for generation recovery reconciliation.");
  }
  if (attendanceMutation && resolved.employees.length === 0) {
    throw new Error("This attendance record is waiting for generation recovery reconciliation.");
  }
  for (const employeeId of resolved.employees) {
    if (db.prepare("select 1 from recovery_hold_employees where employee_id = ?").get(employeeId)) {
      throw new Error("This attendance record is waiting for generation recovery reconciliation.");
    }
  }
}
