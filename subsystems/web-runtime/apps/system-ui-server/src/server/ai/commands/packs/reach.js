// 2026-12-09 test laptop showcase s05: "tell Priya ..." ended in "no active chat thread" (chat send needs a
// conversation id the model did not have), and "play some focus music" in "No app is playing"
// (media resume only resumes a player). These are the reads and choices behind "contacts message"
// and "media play": who the person is, how to reach them, and what to play. Pure functions over
// what the reads returned, so the choice is tested without a session.

import { soundKey } from "../../../contacts/NameSound.js";

const list = (x, ...keys) => (Array.isArray(x) ? x : keys.map((k) => x?.[k]).find(Array.isArray) || []);
const lower = (s) => String(s || "").trim().toLowerCase();

/**
 * The contacts a name points at, best tier first: the exact name; a first name or a name that starts with it; a whole
 * word of the name; a word that sounds the same (a name heard, not typed); then the name inside another word, an email
 * or a number. s07 on default (2026-12-11): "Mira" went straight to the inside-a-word tier and picked Amirah, who has no
 * email, over Meera Vantoor, the accountant the person meant.
 */
export function peopleNamedTiers(query, contacts) {
  const q = lower(query);
  const all = list(contacts, "contacts", "items");
  if (!q) return [];
  const words = (c) => lower(c.displayName).split(/\s+/u).filter(Boolean);
  const qWords = q.split(/\s+/u).filter(Boolean);
  const heard = qWords.map(soundKey).filter((k) => k.length >= 3);
  const tiers = [
    (c) => lower(c.displayName) === q,
    (c) => words(c)[0] === q || lower(c.displayName).startsWith(`${q} `),
    (c) => qWords.every((w) => words(c).includes(w)),
    (c) => heard.length === qWords.length && heard.every((k) => words(c).some((w) => soundKey(w) === k)),
    (c) => lower(c.displayName).includes(q) || (c.emails || []).some((e) => lower(e.value) === q) || (c.phones || []).some((p) => String(p.value || "").replace(/\D/gu, "") === q.replace(/\D/gu, "") && q.replace(/\D/gu, "").length >= 7),
  ];
  const seen = new Set();
  const out = [];
  for (const test of tiers) {
    const tier = all.filter((c) => !seen.has(c) && test(c));
    for (const c of tier) seen.add(c);
    if (tier.length) out.push(tier);
  }
  return out;
}

/**
 * Whether what was said names this contact: whole words of the name, the address or the number. A name that only sounds
 * the same, or stands inside another word, is a guess, and a message to a guess goes to the wrong person.
 */
export function isNamed(query, contact) {
  const said = lower(query).split(/\s+/u).filter(Boolean), digits = String(query).replace(/\D/gu, "");
  const words = lower(contact?.displayName).split(/\s+/u);
  return (said.length > 0 && said.every((w) => words.includes(w))) || (contact?.emails || []).some((e) => lower(e.value) === lower(query))
    || (digits.length >= 7 && (contact?.phones || []).some((p) => String(p.value || "").replace(/\D/gu, "") === digits));
}

/** The contacts a name points at: its best tier (peopleNamedTiers). */
export function peopleNamed(query, contacts) {
  return peopleNamedTiers(query, contacts)[0] || [];
}

/** Chat sources that reach other people now (not the machine's own local chat). */
export function reachingSources(sources) {
  return list(sources, "sources").filter((s) => s && s.enabled !== false && !s.paused && s.connectionState === "connected" && s.connection !== "logged_out"
    && s.capabilities?.sendText !== false && s.providerType !== "local" && s.accountId !== "local");
}

const isPhoneSource = (s) => /whatsapp|signal|telegram|sms/iu.test(`${s.providerType || ""} ${s.id || ""}`);

/**
 * How to reach one contact with a text, or why it cannot be done:
 * an open chat with them on a connected messenger, else email (a Mail account and an address),
 * else a new chat on a connected phone messenger (their number), else nothing.
 * via "chat" or "email" keeps to that channel.
 */
