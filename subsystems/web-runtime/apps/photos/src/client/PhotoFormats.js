// PhotoFormats -- what kind of picture some bytes are, which kinds Photos can write, and the writing
// itself. A file always holds what its ending says: a canvas quietly makes a PNG of any type it does
// not know, so the type that came back is checked, and BMP has its own small writer.
import { path, contractError } from "@appmage/app-sdk";

/** The kinds Photos writes. `alpha: false` kinds are laid on white first. */
export const WRITABLE = Object.freeze([
  { type: "image/png", name: "PNG", label: "PNG image", extensions: [".png"], alpha: true },
  { type: "image/jpeg", name: "JPEG", label: "JPEG image", extensions: [".jpg", ".jpeg"], alpha: false },
  { type: "image/webp", name: "WebP", label: "WebP image", extensions: [".webp"], alpha: true },
  { type: "image/bmp", name: "BMP", label: "BMP image", extensions: [".bmp"], alpha: false },
]);
const READ_ONLY = { ".gif": "image/gif", ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/vnd.microsoft.icon" };

export const WRITABLE_EXTENSIONS = Object.freeze(WRITABLE.flatMap((format) => format.extensions));
export const READABLE_EXTENSIONS = Object.freeze([...WRITABLE_EXTENSIONS, ...Object.keys(READ_ONLY)]);
export const SAVE_GROUPS = Object.freeze(WRITABLE.map(({ label, extensions }) => ({ label, patterns: extensions.map((ending) => `*${ending}`) })));

const endingOf = (filePath) => path.extname(filePath || "").toLowerCase();

/** The kind a file name asks for, when Photos can write it; otherwise null. */
export function writableFormat(filePath) {
  return WRITABLE.find((format) => format.extensions.includes(endingOf(filePath))) || null;
}

export function formatOfType(type) { return WRITABLE.find((format) => format.type === type) || null; }

export function typeOfName(filePath) {
  return writableFormat(filePath)?.type || READ_ONLY[endingOf(filePath)] || null;
}

/** What the bytes really are, whatever the file is called; null when that can't be told. */
export function sniffType(bytes) {
  const text = String.fromCharCode(...bytes.subarray(0, 1024));
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (text.startsWith("GIF8")) return "image/gif";
  if (text.startsWith("BM")) return "image/bmp";
  if (text.startsWith("\0\0\x01\0")) return "image/vnd.microsoft.icon";
  if (/^ftypavi[fs]$/u.test(text.slice(4, 12))) return "image/avif";
  return /<svg[\s>]/iu.test(text) ? "image/svg+xml" : null;
}

function onWhite(canvas, createCanvas) {
  const flat = createCanvas(canvas.width, canvas.height);
  const context = flat.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, flat.width, flat.height);
  context.drawImage(canvas, 0, 0);
  return flat;
}

/** 24-bit Windows bitmap, rows from the bottom up. */
function bmpBytes(canvas) {
  const { width, height } = canvas;
  const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
  const row = (width * 3 + 3) & ~3;
  const bytes = new Uint8Array(54 + row * height);
  const view = new DataView(bytes.buffer);
  bytes.set([0x42, 0x4d]);
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, row * height, true);
  view.setInt32(38, 2835, true);
  view.setInt32(42, 2835, true);
  for (let y = 0; y < height; y += 1) {
    let out = 54 + (height - 1 - y) * row, from = y * width * 4;
    for (let x = 0; x < width; x += 1, from += 4) {
      bytes[out++] = data[from + 2];
      bytes[out++] = data[from + 1];
      bytes[out++] = data[from];
    }
  }
  return bytes;
}

/** The canvas as a file of `type`; throws instead of handing back some other kind of picture. */
export async function encodePicture(canvas, type, { createCanvas, quality = 0.92 }) {
  const format = formatOfType(type);
  if (!format) throw contractError("FORMAT_NOT_WRITABLE", `Photos can't write ${type || "this kind of picture"}`);
  const picture = format.alpha ? canvas : onWhite(canvas, createCanvas);
  if (type === "image/bmp") return bmpBytes(picture);
  const blob = await new Promise((resolve) => { picture.toBlob(resolve, type, quality); });
  if (!blob?.size) throw contractError("PICTURE_NOT_MADE", "The picture could not be made; it may be too large");
  if (blob.type !== type) throw contractError("FORMAT_NOT_WRITABLE", `This system can't write ${format.name} pictures`);
  return new Uint8Array(await blob.arrayBuffer());
}
