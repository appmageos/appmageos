// What a mailto:, tel:, sip: or whatsapp: link asks for, read as untrusted input: anyone can write such a link on a web page.
//
// A link only fills in the composer or the dial pad, where the person sees every field and sends or
// dials themselves. So a mail link gives recipients (Bcc too: the composer shows it), a subject and
// plain text; every other field (attachments, From, reply headers) is dropped. A phone link gives
// only what can be dialled. A chat link gives a phone number and plain text for the message box.
// Used by the server (DesktopAppRegistryService.openUrl) and by the apps that receive the result.

const MOST_RECIPIENTS = 50;
const LONGEST_SUBJECT = 500;
const LONGEST_BODY = 20_000;
const LONGEST_CHAT_TEXT = 4_000;
const ADDRESS = /^[^\s@<>()[\]\\,;:"\p{C}]{1,64}@[^\s@<>()[\]\\,;:"\p{C}]{1,253}$/u;
const PHONE_NUMBER = /^\+?[0-9*#]{1,32}$/u;
const SIP_ADDRESS = /^(?:[A-Za-z0-9._+~*-]{1,64}@)?[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?$/u;

function decoded(text) {
  try { return decodeURIComponent(text); } catch { return ""; }
}

/** One line: no control, line or text-direction characters. */
const oneLine = (text) => text.replace(/[\p{C}\u2028\u2029]+/gu, " ").trim();
const plainText = (text) => text.replace(/\r\n?/gu, "\n").replace(/[^\P{C}\n\t]/gu, "");

/** {to, cc, bcc, subject, body} of a mailto: link, or null when it is not one. */
export function mailFromLink(link) {
  const match = /^mailto:([^?#]*)(?:\?([^#]*))?/iu.exec(String(link ?? "").trim());
  if (!match) return null;
  const mail = { to: [], cc: [], bcc: [], subject: "", body: "" };
  const seen = new Set();
  const add = (list, text) => {
    for (const part of decoded(text).split(/[,;]/u)) {
      const address = part.trim();
      const key = address.toLowerCase();
      if (!ADDRESS.test(address) || seen.has(key) || seen.size >= MOST_RECIPIENTS) continue;
      seen.add(key);
      list.push(address);
    }
  };
  add(mail.to, match[1]);
  // Not URLSearchParams: a "+" in a mail link is a plus sign.
  for (const field of (match[2] || "").split("&")) {
    const at = field.indexOf("=");
    if (at < 0) continue;
    const name = decoded(field.slice(0, at)).toLowerCase();
    const value = field.slice(at + 1);
    if (name === "to" || name === "cc" || name === "bcc") add(mail[name], value);
    else if (name === "subject") mail.subject ||= oneLine(decoded(value)).slice(0, LONGEST_SUBJECT);
    else if (name === "body") mail.body ||= plainText(decoded(value)).slice(0, LONGEST_BODY);
  }
  return mail;
}

/** The same mail as a link with nothing else in it, for another mail app. */
export function linkFromMail({ to = [], cc = [], bcc = [], subject = "", body = "" }) {
  const list = (addresses) => addresses.map(encodeURIComponent).join(",");
  const fields = [["cc", list(cc)], ["bcc", list(bcc)], ["subject", encodeURIComponent(subject)], ["body", encodeURIComponent(body.replace(/\n/gu, "\r\n"))]]
    .filter(([, value]) => value).map(([name, value]) => `${name}=${value}`);
  return `mailto:${list(to)}${fields.length ? `?${fields.join("&")}` : ""}`;
}

/** The number or address a tel:, sip: or sips: link names ("+15550100", "sip:ada@example.org"), or null. */
export function dialTargetFromLink(link) {
  const match = /^(tel|sips?):([^;?]*)/iu.exec(String(link ?? "").trim());
  if (!match) return null;
  const target = decoded(match[2]).split(/[;?]/u)[0].trim();
  if (match[1].toLowerCase() === "tel") {
    const number = target.replace(/[\s().\u2010-\u2015/-]/gu, "");
    return PHONE_NUMBER.test(number) ? number : null;
  }
  return SIP_ADDRESS.test(target) ? `sip:${target}` : null;
}

/** The other side of a call as people write it: "+15550100" for sip:+15550100@pbx.example.org;transport=tls, "ada@example.org" for a name. */
export function peerLabel(uri) {
  const match = /^(?:tel|sips?):([^;?]*)/iu.exec(String(uri ?? "").trim());
  if (!match) return String(uri ?? "").trim();
  const user = decoded(match[1].split("@")[0]).replace(/[\p{C}]/gu, "");
  return PHONE_NUMBER.test(user) ? user : match[1];
}

/**
 * {phone, text} of a whatsapp: link that opens a chat ("whatsapp://send?phone=15550100&text=Hello"), or null for
 * any other (a group invitation, a number that is none). phone is null when the link names nobody.
 */
export function chatFromLink(link) {
  const match = /^whatsapp:(?:\/\/)?([^?#]*)(?:\?([^#]*))?/iu.exec(String(link ?? "").trim());
  if (!match || !/^(?:send)?\/*$/iu.test(match[1])) return null;
  const chat = { phone: null, text: "" };
  for (const field of (match[2] || "").split("&")) {
    const at = field.indexOf("=");
    if (at < 0) continue;
    const name = field.slice(0, at).toLowerCase();
    if (name === "phone" && !chat.phone) {
      const digits = decoded(field.slice(at + 1)).replace(/[\s().\u2010-\u2015+-]/gu, "");
      if (!digits) continue;
      if (!/^[1-9][0-9]{6,14}$/u.test(digits)) return null;
      chat.phone = `+${digits}`;
    } else if (name === "text") chat.text ||= plainText(decoded(field.slice(at + 1).replace(/\+/gu, " "))).slice(0, LONGEST_CHAT_TEXT);
  }
  return chat;
}