export function pickChannel({ contact, routes = [], conversations = [], sources = [], mailAccounts = [], via = "auto" }) {
  const name = contact?.displayName || "them";
  const reach = reachingSources(sources);
  const bySource = new Map(reach.map((s) => [s.id, s]));
  const open = list(conversations, "conversations", "items")
    .filter((c) => c && c.contactId === contact?.id && !c.isArchived && !c.isBlocked && bySource.has(c.sourceId) && (c.kind || "direct") === "direct")
    .sort((a, b) => String(b.lastMessageAt || b.updatedAt || "").localeCompare(String(a.lastMessageAt || a.updatedAt || "")));
  const email = list(routes, "routes").find((r) => r?.channel === "email" && r.address);
  const phone = list(routes, "routes").find((r) => (r?.channel === "phone" || r?.channel === "whatsapp") && r.address);
  const account = list(mailAccounts, "accounts").find((a) => a?.accountId) || null;
  const phoneSource = reach.find(isPhoneSource) || null;
  if (via !== "email" && open[0]) return { channel: "chat", conversationId: open[0].id, source: bySource.get(open[0].sourceId)?.displayName || open[0].sourceId, existing: true };
  if (via !== "chat" && email && account) return { channel: "email", accountId: account.accountId, address: email.address, from: account.email || null };
  if (via !== "email" && phone && phoneSource) return { channel: "chat", sourceId: phoneSource.id, phone: phone.address, source: phoneSource.displayName || phoneSource.id, existing: false };
  const have = [email ? "an email address" : null, phone ? "a phone number" : null].filter(Boolean);
  const missing = via === "email" ? (email ? "no Mail account is connected" : `${name} has no email address`)
    : via === "chat" ? (phone || open.length ? "no messenger that reaches them is connected" : `${name} has no chat or phone number`)
    : !have.length ? `${name} has no email address or phone number in Contacts`
    : [email && !account ? "no Mail account is connected" : null, phone && !phoneSource ? "WhatsApp is not connected" : null].filter(Boolean).join(" and ") || "nothing connected reaches them";
  return { channel: null, error: `Can't reach ${name}: ${missing}.`, has: have };
}

/** The operation that sends the text over the chosen channel. */
export function sendOperation(plan, { contact, text, subject, attachments = [] }) {
  const name = contact?.displayName || "";
  if (plan.channel === "chat" && plan.existing) return { rpc: "ChatRpc.sendMessage", params: { conversationId: plan.conversationId, text } };
  if (plan.channel === "chat") return { rpc: "ChatRpc.messageContact", params: { contactId: contact.id, phone: plan.phone, sourceId: plan.sourceId, title: name, text } };
  if (plan.channel === "email") {
    const line = String(text).split(/[.!?\n]/u)[0].trim();
    return { rpc: "MailRpc.sendMail", params: { accountId: plan.accountId, to: [{ address: plan.address, ...(name ? { name } : {}) }],
      subject: subject || (line.length > 60 ? `${line.slice(0, 59)}…` : line) || "A quick note", bodyText: text,
      ...(attachments.length ? { attachments: attachments.map((p) => ({ path: p })) } : {}) } };
  }
  return null;
}

// ── media play ────────────────────────────────────────────────────────────────────────────────────
const FILLER = new Set(["play", "some", "music", "song", "songs", "track", "tracks", "playlist", "the", "my", "a", "an", "me", "for", "please", "put", "on", "radio", "station", "something", "anything", "listen", "to"]);
// Moods people ask for, as the tags radio directories use.
const MOODS = Object.freeze({
  focus: ["focus", "study", "ambient", "lofi", "chillout"],
  study: ["study", "focus", "lofi", "ambient"],
  calm: ["ambient", "chillout", "relax"],
  relax: ["relax", "chillout", "ambient"],
  relaxing: ["relax", "chillout", "ambient"],
  sleep: ["sleep", "ambient"],
  work: ["focus", "ambient", "lofi"],
  lofi: ["lofi", "chillout"],
});

/** The words of a play request that name what to play ("some focus music" -> ["focus"]). */
export function playWords(query) {
  return lower(query).replace(/[^\p{L}\p{N}\s'-]/gu, " ").split(/\s+/u).filter((w) => w && !FILLER.has(w));
}

/** Radio tags to search for these words: the mood's tags, else the words themselves. */
export function radioTags(words) {
  const tags = [];
  for (const w of words) for (const t of MOODS[w] || [w]) if (!tags.includes(t)) tags.push(t);
  return tags.slice(0, 5);
}

/** The person's playlist these words name (every word in its name), if any. */
export function playlistNamed(words, playlists) {
  const all = list(playlists, "playlists", "items").filter((p) => p?.id && (p.itemCount ?? 1) > 0);
  if (!words.length) return null;
  const tags = radioTags(words);
  return all.find((p) => words.every((w) => lower(p.name).includes(w)))
    || all.find((p) => tags.some((t) => lower(p.name).split(/\W+/u).includes(t))) || null;
}

/** A radio station's stream address. */
export const stationStream = (s) => s?.url_resolved || s?.url || s?.streamUrl || null;
/** A library song's source. */
export const songSource = (s) => s?.resource_path || s?.sourceUri || s?.source_uri || s?.uri || s?.path || null;
