export const PRODUCT_PHOTO_MAX_EDGE = 1200;
export const PRODUCT_PHOTO_THUMB_EDGE = 256;
export const PRODUCT_PHOTO_JPEG_QUALITY = 0.84;

export type ProcessedProductImage = {
  mainDataUrl: string;
  thumbDataUrl: string;
  mime: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
};

function loadBitmap(source: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap === "function") {
    return createImageBitmap(source, { imageOrientation: "from-image" } as ImageBitmapOptions);
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(source);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("This phone could not prepare the photograph."));
        return;
      }
      ctx.drawImage(img, 0, 0);
      createImageBitmap(canvas).then(resolve, reject);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("That file is not a readable image."));
    };
    img.src = url;
  });
}

function resizeBitmap(bitmap: ImageBitmap, maxEdge: number) {
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) throw new Error("This phone could not prepare the photograph.");
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  return { canvas, width, height };
}

function canvasHasTransparency(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return false;
  const { width, height } = canvas;
  const step = Math.max(1, Math.floor(Math.min(width, height) / 24));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const alpha = ctx.getImageData(x, y, 1, 1).data[3];
      if (alpha < 250) return true;
    }
  }
  return false;
}

function toDataUrl(canvas: HTMLCanvasElement, transparent: boolean): { dataUrl: string; mime: ProcessedProductImage["mime"] } {
  if (transparent) {
    return { dataUrl: canvas.toDataURL("image/png"), mime: "image/png" };
  }
  const flat = document.createElement("canvas");
  flat.width = canvas.width;
  flat.height = canvas.height;
  const ctx = flat.getContext("2d");
  if (!ctx) throw new Error("This phone could not prepare the photograph.");
  ctx.fillStyle = "#FAF6EF";
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(canvas, 0, 0);
  return { dataUrl: flat.toDataURL("image/jpeg", PRODUCT_PHOTO_JPEG_QUALITY), mime: "image/jpeg" };
}

export async function processProductImageBlob(blob: Blob): Promise<ProcessedProductImage> {
  if (blob.size === 0) {
    throw new Error("Choose a photograph or image file.");
  }
  if (blob.size > 20 * 1024 * 1024) {
    throw new Error("That image is too large. Choose a smaller photograph.");
  }
  const prepared = await blobAsProductImage(blob);
  if (prepared.type && !prepared.type.startsWith("image/") && prepared.type !== "application/octet-stream") {
    throw new Error("Choose a photograph or image file.");
  }
  const bitmap = await loadBitmap(prepared);
  const main = resizeBitmap(bitmap, PRODUCT_PHOTO_MAX_EDGE);
  const thumb = resizeBitmap(bitmap, PRODUCT_PHOTO_THUMB_EDGE);
  bitmap.close();
  const transparent = canvasHasTransparency(main.canvas);
  const encoded = toDataUrl(main.canvas, transparent);
  const thumbEncoded = toDataUrl(thumb.canvas, transparent);
  return {
    mainDataUrl: encoded.dataUrl,
    thumbDataUrl: thumbEncoded.dataUrl,
    mime: encoded.mime,
    width: main.width,
    height: main.height,
  };
}

export function dataUrlToBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

export function sniffProductImageMime(bytes: Uint8Array): ProcessedProductImage["mime"] | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  return null;
}

export async function blobAsProductImage(blob: Blob, hintedMime?: string): Promise<Blob> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const sniffed = sniffProductImageMime(bytes);
  const hinted = hintedMime && hintedMime.startsWith("image/") ? hintedMime : "";
  const mime = sniffed || hinted || (blob.type.startsWith("image/") ? blob.type : "");
  if (!mime) return blob;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: mime });
}