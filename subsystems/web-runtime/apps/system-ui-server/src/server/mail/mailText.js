// Reading what another mail program wrote: headers, people, file names and text in any alphabet. Everything here is
// untrusted input: these functions only turn bytes into text and never throw on nonsense.
import { readUnsubscribe } from "./listUnsubscribe.js";

/** Bytes as text. A server's plain "latin1" is windows-1252 in practice; an unknown alphabet is read as UTF-8, else as that. */
export function decodeCharset(bytes, charset = "") {
  const name = String(charset || "").trim().toLowerCase().replace(/^(?:x-|cp-?(?=\d))/u, (m) => (m.startsWith("cp") ? "windows-" : m));
  if (name && !/^(?:us-ascii|ascii|utf-?8|unknown-8bit)$/u.test(name)) {
    try { return new TextDecoder(name).decode(bytes); } catch { /* not an alphabet we know */ }
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* not UTF-8 */ }
  if (/^utf-?8$/u.test(name)) return new TextDecoder("utf-8").decode(bytes);
  try { return new TextDecoder("windows-1252").decode(bytes); } catch { return Buffer.from(bytes).toString("latin1"); }
}

/** Undoes a part's Content-Transfer-Encoding. */
export function decodeTransfer(bytes, encoding = "") {
  const kind = String(encoding || "").trim().toLowerCase();
  if (kind === "base64") return Buffer.from(Buffer.from(bytes).toString("latin1").replace(/[^A-Za-z0-9+/]/gu, ""), "base64");
  if (kind === "quoted-printable") {
    const text = Buffer.from(bytes).toString("latin1").replace(/[ \t]+(?=\r?\n|$)/gu, "").replace(/=\r?\n/gu, "");
    return Buffer.from(text.replace(/=([0-9A-Fa-f]{2})/gu, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "latin1");
  }
  return Buffer.from(bytes);
}

/** Header text with its =?charset?B/Q?…?= words read. Neighbouring words are joined first: a character may be cut between them. */
export function decodeWords(value) {
  const text = String(value ?? "");
  if (!text.includes("=?")) return text;
  const word = /=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bq])\?([^?\s]*)\?=/iu;
  const joined = text.replace(/(\?=)[ \t\r\n]+(?==\?)/gu, "$1");
  let out = "", rest = joined, open = null;
  const flush = () => { if (open) out += decodeCharset(Buffer.concat(open.bytes), open.charset); open = null; };
  for (let m; (m = word.exec(rest));) {
    if (m.index) { flush(); out += rest.slice(0, m.index); }
    const bytes = m[2].toLowerCase() === "b" ? decodeTransfer(Buffer.from(m[3], "latin1"), "base64")
      : Buffer.from(m[3].replace(/_/gu, " ").replace(/=([0-9A-Fa-f]{2})/gu, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "latin1");
    const charset = m[1].toLowerCase();
    if (open?.charset !== charset) { flush(); open = { charset, bytes: [] }; }
    open.bytes.push(bytes);
    rest = rest.slice(m.index + m[0].length);
  }
  flush();
  return out + rest;
}

/** One header block as get(name): the unfolded text of the first header with that name, or "". */
export function readHeaders(bytes) {
  const lines = decodeCharset(bytes, "utf-8-or-not").split(/\r?\n/u);
  const headers = new Map();
  let last = null;
  for (const line of lines) {
    if (/^[ \t]/u.test(line) && last) { last.value += ` ${line.trim()}`; continue; }
    const m = /^([^\s:]+)[ \t]*:(.*)$/u.exec(line);
    if (!m) { if (!line) break; last = null; continue; }
    last = { value: m[2].trim() };
    const name = m[1].toLowerCase();
    if (!headers.has(name)) headers.set(name, last);
  }
  return { get: (name) => headers.get(String(name).toLowerCase())?.value || "" };
}

/**
 * The people of a From, To, Cc or Reply-To header as [{ name, address }]. Commas inside a quoted name ("Doe, Jane"),
 * comments and named groups are understood; an entry without an address is left out.
 */
