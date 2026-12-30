import { Capacitor } from "@capacitor/core";
import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";
import { FilePicker } from "@capawesome/capacitor-file-picker";
import { csvCell, headerIndex, parseCsv } from "@/domain/csv";
import { deleteCsvCopy, saveCsvCopy, type CsvCopyRecord } from "./android-sqlite";

export type CsvPickResult =
  | { ok: true; cancelled: false; filename: string; size: number; identifier: string | null; privatePath: string; text: string; copyId: string }
  | { ok: true; cancelled: true }
  | { ok: false; error: string };

const COPY_DIR = "feasibility-csv";

async function ensureCopyDir(): Promise<void> {
  try {
    await Filesystem.mkdir({ path: COPY_DIR, directory: Directory.Data, recursive: true });
  } catch {
    // The directory may already exist.
  }
}

async function readUriText(path: string, webPath?: string): Promise<string> {
  const source = webPath || Capacitor.convertFileSrc(path);
  const response = await fetch(source);
  if (!response.ok) {
    const fallback = await Filesystem.readFile({ path, encoding: Encoding.UTF8 });
    return typeof fallback.data === "string" ? fallback.data : "";
  }
  return response.text();
}

function identifierFromCsv(text: string): string | null {
  const parsed = parseCsv(text);
  const codeIndex = headerIndex(parsed.headers, "code");
  const barcodeIndex = headerIndex(parsed.headers, "barcode");
  const index = codeIndex >= 0 ? codeIndex : barcodeIndex;
  return csvCell(parsed.rows[0] ?? [], index);
}

export async function pickAndCopyCsv(): Promise<CsvPickResult> {
  try {
    const picked = await FilePicker.pickFiles({
      types: ["text/csv", "text/comma-separated-values", "text/plain", "application/octet-stream"],
      limit: 1,
      readData: false,
    });
    const file = picked.files[0];
    if (!file) return { ok: true, cancelled: true };
    if (!file.path && !file.webPath) return { ok: false, error: "The picker did not return a readable file path." };
    const text = await readUriText(file.path ?? "", file.webPath);
    return copyCsvText({ filename: file.name, size: file.size, text, sourcePath: file.path ?? file.webPath ?? "" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The document picker was cancelled.";
    if (/cancel|dismiss|no file/i.test(message)) return { ok: true, cancelled: true };
    return { ok: false, error: message };
  }
}

export async function copyCsvText(input: { filename: string; size: number; text: string; sourcePath: string }): Promise<CsvPickResult> {
  try {
    const identifier = identifierFromCsv(input.text);
    await ensureCopyDir();
    const copyId = crypto.randomUUID();
    const privatePath = `${COPY_DIR}/${copyId}.csv`;
    await Filesystem.writeFile({
      path: privatePath,
      data: input.text,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
      recursive: true,
    });
    const record: CsvCopyRecord = {
      id: copyId,
      filename: input.filename,
      size: input.size,
      privatePath,
      identifier,
      createdAt: new Date().toISOString(),
    };
    await saveCsvCopy(record);
    const privateText = await readPrivateCopy(privatePath);
    return {
      ok: true,
      cancelled: false,
      filename: input.filename,
      size: input.size,
      identifier,
      privatePath,
      text: privateText,
      copyId,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The CSV copy failed." };
  }
}

export async function readPrivateCopy(privatePath: string): Promise<string> {
  const result = await Filesystem.readFile({ path: privatePath, directory: Directory.Data, encoding: Encoding.UTF8 });
  return typeof result.data === "string" ? result.data : "";
}

export async function cleanupCsvCopy(copyId: string): Promise<void> {
  const record = await deleteCsvCopy(copyId);
  if (!record) return;
  try {
    await Filesystem.deleteFile({ path: record.privatePath, directory: Directory.Data });
  } catch {
    // The private copy may already be gone.
  }
}

export async function originalStillReadable(path: string): Promise<boolean> {
  try {
    const source = Capacitor.convertFileSrc(path);
    const response = await fetch(source);
    return response.ok;
  } catch {
    return false;
  }
}
