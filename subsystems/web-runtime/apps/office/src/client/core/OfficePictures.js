import { contractError } from "@appmage/app-sdk";
import { bytesToBase64, extensionOf } from "./OfficeFormats.js";

const KINDS = Object.freeze({ ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".gif": "gif", ".webp": "webp", ".bmp": "bmp" });
export const PICTURE_ENDINGS = Object.freeze(Object.keys(KINDS));
const MOST_BYTES = 20 * 1024 * 1024, PIXELS_PER_MM = 96 / 25.4;
const IN_WORD = Object.freeze(["png", "jpeg", "gif"]);   // what every program that reads .docx shows

const bitmapOf = bytes => createImageBitmap(new Blob([bytes])).catch(() => { throw contractError("PICTURE_UNREADABLE", "This file is not a picture that can be read"); });

async function asPng(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
}

/** The bytes of a picture file as an image of the Writer document: in its own size, at most as wide as the text (`roomMm`). */
export async function pictureOf(filePath, bytes, { widthMm, description, roomMm }) {
  if (bytes.length > MOST_BYTES) throw contractError("PICTURE_TOO_LARGE", "A picture can have at most 20 MB");
  const bitmap = await bitmapOf(bytes);
  try {
    let kind = KINDS[extensionOf(filePath)];
    if (!IN_WORD.includes(kind)) { bytes = await asPng(bitmap); kind = "png"; }
    const width = Math.max(1, Math.round(widthMm ? widthMm * PIXELS_PER_MM : Math.min(bitmap.width, roomMm * PIXELS_PER_MM)));
    return { src: `data:image/${kind};base64,${bytesToBase64(bytes)}`, width, height: Math.max(1, Math.round(width * bitmap.height / bitmap.width)), ...(description ? { alt: description } : {}) };
  } finally { bitmap.close(); }
}
