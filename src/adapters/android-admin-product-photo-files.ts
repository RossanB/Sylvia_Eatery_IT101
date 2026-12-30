import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { FilePicker } from "@capawesome/capacitor-file-picker";
import { blobAsProductImage, dataUrlToBase64, processProductImageBlob, sniffProductImageMime, type ProcessedProductImage } from "@/domain/product-photo-processing";
import {
  clearProductPhoto,
  readProductPhotoIdentity,
  saveProductPhotoRecord,
  type ProductPhotoRecord,
} from "@/adapters/android-admin-sqlite";

const PHOTO_ROOT = "product-photos";

export type PhotoPickResult =
  | { ok: true; cancelled: true }
  | { ok: false; error: string }
  | { ok: true; cancelled: false; token: string; previewUri: string; processed: ProcessedProductImage };

const pending = new Map<string, { mainPath: string; thumbPath: string; processed: ProcessedProductImage }>();

async function ensureDir(path: string) {
  try {
    await Filesystem.mkdir({ path, directory: Directory.Data, recursive: true });
  } catch {
    // already exists
  }
}

function bytesFromBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function blobFromBytes(bytes: Uint8Array, hintedMime?: string): Promise<Blob> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return blobAsProductImage(new Blob([copy]), hintedMime);
}

async function readUriBytes(path: string, webPath?: string, hintedMime?: string, base64?: string): Promise<Blob> {
  if (base64) {
    const bytes = bytesFromBase64(base64);
    if (sniffProductImageMime(bytes) || (hintedMime && hintedMime.startsWith("image/"))) {
      return blobFromBytes(bytes, hintedMime);
    }
  }
  const source = webPath || (path ? Capacitor.convertFileSrc(path) : "");
  if (source) {
    try {
      const response = await fetch(source);
      if (response.ok) {
        const prepared = await blobAsProductImage(await response.blob(), hintedMime);
        const bytes = new Uint8Array(await prepared.arrayBuffer());
        if (sniffProductImageMime(bytes) || prepared.type.startsWith("image/")) return prepared;
      }
    } catch {
      // Fall through to a private filesystem read.
    }
  }
  if (path) {
    const result = await Filesystem.readFile({ path });
    if (typeof result.data === "string" && result.data) {
      return blobFromBytes(bytesFromBase64(result.data), hintedMime);
    }
  }
  throw new Error("The picker did not return a readable image.");
}

