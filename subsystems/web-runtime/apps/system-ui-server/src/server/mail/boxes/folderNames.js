// Folder names on IMAP servers: other alphabets than English are written in "modified UTF-7" (RFC 3501, 5.1.3).

const swapped = (bytes) => { const out = Buffer.from(bytes); return out.length % 2 ? null : out.swap16(); };

/** A folder's path as a person reads it. What is not written properly stays as it is. */
export function readFolderPath(path) {
  return String(path).replace(/&([^-]*)-/gu, (whole, code) => {
    if (!code) return "&";
    const text = /^[A-Za-z0-9+,]+$/u.test(code) ? swapped(Buffer.from(code.replaceAll(",", "/"), "base64"))?.toString("utf16le") : null;
    return text && text.isWellFormed?.() !== false ? text : whole;
  });
}

export function writeFolderPath(name) {
  return String(name).replace(/&/gu, "&-").replace(/[^\x20-\x7e]+/gu, (text) => `&${swapped(Buffer.from(text, "utf16le")).toString("base64").replace(/=+$/u, "").replaceAll("/", ",")}-`);
}
