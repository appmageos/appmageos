// Reading a mail kept as a file (.eml). It is untrusted input like every mail: nonsense gives an odd mail, never an error or a long wait.
import { decodeCharset, decodeTransfer, headerParameters, readHeaders, readParameter, receivedMail } from "./mailText.js";

export const MAX_MAIL_FILE = 60 * 1024 * 1024;
const MAX_PARTS = 500, MAX_DEPTH = 20, MAX_PICTURES = 8 * 1024 * 1024;
const PICTURE = /^image\/(?:png|jpe?g|gif|webp|bmp)$/u;
const ENDINGS = { "text/calendar": ".ics", "image/png": ".png", "image/jpeg": ".jpg", "application/pdf": ".pdf", "text/plain": ".txt", "text/html": ".html" };

/** The header block of a part and what comes after it. */
function split(bytes) {
  if (bytes[0] === 10 || (bytes[0] === 13 && bytes[1] === 10)) return { headers: readHeaders(Buffer.alloc(0)), body: bytes.subarray(bytes[0] === 10 ? 1 : 2) };
  const crlf = bytes.indexOf("\r\n\r\n"), lf = bytes.indexOf("\n\n"), at = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf : lf;
  return at < 0 ? { headers: readHeaders(bytes), body: Buffer.alloc(0) } : { headers: readHeaders(bytes.subarray(0, at)), body: bytes.subarray(at + (at === crlf ? 4 : 2)) };
}

/** The pieces between the boundary lines; a missing last line ends at the end. */
function pieces(body, boundary) {
  const mark = Buffer.from(`--${boundary}`, "latin1"), out = [];
  let from = -1;
  for (let at = body.indexOf(mark); at >= 0; at = body.indexOf(mark, at + mark.length)) {
    if (at && body[at - 1] !== 10) continue;
    let end = at + mark.length;
    const last = body[end] === 45 && body[end + 1] === 45;
    if (last) end += 2;
    while (body[end] === 32 || body[end] === 9) end += 1;
    if (end < body.length && body[end] !== 10 && body[end] !== 13) continue; // the start of a longer boundary
    if (from >= 0) out.push(body.subarray(from, Math.max(from, at - (body[at - 2] === 13 ? 2 : 1))));
    if (last || out.length >= MAX_PARTS) return out;
    const line = body.indexOf(10, end);
    from = line < 0 ? body.length : line + 1;
  }
  if (from >= 0) out.push(body.subarray(from));
  return out;
}

/** { mail, files: [{ filename, contentType, sizeBytes, cid, inline, bytes }] }; null when these bytes are no mail. */
export function readMailFile(input) {
  const bytes = input[0] === 0xef && input[1] === 0xbb ? input.subarray(3) : input;
  const from = bytes.subarray(0, 5).toString("latin1") === "From " ? bytes.subarray(bytes.indexOf(10) + 1) : bytes; // the first line of an mbox file
  const { headers } = split(from), files = [];
  if (!["From", "Subject", "Date", "Message-ID"].some((name) => headers.get(name))) return null;
  let plain = "", html = "", parts = 0;
  const walk = (part, depth, inAlternative) => {
    if (++parts > MAX_PARTS) return;
    const { headers: h, body } = split(part), typeLine = h.get("Content-Type"), type = (/^\s*([\w.+-]+\/[\w.+-]+)/u.exec(typeLine)?.[1] || "text/plain").toLowerCase(), parameters = headerParameters(typeLine);
    if (type.startsWith("multipart/") && parameters.boundary && depth < MAX_DEPTH) { for (const piece of pieces(body, parameters.boundary)) walk(piece, depth + 1, type === "multipart/alternative"); return; }
    const disposition = h.get("Content-Disposition"), attached = /^\s*attachment\b/iu.test(disposition);
    const filename = readParameter(headerParameters(disposition), "filename") || readParameter(parameters, "name");
    const content = decodeTransfer(body, h.get("Content-Transfer-Encoding"));
    if (/^text\/(?:plain|html)$/u.test(type) && !attached && (!filename || inAlternative)) {
      const text = decodeCharset(content, parameters.charset);
      if (type === "text/html") html += text; else plain += `${plain && text ? "\n" : ""}${text}`;
      return;
    }
    const cid = h.get("Content-ID").replace(/^<|>$/gu, "");
    files.push({ filename: filename || (type === "message/rfc822" ? "message.eml" : `attachment${ENDINGS[type] || ""}`), contentType: type, sizeBytes: content.length, ...(cid ? { cid } : {}), ...(cid && !attached ? { inline: true } : {}), bytes: content });
  };
  walk(from, 0, false);
  const { ref: _ref, place: _place, attachments: _none, unsubscribe: _list, ...mail } = receivedMail({ get: headers.get, plain, html, date: headers.get("Date") });
  return { mail: { ...mail, ...(Number.isFinite(Date.parse(headers.get("Date"))) ? {} : { date: null }) }, files };
}

/** The pictures that belong into the text, by their cid, as data: addresses. */
export function ownPictures(files) {
  let left = MAX_PICTURES;
  return Object.fromEntries(files.filter((f) => f.cid && PICTURE.test(f.contentType) && (left -= f.bytes.length) >= 0).map((f) => [f.cid, `data:${f.contentType};base64,${f.bytes.toString("base64")}`]));
}