function extForMime(mime: ProcessedProductImage["mime"]) {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

async function writeProcessed(token: string, processed: ProcessedProductImage) {
  const ext = extForMime(processed.mime);
  await ensureDir(PHOTO_ROOT);
  await ensureDir(`${PHOTO_ROOT}/staging`);
  const mainPath = `${PHOTO_ROOT}/staging/${token}-main.${ext}`;
  const thumbPath = `${PHOTO_ROOT}/staging/${token}-thumb.${ext}`;
  await Filesystem.writeFile({ path: mainPath, data: dataUrlToBase64(processed.mainDataUrl), directory: Directory.Data });
  await Filesystem.writeFile({ path: thumbPath, data: dataUrlToBase64(processed.thumbDataUrl), directory: Directory.Data });
  return { mainPath, thumbPath };
}

export async function resolvePrivatePhotoUri(relativePath: string): Promise<string> {
  const data = await readPrivatePhotoBase64(relativePath).catch(() => "");
  if (data) {
    const mime = relativePath.endsWith(".png") ? "image/png" : relativePath.endsWith(".webp") ? "image/webp" : "image/jpeg";
    return `data:${mime};base64,${data}`;
  }
  try {
    const resolved = await Filesystem.getUri({ path: relativePath, directory: Directory.Data });
    return Capacitor.convertFileSrc(resolved.uri);
  } catch {
    return "";
  }
}

export async function readPrivatePhotoBase64(relativePath: string): Promise<string> {
  const result = await Filesystem.readFile({ path: relativePath, directory: Directory.Data });
  return typeof result.data === "string" ? result.data : "";
}

export async function pickProductPhotoFromSystem(original?: string): Promise<PhotoPickResult> {
  try {
    let blob: Blob;
    if (original) {
      const response = await fetch(original);
      if (!response.ok) return { ok: false, error: "The original photo is unavailable." };
      blob = await response.blob();
    } else {
      const picked = await FilePicker.pickImages({
        limit: 1,
        readData: true,
      });
      const file = picked.files[0];
      if (!file) return { ok: true, cancelled: true };
      if (!file.path && !file.webPath && !file.data) return { ok: false, error: "The picker did not return a readable file path." };
      blob = await readUriBytes(file.path ?? "", file.webPath, file.mimeType, file.data);
    }
    const processed = await processProductImageBlob(blob);
    const token = crypto.randomUUID();
    const paths = await writeProcessed(token, processed);
    const previewUri = processed.mainDataUrl;
    pending.set(token, { ...paths, processed });
    return { ok: true, cancelled: false, token, previewUri, processed };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The photograph could not be opened.";
    if (/cancel|dismiss|no file/i.test(message)) return { ok: true, cancelled: true };
    return { ok: false, error: message };
  }
}

export function discardPendingProductPhoto(token: string) {
  const row = pending.get(token);
  if (!row) return;
  pending.delete(token);
  void Promise.all([
    Filesystem.deleteFile({ path: row.mainPath, directory: Directory.Data }).catch(() => undefined),
    Filesystem.deleteFile({ path: row.thumbPath, directory: Directory.Data }).catch(() => undefined),
  ]);
}

export async function commitPendingProductPhoto(productId: string, token: string): Promise<{ ok: true; record: ProductPhotoRecord } | { ok: false; error: string }> {
  const staged = pending.get(token);
  if (!staged) return { ok: false, error: "That photograph preview expired. Choose the image again." };
  const identity = await readProductPhotoIdentity();
  if (!identity) return { ok: false, error: "This phone is not enrolled yet." };
  const ext = extForMime(staged.processed.mime);
  const finalMain = `${PHOTO_ROOT}/${productId}-main.${ext}`;
  const finalThumb = `${PHOTO_ROOT}/${productId}-thumb.${ext}`;
  try {
    await ensureDir(PHOTO_ROOT);
    try {
      await Filesystem.deleteFile({ path: finalMain, directory: Directory.Data });
    } catch {
      // missing
    }
    try {
      await Filesystem.deleteFile({ path: finalThumb, directory: Directory.Data });
    } catch {
      // missing
    }
    const mainData = await Filesystem.readFile({ path: staged.mainPath, directory: Directory.Data });
    const thumbData = await Filesystem.readFile({ path: staged.thumbPath, directory: Directory.Data });
    await Filesystem.writeFile({ path: finalMain, data: mainData.data, directory: Directory.Data });
    await Filesystem.writeFile({ path: finalThumb, data: thumbData.data, directory: Directory.Data });
    await Filesystem.deleteFile({ path: staged.mainPath, directory: Directory.Data }).catch(() => undefined);
    await Filesystem.deleteFile({ path: staged.thumbPath, directory: Directory.Data }).catch(() => undefined);
    pending.delete(token);
    const hash = await readPrivatePhotoBase64(finalMain);
    const record = await saveProductPhotoRecord({
      productId,
      profileId: identity.profileId,
      deviceId: identity.deviceId,
      imagePath: finalMain,
      thumbPath: finalThumb,
      contentHash: `${hash.length}:${staged.processed.width}x${staged.processed.height}`,
      source: "administrator",
    });
    return { ok: true, record };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The photograph could not be saved on this phone." };
  }
}

export async function removePersistedProductPhoto(productId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const identity = await readProductPhotoIdentity();
  if (!identity) return { ok: false, error: "This phone is not enrolled yet." };
  try {
    await clearProductPhoto(productId, identity.profileId, identity.deviceId);
    for (const suffix of ["jpg", "jpeg", "png", "webp"]) {
      await Filesystem.deleteFile({ path: `${PHOTO_ROOT}/${productId}-main.${suffix}`, directory: Directory.Data }).catch(() => undefined);
      await Filesystem.deleteFile({ path: `${PHOTO_ROOT}/${productId}-thumb.${suffix}`, directory: Directory.Data }).catch(() => undefined);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The photograph could not be removed." };
  }
}