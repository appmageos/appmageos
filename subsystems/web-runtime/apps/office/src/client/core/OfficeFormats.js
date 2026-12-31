import { contractError, decodeDocument, path } from "@appmage/app-sdk";

/**
 * What Office does with each kind of file. `writes` is true only for formats Office can write back without losing what
 * was in the file; the others open, and their changes go into a new file (`saveAs`). `opens: false` is said on screen
 * instead of showing something that is not in the file.
 */
const FORMATS = Object.freeze({
  ".docx": { type: "writer", writes: true, saveAs: [".docx"] },
  ".txt": { type: "writer", text: true, writes: true, saveAs: [".txt", ".docx"] },
  ".md": { type: "writer", text: true, writes: true, saveAs: [".md", ".docx"] },
  ".odt": { type: "writer", opens: false },   // the bundled editor has no reader for it
  ".doc": { type: "writer", opens: false },
  ".xlsx": { type: "sheets", writes: true, saveAs: [".xlsx"] },
  ".xlsm": { type: "sheets", writes: true, saveAs: [".xlsm"] },
  ".csv": { type: "sheets", text: true, writes: true, saveAs: [".csv", ".xlsx"] },
  ".tsv": { type: "sheets", text: true, writes: true, saveAs: [".tsv", ".xlsx"] },
  ".xls": { type: "sheets", writes: false, saveAs: [".xlsx"] },
  ".ods": { type: "sheets", writes: false, saveAs: [".xlsx"] },
  ".pptx": { type: "slides", opens: false },
  ".ppt": { type: "slides", opens: false },
  ".odp": { type: "slides", opens: false },
  ".pdf": { type: "pdf", writes: true, saveAs: [".pdf"] }   // highlights, drawings and notes; the pages stay as they are
});

/** Any other file is read as plain text; one that is not text is refused when it is decoded. */
const PLAIN_TEXT = Object.freeze({ type: "writer", text: true, writes: true, saveAs: [".txt", ".docx"] });
const NEW_DOCUMENT = Object.freeze({ writer: ".docx", sheets: ".xlsx" });

export const extensionOf = (filePath) => (path.extname(String(filePath || "")) || "").toLowerCase();

export function formatOf(filePath) {
  const extension = extensionOf(filePath);
  const known = FORMATS[extension] || PLAIN_TEXT;
  return { extension, opens: true, text: false, named: known !== PLAIN_TEXT, ...known, saveAs: known === PLAIN_TEXT && extension ? [extension, ".docx"] : known.saveAs || [] };
}

export const newDocumentExtension = (docType) => NEW_DOCUMENT[docType] || null;

/** The formats this tab can be saved as: its own first when Office can write it, then the others. */
export function saveAsExtensions(tab) {
  if (!tab?.path) return [newDocumentExtension(tab?.docType)].filter(Boolean);
  return formatOf(tab.path).saveAs;
}

export function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

export async function digestBytes(bytes) {
  const checksum = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return `sha256:${Array.from(checksum, value => value.toString(16).padStart(2, "0")).join("")}`;
}

/** The text of a file with its encoding (`encoding`, `bom`), or a refusal when it is not text at all. */
export function decodeText(bytes) {
  const { text, format } = decodeDocument(bytes);
  if (text.includes("\0")) throw contractError("DOCUMENT_UNSUPPORTED", "The file is not text");
  return { text, ...format };
}

export const sameBytes = (a, b) => a.length === b.length && a.every((byte, index) => byte === b[index]);

/** #RRGGBB as the Assistant gives it; `none` where a colour can be taken away. */
export function checkedColor(color, { none = false } = {}) {
  if (!/^#[0-9a-f]{6}$/iu.test(color) && !(none && color === "none")) throw contractError("COLOR_INVALID", `A colour is #RRGGBB${none ? " or none" : ""}`);
  return color;
}
