import { randomBytes, randomUUID } from "node:crypto";
import { mailArgument } from "../accounts/MailConnection.js";

// The one place a mail is turned into the text that is sent, for every account that takes a whole message.

export const newMessageId = () => `<${randomUUID()}@appmage.online>`;

/** A person as written anywhere ("a@b", "Ana <a@b>", { name, address }) as { name, address }; address "" when there is none. */
export function mailbox(value) {
  const given = typeof value === "string" ? { address: value } : (value || {});
  const text = String(given.address || given.email || given.value || "").trim();
  const [, inside] = /<([^<>]*)>\s*$/u.exec(text) || [];
  const address = (inside ?? text).trim();
  const name = String(given.name || (inside === undefined ? "" : text.slice(0, text.lastIndexOf("<")).trim().replace(/^"|"$/gu, "")) || "").trim();
  return { name: name === address ? "" : name, address };
}

const mailboxes = (list) => (list || []).map(mailbox).filter((m) => m.address);
const plainText = (text) => /^[\x20-\x7e]*$/u.test(text);

/** Header text in any language, folded into encoded words of at most 75 characters. */
function encoded(value) {
  const text = mailArgument(value);
  if (plainText(text) && text.length <= 60 && !text.includes("=?")) return text;
  const words = [];
  let piece = "";
  for (const char of text) {
    if (Buffer.byteLength(piece + char) > 42) { words.push(piece); piece = ""; }
    piece += char;
  }
  if (piece) words.push(piece);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

function addressHeader(list) {
  return mailboxes(list).map(({ name, address }) => {
    const safe = mailArgument(address);
    if (!name) return safe;
    return `${plainText(name) ? `"${mailArgument(name).replace(/[\\"]/gu, "\\$&")}"` : encoded(name)} <${safe}>`;
  }).join(",\r\n ");
}

/** name="…" for a file; other alphabets also as RFC 2231, which is what mail programs read first. */
function fileParameter(key, filename) {
  const name = String(filename).replace(/[\r\n\0]/gu, " ");
  const simple = name.replace(/[^\x20-\x7e]/gu, "_").replace(/[\\"]/gu, "_");
  if (simple === name) return `${key}="${name}"`;
  const extended = encodeURIComponent(name).replace(/['()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${key}="${simple}"; ${key}*=UTF-8''${extended}`;
}

const lines76 = (base64) => String(base64).replace(/.{1,76}/gu, "$&\r\n");
/** Only real Message-IDs: an id of our own database means nothing to another mail program. */
const messageIds = (value) => (Array.isArray(value) ? value : String(value || "").split(/\s+/u)).map((id) => String(id).trim()).filter((id) => /^<?[^\s<>]+@[^\s<>]+>?$/u.test(id)).map((id) => `<${id.replace(/^<|>$/gu, "")}>`);

/**
 * @param {object} draft from, to, cc, bcc, subject, bodyText, bodyHtml, attachments ({ filename, contentType, dataBase64 }), inReplyTo, references, messageId, date (now, when there is none)
 * @param {{ includeBcc?: boolean }} options Bcc is written only for a service that reads the recipients from the message
 *   and removes it (Gmail); over SMTP it would show the hidden people to everybody.
 */
export function buildMimeMessage(draft, { includeBcc = false } = {}) {
  const messageId = draft.messageId || newMessageId();
  const inReplyTo = messageIds(draft.inReplyTo)[0];
  const references = [...new Set(messageIds(draft.references))].slice(-20);
  const headers = [
    `From: ${addressHeader([draft.from])}`,
    `To: ${addressHeader(draft.to)}`,
    mailboxes(draft.cc).length ? `Cc: ${addressHeader(draft.cc)}` : null,
    includeBcc && mailboxes(draft.bcc).length ? `Bcc: ${addressHeader(draft.bcc)}` : null,
    `Subject: ${encoded(draft.subject || "")}`,
    `Date: ${(draft.date ? new Date(draft.date) : new Date()).toUTCString().replace(/GMT$/u, "+0000")}`,
    `Message-ID: ${mailArgument(messageId)}`,
    inReplyTo ? `In-Reply-To: ${inReplyTo}` : null,
    references.length ? `References: ${references.join("\r\n ")}` : null,
    "MIME-Version: 1.0"
  ].filter(Boolean);

  const body = `Content-Type: ${draft.bodyHtml ? "text/html" : "text/plain"}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines76(Buffer.from(draft.bodyHtml || draft.bodyText || "").toString("base64"))}`;
  const attachments = draft.attachments || [];
  if (!attachments.length) return { messageId, raw: `${headers.join("\r\n")}\r\n${body}` };

  const boundary = `====AppMage_Boundary_${randomBytes(8).toString("hex")}====`;
  const parts = attachments.map((att) => {
    if (typeof att.dataBase64 !== "string") throw Object.assign(new Error(`The attached file has no content: ${att.filename}`), { code: "ATTACHMENT_MISSING", filename: att.filename });
    const type = /^[\w.+-]+\/[\w.+-]+$/u.test(att.contentType || "") ? att.contentType : "application/octet-stream";
    const filename = att.filename || "attachment";
    return `--${boundary}\r\nContent-Type: ${type}; ${fileParameter("name", filename)}\r\nContent-Disposition: attachment; ${fileParameter("filename", filename)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines76(att.dataBase64)}\r\n`;
  });
  return { messageId, raw: `${headers.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${body}\r\n${parts.join("")}--${boundary}--\r\n` };
}
