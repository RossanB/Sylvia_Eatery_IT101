function formatState(state) {
  return JSON.stringify({
    productId: state.productId ?? null,
    balance: state.balance ?? null,
    counted: state.counted ?? null,
    outbox: state.outbox ?? null,
    results: state.results ?? null,
    outboxProductId: state.outboxProductId ?? null,
    outboxQuantity: state.outboxQuantity ?? null,
    resultProductId: state.resultProductId ?? null,
    resultQuantity: state.resultQuantity ?? null,
  });
}

function fail(label, detail) {
  throw new Error(`${label}: ${detail}`);
}

export function assertBusinessUnchanged(before, after, label) {
  if (after.balance !== before.balance || after.counted !== before.counted) {
    fail(label, `business state changed from ${formatState(before)} to ${formatState(after)}`);
  }
}

export function assertNoOperationRows(after, label) {
  if (after.outbox !== 0 || after.results !== 0) {
    fail(label, `expected no outbox or result rows, got ${formatState(after)}`);
  }
}

export function assertStoredOperation(after, expected, label) {
  if (after.outbox !== 1 || after.results !== 1) {
    fail(label, `expected one outbox row and one operation result, got ${formatState(after)}`);
  }
  if (after.outboxProductId !== expected.productId || after.outboxQuantity !== expected.quantity) {
    fail(label, `outbox payload did not match ${expected.productId}/${expected.quantity}: ${formatState(after)}`);
  }
  if (after.resultProductId !== expected.productId || after.resultQuantity !== expected.quantity) {
    fail(label, `operation-result payload did not match ${expected.productId}/${expected.quantity}: ${formatState(after)}`);
  }
}

export function assertCommittedOperation(after, expected, label) {
  if (after.balance !== expected.quantity) {
    fail(label, `expected committed quantity ${expected.quantity}, got ${formatState(after)}`);
  }
  if (after.counted !== true) {
    fail(label, `expected counted state after commit, got ${formatState(after)}`);
  }
  if (after.productId !== expected.productId) {
    fail(label, `expected product ${expected.productId}, got ${formatState(after)}`);
  }
  assertStoredOperation(after, expected, label);
}

export function assertInjectedFailure(result, before, after, label) {
  if (!result || result.outcome === "unexpected_success") {
    fail(label, `unexpected successful commit: ${JSON.stringify(result)}`);
  }
  if (result.outcome === "failed_before_business_write") {
    fail(label, `failure occurred before the business write: ${JSON.stringify(result)}`);
  }
  if (result.outcome === "unexpected_exception") {
    fail(label, `unexpected application exception: ${JSON.stringify(result)}`);
  }
  if (result.outcome !== "injected_failure") {
    fail(label, `expected the injected failure outcome, got ${JSON.stringify(result)}`);
  }
  if (result.inTransaction?.balance === before.balance && result.inTransaction?.counted === before.counted) {
    fail(label, "the intended business write was not observed before the injected failure");
  }
  assertBusinessUnchanged(before, after, label);
  assertNoOperationRows(after, label);
}

export function assertConcurrentSubmission(flags, after, expected, label) {
  const outcomes = [flags?.firstDuplicate, flags?.secondDuplicate];
  const successes = outcomes.filter((value) => value === false).length;
  const duplicates = outcomes.filter((value) => value === true).length;
  if (successes !== 1 || duplicates !== 1) {
    fail(label, `expected exactly one success and one duplicate response, got ${JSON.stringify(flags)}`);
  }
  assertCommittedOperation(after, expected, label);
}

export function assertIdenticalRetry(response, before, after, expected, label) {
  if (!response?.ok || response.duplicate !== true || response.mismatch) {
    fail(label, `expected an ordinary identical duplicate, got ${JSON.stringify(response)}`);
  }
  assertBusinessUnchanged(before, after, label);
  assertStoredOperation(after, expected, label);
}

export function assertMismatchedRetry(response, before, after, expected, label) {
  if (response?.ok || response?.duplicate) {
    fail(label, `mismatched retry was reported as a successful duplicate: ${JSON.stringify(response)}`);
  }
  if (!response?.mismatch) {
    fail(label, `mismatched retry was not rejected explicitly: ${JSON.stringify(response)}`);
  }
  assertBusinessUnchanged(before, after, label);
  assertStoredOperation(after, expected, label);
}

export function distinctQuantity(before, preferred) {
  if (before.balance !== preferred) return preferred;
  return preferred + 1;
}
