import { parsePhoneNumberFromString } from "libphonenumber-js/max";

const PRIVATE_IDENTITIES = new Set(["anonymous", "restricted", "private", "unknown", "unavailable"]);

export function regionFromLocale(locale, fallback = "US") {
  const match = String(locale || "").replace("-", "_").match(/[_-]([A-Za-z]{2})(?:\.|$)/);
  return (match?.[1] || fallback).toUpperCase();
}

export function extractAddressUser(raw) {
  let value = String(raw || "").trim();
  const bracketed = value.match(/<\s*(?:sips?|tel):([^>]+)>/i);
  if (bracketed) value = bracketed[1];
  value = value.replace(/^(?:sips?|tel):/i, "").split("?")[0];
  value = value.split("@")[0].split(";")[0];
  try { value = decodeURIComponent(value); } catch {}
  return value.trim();
}

export function normalizePhoneIdentity(raw, defaultRegion = "US") {
  const addressUser = extractAddressUser(raw);
  if (!addressUser) return { raw: String(raw || ""), addressUser: "", kind: "empty", canonical: "", matchKeys: [] };
  if (PRIVATE_IDENTITIES.has(addressUser.toLowerCase())) {
    return { raw: String(raw || ""), addressUser, kind: "private", canonical: "", matchKeys: [] };
  }
  const unicodeDigits = addressUser.replace(/[０-９]/g, digit => String(digit.charCodeAt(0) - 0xFF10));
  const candidate = unicodeDigits.replace(/^00(?=\d)/, "+");
  const phone = parsePhoneNumberFromString(candidate, defaultRegion);
  if (phone?.isPossible()) {
    const canonical = phone.number;
    return {
      raw: String(raw || ""), addressUser, kind: "phone", canonical,
      nationalNumber: phone.nationalNumber, country: phone.country || null,
      countryCallingCode: phone.countryCallingCode, extension: phone.ext || null,
      possible: true, valid: phone.isValid(), matchKeys: [canonical, `${phone.countryCallingCode}${phone.nationalNumber}`]
    };
  }
  const digits = unicodeDigits.replace(/\D/g, "");
  return { raw: String(raw || ""), addressUser, kind: digits ? "digits" : "sip", canonical: digits, possible: false, valid: false, matchKeys: digits ? [digits] : [addressUser.toLowerCase()] };
}

export function comparePhoneIdentities(left, right, defaultRegion = "US") {
  const a = typeof left === "object" && left?.matchKeys ? left : normalizePhoneIdentity(left, defaultRegion);
  const b = typeof right === "object" && right?.matchKeys ? right : normalizePhoneIdentity(right, defaultRegion);
  if (!a.matchKeys.length || !b.matchKeys.length) return { matched: false, confidence: "none" };
  if (a.canonical && b.canonical && a.canonical === b.canonical) return { matched: true, confidence: "exact" };
  if (a.kind === "phone" && b.kind === "phone" && a.nationalNumber === b.nationalNumber && a.countryCallingCode === b.countryCallingCode) {
    return { matched: true, confidence: "equivalent" };
  }
  if (a.kind === "sip" && b.kind === "sip" && a.addressUser.toLowerCase() === b.addressUser.toLowerCase()) return { matched: true, confidence: "sip-exact" };
  return { matched: false, confidence: "none" };
}

/**
 * Extracts and classifies WhatsApp JID information
 */
