export const importLimits = { maxBytes: 2_097_152, maxRows: 2_000, maxColumns: 40, maxCell: 500 };

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function assertCsvText(text: string): void {
  if (utf8ByteLength(text) > importLimits.maxBytes) throw new Error("This file is larger than 2 MB.");
  if (text.includes("\u0000")) throw new Error("This file is not UTF-8 text.");
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function parseCsv(text: string, delimiter: "," | ";" | "\t" = ","): { headers: string[]; rows: string[][] } {
  assertCsvText(text);
  const source = stripBom(text);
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
    } else if (char === "\n") {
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

export function headerIndex(headers: string[], name: string): number {
  return headers.findIndex((header) => header.trim().toLowerCase() === name.trim().toLowerCase());
}

export function csvCell(row: string[], index: number): string | null {
  if (index < 0) return null;
  const value = row[index] ?? "";
  return value === "" ? null : value;
}
