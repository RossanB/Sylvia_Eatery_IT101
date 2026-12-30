function boxInside(box, viewport, label, findings) {
  if (!box || box.exists === false) {
    findings.push(`${label} is missing`);
    return;
  }
  if (box.width < 43.5 || box.height < 43.5) {
    findings.push(`${label} is smaller than 44px (${box.width}x${box.height})`);
  }
  if (box.left < viewport.left - 1 || box.right > viewport.right + 1) {
    findings.push(`${label} is outside the usable width (${box.left}-${box.right} of ${viewport.left}-${viewport.right})`);
  }
  if (box.top < viewport.top - 1 || box.bottom > viewport.bottom + 1) {
    findings.push(`${label} is outside the usable visual viewport (${box.top}-${box.bottom} of ${viewport.top}-${viewport.bottom})`);
  }
}

export function usableKeyboardViewport(state) {
  return {
    top: 0,
    bottom: state.innerHeight ?? 0,
    left: 0,
    right: state.visualViewportWidth ?? state.clientWidth ?? 0,
  };
}

export function keyboardOpenFindings(state) {
  const findings = [];
  if (!state.imeShown) findings.push("native keyboard is not open");
  if (!state.imeInsetVisible) findings.push("native keyboard inset is not visible");
  if (!(state.closedInnerHeight > 0) || !(state.innerHeight < state.closedInnerHeight - 80)) {
    findings.push(`rendered viewport did not shrink for the keyboard (${state.innerHeight} of ${state.closedInnerHeight})`);
  }
  if (!(state.visualViewportHeight < state.closedInnerHeight - 80)) {
    findings.push(`visual viewport did not shrink (${state.visualViewportHeight} of ${state.closedInnerHeight})`);
  }
  if (!state.navHidden) findings.push("bottom navigation is still visible");
  for (const name of ["Home", "Inventory", "Pending", "CSV", "Auth"]) {
    if ((state.visibleNav ?? []).includes(name)) findings.push(`${name} navigation is still visible`);
  }
  if (state.focusedName && state.activeField && state.activeField !== state.focusedName) {
    findings.push(`${state.focusedName} is not the focused field`);
  }
  const viewport = usableKeyboardViewport(state);
  boxInside(state.focusedField, viewport, state.focusedName ?? "focused field", findings);
  if (!state.submit || state.submit.exists === false) findings.push("submit action is missing");
  else boxInside(state.submit, viewport, "submit action", findings);
  return findings;
}

export function keyboardDismissedFindings(state) {
  const findings = [];
  if (state.imeShown) findings.push("native keyboard is still open");
  if (state.imeInsetVisible) findings.push("native keyboard inset is still visible");
  if (!/auth/.test(state.path ?? "")) findings.push(`Auth did not remain open (${state.path})`);
  if (state.navHidden) findings.push("bottom navigation did not return");
  for (const name of ["Home", "Inventory", "Pending", "CSV", "Auth"]) {
    const control = (state.navControls ?? []).find((item) => item.name === name);
    if (!control) findings.push(`${name} navigation is missing after keyboard dismissal`);
    else if (!control.visible || control.left < -1 || control.right > (state.clientWidth ?? 0) + 1) {
      findings.push(`${name} navigation is not usable after keyboard dismissal`);
    }
  }
  if (state.keyboardPaddingActive) findings.push("stale keyboard padding remains");
  if (state.closedInnerHeight > 0 && state.innerHeight < state.closedInnerHeight - 80) {
    findings.push("rendered viewport is still reduced after keyboard dismissal");
  }
  if (state.visualViewportHeight != null && state.closedInnerHeight != null && state.visualViewportHeight < state.closedInnerHeight - 80) {
    findings.push("visual viewport is still reduced after keyboard dismissal");
  }
  return findings;
}

export function assertKeyboardOpen(state, label) {
  const findings = keyboardOpenFindings(state);
  if (findings.length) throw new Error(`${label}: ${findings.join("; ")}`);
}

export function assertKeyboardDismissed(state, label) {
  const findings = keyboardDismissedFindings(state);
  if (findings.length) throw new Error(`${label}: ${findings.join("; ")}`);
}
