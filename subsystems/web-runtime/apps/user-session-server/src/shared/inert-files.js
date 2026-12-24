// Files on the system origin that the system did not write (a person's files, received media,
// downloaded pictures): sent so that they are only ever data. Opened as a page they get an origin
// of their own with no script, and WebKit takes their type from us, never from a guess. Pictures,
// video and fetch() on our own pages are unaffected. Used by the session file server
// (SessionServer.js, for every route not registered as `bytes: "system"`) and by the gateway.
import { open } from "node:fs/promises";

const HEAD_BYTES = 8192;

export const INERT_POLICY = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
export const INERT_HEADERS = Object.freeze({ "x-content-type-options": "nosniff", "content-security-policy": INERT_POLICY });

/** Who controls a route's bytes: the image itself, the person's own data, or somewhere else. */
export const BYTES = Object.freeze(["system", "user", "remote"]);

/**
 * Who may call a route: the person's own surfaces ("session"), those and the login screen ("login"),
 * or whoever holds the random link in its address ("link"). SessionServer.js checks it before the
 * handler runs. An installed app reaches no route here: its own host serves its files.
 */
export const ACCESS = Object.freeze(["session", "login", "link"]);

/** Makes a response's headers inert. A route's own policy stays when it is itself a sandbox without our origin. */
export function makeInert(headers) {
  headers.set("x-content-type-options", "nosniff");
  const directives = (headers.get("content-security-policy") || "").split(";").map(part => part.trim().toLowerCase());
  const sandbox = directives.find(part => /^sandbox(?:\s|$)/u.test(part));
  if (!sandbox || sandbox.includes("allow-same-origin")) headers.set("content-security-policy", INERT_POLICY);
  return headers;
}

/** The media type of a file's first bytes: pictures, sounds and video, else null. */
export function mediaTypeOf(head) {
  if (head.length < 4) return null;
  const text = (from, to) => head.toString("latin1", from, to);
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
  if (text(4, 12) === "ftypavif") return "image/avif";
  if (text(0, 4) === "GIF8") return "image/gif";
  if (text(0, 4) === "OggS") return "audio/ogg";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WAVE") return "audio/wav";
  if (text(4, 8) === "ftyp") return text(8, 11) === "M4A" ? "audio/mp4" : "video/mp4";
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "video/webm";
  if (text(0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe6) === 0xe2)) return "audio/mpeg";
  return null;
}

/** The type of a picture used as an icon: the pictures above, an .ico or an SVG document; else null. */
export function iconTypeOf(head) {
  const type = mediaTypeOf(head);
  if (type) return type.startsWith("image/") ? type : null;
  if (head.length >= 4 && head.readUInt32BE(0) === 0x00000100) return "image/x-icon";
  let text = head.toString("utf8").replace(/^\uFEFF/u, "");
  for (let before = null; before !== text;) {
    before = text;
    text = text.trimStart().replace(/^<\?xml[^>]*\?>/iu, "").replace(/^<!--[\s\S]*?(?:-->|$)/u, "").replace(/^<!DOCTYPE\s+svg[^>[]*(?:\[[^\]]*\]\s*)?>/iu, "");
  }
  return /^<(?:svg:)?svg[\s>]/iu.test(text) ? "image/svg+xml" : null;
}

/** The first bytes of a file (async), or an empty buffer. */
export async function headOf(file) {
  let handle;
  try {
    handle = await open(file, "r");
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return Buffer.alloc(0);
  } finally {
    await handle?.close().catch(() => {});
  }
}
