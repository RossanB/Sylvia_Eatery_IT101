import { createHash } from "node:crypto";

export const importLimits = { maxBytes: 2_097_152, maxRows: 2_000, maxColumns: 40, maxCell: 500 };
export const importTypes = ["catalog", "sales", "inventory_balance", "unsupported"] as const;
export type ImportType = (typeof importTypes)[number];
export const syncFieldNames = ["import_type", "source_name", "row_number", "match_status", "draft_id", "source_key", "original_name", "barcode", "code", "suggested_category"] as const;

const privateHeaders = /customer|payment|card|credential|password|note|phone|email/i;

export function fileHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function assertCsvText(text: string): void {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > importLimits.maxBytes) throw new Error("This file is larger than 2 MB.");
  if (text.includes("\u0000")) throw new Error("This file is not UTF-8 text.");
}

export function parseCsv(text: string, delimiter: "," | ";" | "\t"): { headers: string[]; rows: string[][] } {
  assertCsvText(text);
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let cell = "";
  let row: string[] = [];
  let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === "\"" && source[index + 1] === "\"") {
        cell += "\"";
        index += 1;
      } else if (char === "\"") quoted = false;
      else cell += char;
      continue;
    }
    if (char === "\"") quoted = true;
    else if (char === delimiter) {
      row.push(cell);
      cell = "";
    }
    else if (char === "\n") {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cell = "";
    } else cell += char;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.replace(/\r$/, ""));
    rows.push(row);
  }
  const filled = rows.filter((item) => item.some((value) => value.trim() !== ""));
  if (filled.length < 2) throw new Error("The file needs a header and one row.");
  const headers = filled[0] ?? [];
  if (headers.length > importLimits.maxColumns) throw new Error("This file has too many columns.");
  const body = filled.slice(1);
  if (body.length > importLimits.maxRows) throw new Error("This file has too many rows.");
  for (const line of body) {
    if (line.length > importLimits.maxColumns) throw new Error("This file has too many columns.");
    if (line.some((value) => value.length > importLimits.maxCell)) throw new Error("A cell is longer than 500 characters.");
  }
  return { headers, rows: body };
}

export function headerIndex(headers: string[], name: string | undefined): number {
  if (!name) return -1;
  return headers.findIndex((header) => header.trim().toLowerCase() === name.trim().toLowerCase());
}

export function cell(row: string[], index: number): string | null {
  if (index < 0) return null;
  const value = row[index]?.trim() ?? "";
  return value === "" ? null : value;
}

export function normalizeName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function quoteExport(value: string): string {
  const risky = /^[=+\-@\t\r]/.test(value);
  const text = risky ? `'${value}` : value;
  return `"${text.replaceAll("\"", "\"\"")}"`;
}

export function privateHeader(header: string): boolean {
  return privateHeaders.test(header);
}

export function allowlistedSync(input: {
  importType: string;
  sourceName: string;
  rowNumber: number;
  matchStatus: string;
  draftId: string | null;
  sourceKey: string | null;
  originalName: string | null;
  barcode: string | null;
  code: string | null;
  suggestedCategory: string | null;
}): Record<string, unknown> {
  const raw = {
    import_type: input.importType,
    source_name: input.sourceName,
    row_number: input.rowNumber,
    match_status: input.matchStatus,
    draft_id: input.draftId,
    source_key: input.sourceKey,
    original_name: input.originalName,
    barcode: input.barcode,
    code: input.code,
    suggested_category: input.suggestedCategory,
  };
  assertAllowlistedSync(raw);
  return raw;
}

export function assertAllowlistedSync(raw: Record<string, unknown>): void {
  const allowed = new Set<string>(syncFieldNames);
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key)) throw new Error("This import payload has a field that cannot be synchronized.");
    if (key === "row_number") {
      if (!Number.isInteger(value) || Number(value) < 1) throw new Error("This import payload has an invalid row number.");
      continue;
    }
    if (value !== null && typeof value !== "string") throw new Error("This import payload has an invalid field.");
    if (typeof value === "string" && value.length > 500) throw new Error("This import payload has a field that is too long.");
  }
}
