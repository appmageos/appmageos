// Pictures in a drawing. A picture is an element { type: "image", x, y, w, h, src } whose `src` holds the
// picture itself as a data: URL, so a drawing is one file that shows the same everywhere. Nothing is
// ever loaded from an address in a file: only the four formats below, only as data.
import { contractError } from "@appmage/app-sdk";

const SOURCE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/u;
export const PICTURE_PATTERNS = [".png", ".jpg", ".jpeg", ".webp", ".gif"];
/** The longest side a picture keeps in a drawing; a larger one is scaled down. */
export const MAX_PICTURE_SIDE = 2000;
/** All pictures of a drawing together. A larger file could be written, but the file service could not send it back whole. */
export const MAX_DRAWING_CHARS = 11_000_000;
/** A picture up to this size is kept byte for byte. */
const KEEP_BYTES = 2_000_000;

export const isPictureSource = (src) => typeof src === "string" && SOURCE.test(src);

const KINDS = [["png", [0x89, 0x50, 0x4e, 0x47]], ["jpeg", [0xff, 0xd8, 0xff]], ["gif", [0x47, 0x49, 0x46, 0x38]], ["webp", [0x52, 0x49, 0x46, 0x46]]];
/** The picture format the bytes are, whatever the file is called; null when none of the four. */
export function pictureKind(bytes) {
  const kind = KINDS.find(([, magic]) => magic.every((value, i) => bytes[i] === value))?.[0] || null;
  return kind === "webp" && String.fromCharCode(...bytes.subarray(8, 12)) !== "WEBP" ? null : kind;
}

const toBase64 = (bytes) => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

/** The decoded pictures of the drawings in this window, by their source. */
export class DrawPictures {
  /** `changed` is called when a picture asked for by `get` can be painted. */
  constructor({ changed = () => {}, createCanvas }) {
    Object.assign(this, { changed, createCanvas });
    this._pictures = new Map();
  }

  async decode(src) {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  }

  _entry(src) {
    let entry = this._pictures.get(src);
    if (!entry) {
      entry = { picture: null };
      entry.done = isPictureSource(src) ? this.decode(src).then((picture) => { entry.picture = picture; }, () => {}) : Promise.resolve();
      this._pictures.set(src, entry);
    }
    return entry;
  }

  /** The picture if it is decoded; if not, null, and `changed` is called once it is. */
  get(src) {
    const known = this._pictures.has(src), entry = this._entry(src);
    if (!known) void entry.done.then(() => { if (entry.picture) this.changed(); });
    return entry.picture;
  }

  /** Before an export: waits for every picture in the drawing. */
  async ready(elements) { await Promise.all(elements.filter((el) => el.type === "image").map((el) => this._entry(el.src).done)); }

  /** { src, width, height } of a picture file, small enough for a drawing. */
  async prepare(bytes) {
    const kind = pictureKind(bytes);
    const unreadable = () => contractError("NOT_A_PICTURE", "This is not a picture Draw can show (PNG, JPEG, WebP or GIF)");
    if (!kind) throw unreadable();
    const original = `data:image/${kind};base64,${toBase64(bytes)}`;
    let picture;
    try { picture = await this.decode(original); } catch { throw unreadable(); }
    const width = picture.naturalWidth || picture.width, height = picture.naturalHeight || picture.height;
    if (!width || !height) throw unreadable();
    const scale = Math.min(1, MAX_PICTURE_SIDE / Math.max(width, height));
    // A camera's JPEG says where it was taken; painted anew, the drawing does not.
    if (scale === 1 && kind !== "jpeg" && bytes.length <= KEEP_BYTES) return { src: original, width, height };
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const canvas = this.createCanvas(w, h);
    canvas.getContext("2d").drawImage(picture, 0, 0, w, h);
    const type = kind === "jpeg" ? "image/jpeg" : "image/png";
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));
    if (blob?.type !== type || !blob.size) throw contractError("PICTURE_FAILED", "The picture could not be prepared");
    return { src: `data:${type};base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}`, width: w, height: h };
  }
}
