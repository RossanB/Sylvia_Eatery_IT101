export type Role = "admin" | "staff";

export type ProductOrigin = "sample" | "local-draft" | "session" | "database";

export type ReviewStatus = "unverified" | "needs_review";

export type ReviewRecord = {
  at: string;
  note: string;
};

export type ReceiptBatch = {
  id: string;
  quantityBase: number;
  expiryOn: string | null;
  receivedAt: string;
};

export type Product = {
  id: string;
  sourceLabel: string;
  name: string;
  category: string | null;
  status: "draft" | "active" | "archived";
  reviewStatus: ReviewStatus | null;
  reviewNote: string | null;
  reviewHistory: ReviewRecord[];
  sku?: string | null;
  barcode?: string | null;
  aliases?: string[];
  packFactor?: number | null;
  costCentavos?: number | null;
  priceHistory?: Array<{ id: string; oldCentavos: number | null; newCentavos: number | null; at: string }>;
  sellingPriceCentavos: number | null;
  onHand: number | null;
  trackingEnabled: boolean;
  restockTarget: number | null;
  batches: ReceiptBatch[];
  baseUnit: "piece" | "gram" | "milliliter";
  origin: ProductOrigin;
  recordVersion?: number;
  photoUri?: string | null;
  photoRemoved?: boolean;
};

export type MovementType =
  | "receipt"
  | "damage"
  | "spoilage"
  | "supplier_return"
  | "manual_removal"
  | "opening"
  | "adjustment"
  | "verification";

export type Movement = {
  id: string;
  productId: string;
  type: MovementType;
  quantityBase: number;
  note: string;
  at: string;
  appliesToOnHand: boolean;
  submissionId: string | null;
};

export type StocktakeStatus = "pending" | "approved" | "rejected" | "stale";

export type StocktakeSubmission = {
  id: string;
  productId: string;
  productName: string;
  recordedQuantity: number | null;
  submittedQuantity: number;
  difference: number | null;
  at: string;
  revision: number;
  status: StocktakeStatus;
};

export type PosTask = {
  id: string;
  productId: string;
  productName: string;
  oldPriceCentavos: number | null;
  newPriceCentavos: number | null;
  done: boolean;
  at?: string | null;
  actorName?: string | null;
};

export type AttendanceKind = "in" | "out" | "break-start" | "break-end" | "correction";

export type AttendanceEvent = {
  id: string;
  kind: AttendanceKind;
  at: string;
  reason: string | null;
  shiftId?: string | null;
};

export type AttendanceShiftRecord = {
  id: string;
  employeeId: string;
  clockIn: string | null;
  clockOut: string | null;
  recordVersion?: number;
  confirmed?: boolean;
  confirmedAt?: string | null;
  pendingSync?: boolean;
  employeeName?: string;
};

export type ShiftState = "off" | "on" | "break";

export type ClosingState = {
  posImported: boolean;
  importSkipped: boolean;
  skipReason: string;
  pendingProductsNoted: boolean;
  spoilageNoted: boolean;
  shiftsChecked: boolean;
  shiftException: boolean;
  shiftExceptionReason: string;
  backupNoted: boolean;
  note: string;
  dayClosed: boolean;
  closingEventStatus?: string;
  pendingEvents?: number;
  rejectedEvents?: number;
};

export type ImportJobView = {
  id: string;
  import_type: string;
  source_name: string;
  file_name: string;
  status: string;
  row_count: number;
  source_state?: string;
  rows: Array<{ id: string; rowNumber: number; name: string; matchStatus: string; reviewStatus: string; note: string | null; draftId: string | null; recordVersion: number }>;
};

export type SessionStatus = "ready" | "loading" | "unauthenticated" | "unauthorized" | "unavailable" | "error" | "locked";

export type AppMode = "preview" | "local" | "production" | "kiosk" | "android" | "android-admin";

export type PersonRecord = {
  profileId: string;
  displayName: string;
  disabled: boolean;
  role?: Role;
};

export type DeviceRecord = {
  id: string;
  label: string;
  deviceClass: string;
  activationState: string;
  originEnabled: boolean;
  boundProfileId: string | null;
  boundDisplayName: string | null;
  boundRole: string | null;
  generation: number;
  revoked: boolean;
  createdAt: string;
};

export type DeviceRegistrationRecord = {
  id: string;
  requestOrigin: string;
  status: string;
  label: string;
  requestedClass: string | null;
  intendedProfileId: string | null;
  intendedDisplayName: string | null;
  deviceId: string | null;
  claimed: boolean;
  createdAt: string;
  pairingExpiresAt: string | null;
  approvalExpiresAt: string | null;
};

export type PreviewState = {
  signedIn: boolean;
  role: Role;
  displayName: string;
  sessionStatus: SessionStatus;
  mode: AppMode;
  people: PersonRecord[];
  openShiftId: string | null;
  openShiftCount: number;
  products: Product[];
  movements: Movement[];
  inventoryRevision: number;
  stocktakes: StocktakeSubmission[];
  posTasks: PosTask[];
  attendance: {
    events: AttendanceEvent[];
    shifts?: AttendanceShiftRecord[];
  };
  closing: ClosingState;
  restockChecked: Record<string, boolean>;
  imports?: ImportJobView[];
  notice: string | null;
  syncBanner?: string | null;
  adminStatusLine?: string | null;
  lastSyncedAt?: string | null;
  pendingEvents?: Array<{ eventType: string; status: string; createdAt: string }>;
  conflicts?: Array<{
    id: string;
    reason: string;
    recordId: string | null;
    recordName?: string | null;
    status: string;
    eventId?: string | null;
    eventType?: string | null;
    commandId?: string | null;
    commandType?: string | null;
    cloudVoidConfirmed?: number | boolean;
    localSummary?: string | null;
    remoteSummary?: string | null;
  }>;
};

export type PrivateDraft = {
  draftId: string;
  sourceLabel: string;
  suggestedCategory: string;
  status: ReviewStatus;
  reviewNote: string;
};

export type ProductInput = {
  name: string;
  category: string;
  reviewNote: string;
  sellingPrice: string;
  confirmZeroPrice?: boolean;
  barcode?: string;
};
