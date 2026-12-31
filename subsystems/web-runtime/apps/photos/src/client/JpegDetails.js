// JpegDetails -- the camera's notes in a JPEG (date, place, camera: the Exif block). A canvas knows
// nothing of them, so a saved JPEG would lose them. They go along unchanged but for two things: the
// turn is set to "upright", because the pixels are upright now, and the small preview is wiped,
// because it still shows the picture from before the edit.

const MARKER_START = 0xda, APP1 = 0xe1;

function exifBlock(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== MARKER_START;) {
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    if (length < 2 || at + 2 + length > bytes.length) return null;
    if (bytes[at + 1] === APP1 && String.fromCharCode(...bytes.subarray(at + 4, at + 10)) === "Exif\0\0") return bytes.slice(at, at + 2 + length);
    at += 2 + length;
  }
  return null;
}

/** Sets the turn to upright and wipes the preview, in place. False when the block can't be read. */
function settle(block) {
  const tiff = block.subarray(10), view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const order = view.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return false;
  const little = order === 0x4949;
  const entries = (offset) => Array.from({ length: view.getUint16(offset, little) }, (_, i) => offset + 2 + i * 12);
  const first = view.getUint32(4, little), main = entries(first);
  for (const entry of main) if (view.getUint16(entry, little) === 0x0112) view.setUint16(entry + 8, 1, little);
  const link = first + 2 + main.length * 12, second = view.getUint32(link, little);
  if (!second) return true;
  const value = (tag) => { const entry = entries(second).find((at) => view.getUint16(at, little) === tag); return entry === undefined ? 0 : view.getUint32(entry + 8, little); };
  const start = value(0x0201), length = value(0x0202);
  // A preview kept in some other way can't be wiped for sure.
  if (!start || !length || start + length > tiff.length) return false;
  tiff.fill(0, start, start + length);
  view.setUint32(link, 0, little);
  return true;
}

/** `encoded` (a new JPEG) with the camera's notes of `original`; as it is when there are none. */
export function withCameraDetails(encoded, original) {
  try {
    const block = exifBlock(original);
    if (!block || !settle(block)) return encoded;
    const out = new Uint8Array(encoded.length + block.length);
    out.set(encoded.subarray(0, 2));
    out.set(block, 2);
    out.set(encoded.subarray(2), 2 + block.length);
    return out;
  } catch { return encoded; }   // a damaged block points outside itself: better no notes than a damaged photo
}