export function readPeople(value) {
  const people = [];
  let name = "", address = null, comment = "", quoted = false, depth = 0;
  const done = () => {
    const bare = name.trim();
    const mail = (address ?? (/^\S+@\S+$/u.test(bare) ? bare : "")).trim();
    const shown = decodeWords(address === null ? comment : name || comment).replace(/\s+/gu, " ").trim();
    if (mail && !/[\s<>]/u.test(mail)) people.push({ name: shown === mail ? "" : shown, address: mail });
    name = ""; address = null; comment = "";
  };
  const text = String(value ?? "");
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) { if (c === "\\" && i + 1 < text.length) name += text[i += 1]; else if (c === '"') quoted = false; else name += c; continue; }
    if (depth) { if (c === "\\" && i + 1 < text.length) comment += text[i += 1]; else if (c === "(") { depth += 1; comment += c; } else if (c === ")") { depth -= 1; if (depth) comment += c; } else comment += c; continue; }
    if (c === '"') quoted = true;
    else if (c === "(") depth = 1;
    else if (c === "<") { const end = text.indexOf(">", i); address = text.slice(i + 1, end < 0 ? undefined : end).replace(/^@[^:]*:/u, ""); i = end < 0 ? text.length : end; }
    else if (c === "," || c === ";") done();
    else if (c === ":" && address === null && !name.includes("@")) name = ""; // the name of a group
    else name += c;
  }
  done();
  return people;
}

/** The Message-IDs of a header, as they are written. */
export const readMessageIds = (value) => String(value ?? "").match(/<[^<>\s]+>/gu) || [];

/** A parameter of a header such as filename, also when it is split or in another alphabet (RFC 2231). `parameters` has lower-case names. */
export function readParameter(parameters, key) {
  const whole = parameters[key];
  const pieces = Object.keys(parameters).map((name) => { const m = /^(.+?)\*(?:(\d+)(\*)?)?$/u.exec(name); return m?.[1] === key ? { at: Number(m[2] || 0), coded: m[3] === "*" || m[2] === undefined, text: parameters[name] } : null; })
    .filter(Boolean).sort((a, b) => a.at - b.at);
  if (!pieces.length) return whole === undefined || whole === null ? "" : decodeWords(whole);
  const [, charset = "", , first = pieces[0].text] = pieces[0].coded ? /^([^']*)'([^']*)'(.*)$/su.exec(pieces[0].text) || [] : [];
  const bytes = pieces.map((p, i) => {
    const text = i === 0 ? first : p.text;
    return p.coded ? Buffer.from(text.replace(/%([0-9A-Fa-f]{2})/gu, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "latin1") : Buffer.from(text);
  });
  return decodeCharset(Buffer.concat(bytes), charset);
}

/** The parameters after the first ";" of a header value, lower-case names. */
export function headerParameters(value) {
  const parameters = {};
  for (const m of String(value ?? "").matchAll(/;\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/gsu)) parameters[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/gsu, "$1") : m[3];
  return parameters;
}

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** The words of an HTML mail, for its preview and for searching. Only ever used as text. */
export function textOfHtml(html) {
  return String(html ?? "").replace(/<!--[\s\S]*?-->/gu, " ").replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/giu, "\n").replace(/<[^>]*>/gu, " ")
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/giu, (whole, dec, hex, name) => {
      const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : 0;
      return code ? (code <= 0x10ffff ? String.fromCodePoint(code) : whole) : NAMED[name?.toLowerCase()] ?? whole;
    })
    .replace(/[^\S\n]+/gu, " ").replace(/ ?\n ?/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

const MAX_TEXT = 4 * 1024 * 1024;

/** The one form in which every account hands over a received mail (GmailMailbox, ImapMailbox). `get` reads a header. */
export function receivedMail({ ref, get, plain = "", html = "", preview = "", date, place, ...rest }) {
  const bodyText = (plain.trim() ? plain : textOfHtml(html)).slice(0, MAX_TEXT);
  const [from = { name: decodeWords(get("From")).slice(0, 200), address: "" }] = readPeople(get("From"));
  const written = Date.parse(date ?? "");
  return {
    ref, from: { name: from.name || from.address, address: from.address },
    to: readPeople(get("To")), cc: readPeople(get("Cc")), bcc: readPeople(get("Bcc")), replyTo: readPeople(get("Reply-To")),
    // null, not "": an empty header must not wipe out one already stored.
    messageIdHeader: readMessageIds(get("Message-ID"))[0] || null, inReplyTo: readMessageIds(get("In-Reply-To"))[0] || null,
    references: readMessageIds(get("References")).slice(-50).join(" ") || null,
    unsubscribe: readUnsubscribe(get), subject: decodeWords(get("Subject")).trim(), snippet: (preview || bodyText.replace(/\s+/gu, " ")).slice(0, 200) || " ",
    // A mail without HTML has none here: its text is shown as text, with its lines.
    bodyText, bodyHtml: html.slice(0, MAX_TEXT), date: new Date(Number.isFinite(written) ? written : Date.now()).toISOString(), place, attachments: [], ...rest
  };
}