export function extractWhatsAppJidInfo(rawJid) {
  if (!rawJid) return { jid: "", user: "", server: "", kind: "unknown", isGroup: false, isLid: false };
  let jid = String(rawJid).trim();
  let device = undefined;
  // Strip device suffixes e.g. 12345:1@s.whatsapp.net -> 12345@s.whatsapp.net
  if (jid.includes(":") && jid.includes("@")) {
    const [userPart, rest] = jid.split(":");
    const [devPart, serverPart] = rest.split("@");
    const parsedDev = Number(devPart);
    if (!isNaN(parsedDev)) device = parsedDev;
    jid = `${userPart}@${serverPart}`;
  }
  const parts = jid.split("@");
  const user = parts[0] || "";
  const server = parts[1] || "";

  let kind = "unknown";
  let isGroup = false;
  let phoneNormalized = null;

  if (server === "g.us" || jid.endsWith("@g.us")) {
    kind = "group";
    isGroup = true;
  } else if (server === "lid" || jid.endsWith("@lid")) {
    kind = "lid";
  } else if (server === "s.whatsapp.net" || jid.endsWith("@s.whatsapp.net")) {
    kind = "phone";
    phoneNormalized = user.startsWith("+") ? user : `+${user}`;
  } else if (server === "broadcast" || jid.endsWith("@broadcast")) {
    kind = "broadcast";
  } else if (server === "newsletter" || jid.endsWith("@newsletter")) {
    kind = "newsletter";
  }

  return { jid, user, server, kind, isGroup, isLid: kind === "lid", device, phoneNormalized };
}

const GENERIC_TITLES = new Set([
  "WhatsApp Business Account", "WhatsApp Contact", "WhatsApp Group",
  "WhatsApp User", "New Chat", "Contact", "Contacts"
]);

// WhatsApp privacy-masked identifiers, e.g. "+91∙∙∙∙∙∙∙∙76" — not a name.
const MASKED_NUMBER = /[•∙·‧・･*x]/i;
function isMaskedNumber(s) {
  return MASKED_NUMBER.test(s) && /\d/.test(s);
}

export function isPlaceholderTitle(title) {
  if (!title || !String(title).trim()) return true;
  const t = String(title).trim();
  return t.startsWith("+") || /^\d[\d\s()-]+$/.test(t) || isMaskedNumber(t) || GENERIC_TITLES.has(t);
}

function clean(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s || GENERIC_TITLES.has(s) || isMaskedNumber(s)) return null;
  return s;
}

/**
 * Deterministic WhatsApp display-name resolver.
 *
 * Accepts several key spellings for the same source because callers across
 * the codebase disagree (`waContactName` vs `contactName`, `phone` vs
 * `phoneNumber`, `groupSubject` vs `chatName`). Precedence for a person:
 *   1. linked local / Unified Contacts name
 *   2. verified WhatsApp Business name
 *   3. WhatsApp phonebook contact name
 *   4. push / notify name
 *   5. normalized E.164 phone
 *   6. generic fallback
 */
export function resolveWhatsAppDisplayName(input = {}) {
  const isGroup = Boolean(input.isGroup || input.kind === "group");
  const localContactName = clean(input.localContactName ?? input.linkedContactName);
  const verifiedBizName = clean(input.verifiedBizName ?? input.verifiedName);
  const waContactName = clean(input.waContactName ?? input.contactName);
  const pushName = clean(input.pushName ?? input.notify ?? input.senderName);
  const groupSubject = clean(input.groupSubject ?? input.chatName ?? input.subject ?? input.name ?? input.title);
  const phoneRaw = input.phone ?? input.phoneNumber ?? input.senderPhone ?? null;

  if (isGroup) {
    return groupSubject || clean(input.knownGroupSubject) || "WhatsApp Group";
  }

  // Non-phone-looking chat/contact name provided directly (e.g. from bridge
  // getChats) is a legitimate source too.
  const directName = clean(input.name ?? input.title);
  const chatNameCandidate = (directName && !directName.startsWith("+")) ? directName : null;

  const byPrecedence = localContactName
    || verifiedBizName
    || waContactName
    || chatNameCandidate
    || (pushName && !pushName.startsWith("+") ? pushName : null);
  if (byPrecedence) return byPrecedence;

  if (phoneRaw) {
    const p = String(phoneRaw).trim();
    if (p) return p.startsWith("+") ? p : `+${p.replace(/[^0-9]/g, "")}`;
  }

  if (input.jid) {
    const info = extractWhatsAppJidInfo(input.jid);
    if (info.phoneNormalized) return info.phoneNormalized;
  }

  return "WhatsApp Contact";
}

