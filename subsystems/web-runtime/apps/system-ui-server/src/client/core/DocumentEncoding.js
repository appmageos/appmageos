// How a text file's bytes become text and go back without losing any of them.
//
// A file is read as UTF-8 only when it is UTF-8. Otherwise it is UTF-16 (from its byte order mark,
// or from where its zero bytes stand) or, when neither fits, Windows-1252: there every byte is a
// character, so any file at all comes back byte for byte. A choice is taken only after writing the
// text again gave the same bytes. A character the file's encoding has no place for is an error with
// a name (ENCODING_CANNOT_HOLD), never a question mark in the file.
//
// An editor joins its lines with "\n". A file whose every line ends the Windows way (or the old Mac
// way) is therefore given to it with "\n" and its format remembers the ending (`eol`), so an edit
// changes only the edited lines. A file that mixes endings keeps them in its text.

/** format: { encoding: utf-8 | utf-16le | utf-16be | windows-1252, bom, eol?: crlf | cr }. Without eol the text holds its own line endings. */
export const UTF8 = Object.freeze({ encoding: "utf-8", bom: false });
const LABELS = { "utf-8": "UTF-8", "utf-16le": "UTF-16 LE", "utf-16be": "UTF-16 BE", "windows-1252": "Windows-1252" };
const MARKS = { "utf-8": [0xef, 0xbb, 0xbf], "utf-16le": [0xff, 0xfe], "utf-16be": [0xfe, 0xff] };
const EOLS = { crlf: "\r\n", cr: "\r" };
const SAMPLE = 64 * 1024;

export const isPlainUtf8 = (format) => !format || (format.encoding === "utf-8" && !format.bom);
export const sameFormat = (a, b) => (a?.encoding || "utf-8") === (b?.encoding || "utf-8") && Boolean(a?.bom) === Boolean(b?.bom) && (a?.eol || null) === (b?.eol || null);

/** The name shown in the status bar: a technical name, the same in every language. */
export const encodingLabel = (format) => `${LABELS[format?.encoding] || LABELS["utf-8"]}${format?.bom && format.encoding === "utf-8" ? " BOM" : ""}`;

/** The name of a line ending that is not the usual one ("CRLF", "CR"), else "". The same in every language. */
export const lineEndingLabel = (format) => (EOLS[format?.eol] ? format.eol.toUpperCase() : "");
/** Another encoding for the same document: its line endings stay. */
export const withLineEnding = (format, from) => (from?.eol ? { ...format, eol: from.eol } : format);

/** The text with the line endings its file has. */
export const withFileLines = (text, format) => (EOLS[format?.eol] ? text.replace(/\r\n?|\n/gu, EOLS[format.eol]) : text);

/** The text with one line ending throughout: the one most lines of `like` have. */
export function withCommonLines(text, like) {
  const crlf = like.match(/\r\n/gu)?.length || 0;
  const cr = (like.match(/\r/gu)?.length || 0) - crlf;
  const lf = (like.match(/\n/gu)?.length || 0) - crlf;
  const eol = crlf >= cr && crlf >= lf && crlf ? "\r\n" : cr > lf ? "\r" : "\n";
  return text.replace(/\r\n?|\n/gu, eol);
}

/** { text, format } with "\n" lines when every line of the text ends in the same other way; else as it came. */
export function normalizeLines({ text, format }) {
  if (format?.eol || typeof text !== "string" || !text.includes("\r")) return { text, format };
  const lf = text.includes("\n");
  if (lf && /\r(?!\n)|(?<!\r)\n/u.test(text)) return { text, format };
  return { text: text.replaceAll(lf ? "\r\n" : "\r", "\n"), format: { ...(format || UTF8), eol: lf ? "crlf" : "cr" } };
}

// Bytes 0x80 to 0x9F of Windows-1252; every other byte is the character with its own number. Its own
// table, because not every engine's TextDecoder follows the standard here.
const HIGH = "\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178";
const BYTE_OF = new Map(Array.from({ length: 256 }, (_, byte) => [byte >= 0x80 && byte < 0xa0 ? HIGH[byte - 0x80] : String.fromCharCode(byte), byte]));
const CHAR_OF = [...BYTE_OF.keys()];

function decode(bytes, encoding) {
  if (encoding !== "windows-1252") return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
  const parts = [];
  for (let at = 0; at < bytes.length; at += 8192) parts.push(Array.from(bytes.subarray(at, at + 8192), (byte) => CHAR_OF[byte]).join(""));
  return parts.join("");
}

const cannotHold = (format, characters) => Object.assign(
  new Error(`${encodingLabel(format)} cannot hold: ${characters.join(" ")}`),
  { code: "ENCODING_CANNOT_HOLD", encoding: encodingLabel(format), characters }
);

export function encodeDocument(text, format = UTF8) {
  const { encoding, bom } = format || UTF8;
  text = withFileLines(text, format);
  const mark = bom ? MARKS[encoding] || [] : [];
  if (encoding === "utf-8") {
    const body = new TextEncoder().encode(text);
    const out = new Uint8Array(mark.length + body.length);
    out.set(mark); out.set(body, mark.length);
    return out;
  }
  if (encoding === "windows-1252") {
    const out = new Uint8Array(text.length);
    const missing = new Set();
    let at = 0;
    for (const char of text) {
      const byte = BYTE_OF.get(char);
      if (byte === undefined) { if (missing.size < 5) missing.add(char); } else out[at++] = byte;
    }
    if (missing.size) throw cannotHold(format, [...missing]);
    return out.subarray(0, at);
  }
  if (encoding !== "utf-16le" && encoding !== "utf-16be") throw Object.assign(new Error("Unknown text encoding"), { code: "INVALID_ENCODING" });
  const out = new Uint8Array(mark.length + text.length * 2);
  out.set(mark);
  const view = new DataView(out.buffer);
  for (let i = 0; i < text.length; i += 1) view.setUint16(mark.length + i * 2, text.charCodeAt(i), encoding === "utf-16le");
  return out;
}

const startsWith = (bytes, mark) => mark.every((byte, i) => bytes[i] === byte);

/** UTF-16 without a mark: ordinary text has its zero bytes on one side of each pair. */
function zeroSide(bytes) {
  const length = Math.min(bytes.length, SAMPLE) & ~1;
  if (length < 2) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < length; i += 2) { if (!bytes[i]) even += 1; if (!bytes[i + 1]) odd += 1; }
  const pairs = length / 2;
  if (odd > pairs * 0.4 && even < pairs * 0.05) return "utf-16le";
  if (even > pairs * 0.4 && odd < pairs * 0.05) return "utf-16be";
  return null;
}

/** bytes -> { text, format }; encodeDocument(text, format) gives the same bytes again. */
export function decodeDocument(bytes) {
  const candidates = [];
  for (const [encoding, mark] of Object.entries(MARKS)) if (startsWith(bytes, mark)) candidates.push({ encoding, bom: true });
  const side = zeroSide(bytes);
  if (side) candidates.push({ encoding: side, bom: false });
  candidates.push(UTF8, { encoding: "windows-1252", bom: false });
  for (const format of candidates) {
    try {
      const body = format.bom ? bytes.subarray(MARKS[format.encoding].length) : bytes;
      const text = decode(body, format.encoding);
      const again = encodeDocument(text, format);
      if (again.length === bytes.length && again.every((byte, i) => byte === bytes[i])) return { text, format };
    } catch { /* not this encoding: the next one */ }
  }
  throw Object.assign(new Error("The text could not be decoded"), { code: "DOCUMENT_READ_FAILED" });
}

export function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
