declare module "../../scripts/mode-check.mjs" {
  export function resolveMode(env: Record<string, string | undefined>): "preview" | "local" | "production" | "kiosk" | "android" | "android-admin";
  export function assertBuildMode(env: NodeJS.ProcessEnv): "preview" | "local" | "production" | "kiosk" | "android" | "android-admin";
  export function isPrivilegedKey(key: string): boolean;
}

declare module "./scripts/mode-check.mjs" {
  export function resolveMode(env: Record<string, string | undefined>): "preview" | "local" | "production" | "kiosk" | "android" | "android-admin";
  export function assertBuildMode(env: NodeJS.ProcessEnv): "preview" | "local" | "production" | "kiosk" | "android" | "android-admin";
  export function isPrivilegedKey(key: string): boolean;
}

declare module "./android-overflow-assert.mjs" {
  export const CSS_WIDTH_TOLERANCE: number;
  export function overflowFindings(metrics: {
    scrollWidth: number;
    clientWidth: number;
    bodyScrollWidth: number;
    bodyClientWidth: number;
    innerWidth?: number;
    clientHeight?: number;
    requestedWidth?: number;
    requiredControls?: string[];
    controls?: Array<{ name: string; visible: boolean; left: number; right: number; top?: number; bottom?: number; width: number; height: number }>;
    wrapping?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
    navLabels?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
  }): string[];
  export function assertNoPageOverflow(metrics: {
    scrollWidth: number;
    clientWidth: number;
    bodyScrollWidth: number;
    bodyClientWidth: number;
    innerWidth?: number;
    clientHeight?: number;
    requestedWidth?: number;
    requiredControls?: string[];
    controls?: Array<{ name: string; visible: boolean; left: number; right: number; top?: number; bottom?: number; width: number; height: number }>;
    wrapping?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
    navLabels?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
  }, label: string): void;
  export function achievedCssWidth(physicalWidth: number, density: number): number;
  export function densityForCssWidth(physicalWidth: number, cssWidth: number): number;
}

declare module "./android-keyboard-assert.mjs" {
  export function keyboardOpenFindings(state: Record<string, unknown>): string[];
  export function keyboardDismissedFindings(state: Record<string, unknown>): string[];
  export function assertKeyboardOpen(state: Record<string, unknown>, label: string): void;
  export function assertKeyboardDismissed(state: Record<string, unknown>, label: string): void;
}

declare module "../../scripts/android-overflow-assert.mjs" {
  export const CSS_WIDTH_TOLERANCE: number;
  export function overflowFindings(metrics: {
    scrollWidth: number;
    clientWidth: number;
    bodyScrollWidth: number;
    bodyClientWidth: number;
    innerWidth?: number;
    clientHeight?: number;
    requestedWidth?: number;
    requiredControls?: string[];
    controls?: Array<{ name: string; visible: boolean; left: number; right: number; top?: number; bottom?: number; width: number; height: number }>;
    wrapping?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
    navLabels?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
  }): string[];
  export function assertNoPageOverflow(metrics: {
    scrollWidth: number;
    clientWidth: number;
    bodyScrollWidth: number;
    bodyClientWidth: number;
    innerWidth?: number;
    clientHeight?: number;
    requestedWidth?: number;
    requiredControls?: string[];
    controls?: Array<{ name: string; visible: boolean; left: number; right: number; top?: number; bottom?: number; width: number; height: number }>;
    wrapping?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
    navLabels?: Array<{ name: string; left: number; right: number; scrollWidth: number; clientWidth: number }>;
  }, label: string): void;
  export function achievedCssWidth(physicalWidth: number, density: number): number;
  export function densityForCssWidth(physicalWidth: number, cssWidth: number): number;
}

declare module "../../scripts/android-keyboard-assert.mjs" {
  export function keyboardOpenFindings(state: Record<string, unknown>): string[];
  export function keyboardDismissedFindings(state: Record<string, unknown>): string[];
  export function assertKeyboardOpen(state: Record<string, unknown>, label: string): void;
  export function assertKeyboardDismissed(state: Record<string, unknown>, label: string): void;
}

declare module "./android-transaction-assert.mjs" {
  export function assertBusinessUnchanged(before: Record<string, unknown>, after: Record<string, unknown>, label: string): void;
  export function assertNoOperationRows(after: Record<string, unknown>, label: string): void;
  export function assertCommittedOperation(after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function assertInjectedFailure(result: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>, label: string): void;
  export function assertConcurrentSubmission(flags: Record<string, unknown>, after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function assertIdenticalRetry(response: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function assertMismatchedRetry(response: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function distinctQuantity(before: { balance: number | null }, preferred: number): number;
}

declare module "../../scripts/android-transaction-assert.mjs" {
  export function assertBusinessUnchanged(before: Record<string, unknown>, after: Record<string, unknown>, label: string): void;
  export function assertNoOperationRows(after: Record<string, unknown>, label: string): void;
  export function assertCommittedOperation(after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function assertInjectedFailure(result: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>, label: string): void;
  export function assertConcurrentSubmission(flags: Record<string, unknown>, after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function assertIdenticalRetry(response: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function assertMismatchedRetry(response: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>, expected: { productId: string; quantity: number }, label: string): void;
  export function distinctQuantity(before: { balance: number | null }, preferred: number): number;
}
