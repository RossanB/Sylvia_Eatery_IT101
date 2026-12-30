export const CSS_WIDTH_TOLERANCE = 1;

export function overflowFindings(metrics) {
  const findings = [];
  if (metrics.scrollWidth > metrics.clientWidth) {
    findings.push(`document scrollWidth ${metrics.scrollWidth} exceeds clientWidth ${metrics.clientWidth}`);
  }
  if (metrics.bodyScrollWidth > metrics.bodyClientWidth) {
    findings.push(`body scrollWidth ${metrics.bodyScrollWidth} exceeds clientWidth ${metrics.bodyClientWidth}`);
  }
  if (metrics.requestedWidth != null) {
    const measured = metrics.innerWidth ?? metrics.clientWidth;
    if (Math.abs(measured - metrics.requestedWidth) > CSS_WIDTH_TOLERANCE) {
      findings.push(`measured viewport ${measured} is outside ${metrics.requestedWidth}±${CSS_WIDTH_TOLERANCE}`);
    }
    if (Math.abs(metrics.clientWidth - metrics.requestedWidth) > CSS_WIDTH_TOLERANCE) {
      findings.push(`clientWidth ${metrics.clientWidth} is outside ${metrics.requestedWidth}±${CSS_WIDTH_TOLERANCE}`);
    }
  }
  for (const name of metrics.requiredControls ?? []) {
    if (!(metrics.controls ?? []).some((control) => control.name === name)) {
      findings.push(`${name} is missing`);
    }
  }
  for (const control of metrics.controls ?? []) {
    if (!control.visible) findings.push(`${control.name} is not visible`);
    if (control.left < -1 || control.right > metrics.clientWidth + 1) {
      findings.push(`${control.name} is outside the viewport (${control.left}-${control.right} of ${metrics.clientWidth})`);
    }
    if (control.height < 43.5 || control.width < 43.5) {
      findings.push(`${control.name} is smaller than 44px (${control.width}x${control.height})`);
    }
    if (metrics.clientHeight != null && (control.top < -1 || control.bottom > metrics.clientHeight + 1)) {
      findings.push(`${control.name} is outside the usable height (${control.top}-${control.bottom} of ${metrics.clientHeight})`);
    }
  }
  const labels = [...(metrics.navLabels ?? [])].sort((a, b) => a.left - b.left);
  for (const [index, label] of labels.entries()) {
    if (label.scrollWidth > label.clientWidth + 1) {
      findings.push(`${label.name} label does not fit its tab (${label.scrollWidth} > ${label.clientWidth})`);
    }
    const next = labels[index + 1];
    if (next && label.right > next.left + 0.5) {
      findings.push(`${label.name} label overlaps ${next.name}`);
    }
  }
  for (const item of metrics.wrapping ?? []) {
    if (item.left < -1 || item.right > metrics.clientWidth + 1) {
      findings.push(`${item.name} overflows horizontally (${item.left}-${item.right} of ${metrics.clientWidth})`);
    }
    if (item.scrollWidth > item.clientWidth + 1) {
      findings.push(`${item.name} does not wrap (${item.scrollWidth} > ${item.clientWidth})`);
    }
  }
  return findings;
}

export function assertNoPageOverflow(metrics, label) {
  const findings = overflowFindings(metrics);
  if (findings.length) throw new Error(`${label}: ${findings.join("; ")}`);
}

export function achievedCssWidth(physicalWidth, density) {
  return (physicalWidth * 160) / density;
}

export function densityForCssWidth(physicalWidth, cssWidth) {
  return Math.max(120, Math.round((physicalWidth * 160) / cssWidth));
}
