// The call brief: the structured contract for one Assistant call (Assistant phone calls design
// §3.1). The person approves it, the call agent's prompt is built from it, and what the agent may
// say about the person comes only from its `share` list. Missing essentials are asked in the
// conversation before approval; they are never improvised during the call.
import crypto from "node:crypto";
import { forbiddenKinds } from "./SpeechGuard.js";

/** What a brief may let the Assistant say about the person; nothing else (design §3.1, §13). */
export const SHARE_FIELDS = Object.freeze(["name", "callbackNumber", "dateOfBirth", "address", "email", "fact"]);

/** Labels that are never shareable, whatever the value looks like: payment data, ID numbers, codes. */
const FORBIDDEN_LABEL = /\b(card|cvv|cvc|expiry|otp|one[- ]time|passcode|password|pin|verification code|security code|ssn|social security|aadhaar|aadhar|pan|passport|licen[cs]e number|account number|iban|sort code|routing|bank|tax id)\b/iu;

export const BRIEF_DEFAULTS = Object.freeze({
  ifVoicemail: "leave-message", maxWaitMin: 20, attempts: 1, spacingMin: 10, maxDurationSec: 600, language: "en", consult: "ask",
});

const VOICEMAIL = ["leave-message", "hang-up"];
const CONSULT = ["ask", "decide-within-limits", "never"];
const CONSULT_RANK = { never: 0, ask: 1, "decide-within-limits": 2 };

const text = (value, max) => String(value ?? "").replace(/\s+/gu, " ").trim().slice(0, max);
const list = (value, max = 8, len = 200) => (Array.isArray(value) ? value : value ? [value] : []).map((v) => text(v, len)).filter(Boolean).slice(0, max);
const clamp = (value, fallback, min, max) => { const n = Number(value); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback; };

const NOT_A_NAME = new Set(["call", "ring", "phone", "dial", "the", "them", "they", "her", "him", "his", "and", "can", "for", "you", "your", "our", "who", "back", "ask", "about", "please", "now", "then", "again", "with", "from", "this", "that"]);
const nameWords = (value) => String(value || "").toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);

/**
 * Whether the person named the call's contact only by the start of a name: a word they said is
 * the beginning of the contact's name but no word of the name was said whole, and no number was.
 * A message cut short ("call Ri...") once matched a real contact by its name prefix in the turn's
 * [Named here] line and the brief went ahead with it (simulator run, 2026-12-12). Such a brief
 * is refused until the person confirms the contact (`target.confirmed`). `said`: their words.
 */
export function prefixOnlyContact(target = {}, said = "") {
  if (!target?.contactId || target.confirmed === true || !said) return false;
  const name = nameWords(target.label).filter((w) => !/^\d+$/u.test(w));
  const heard = nameWords(said);
  if (!name.length || heard.some((w) => name.includes(w))) return false;
  const digits = String(target.number || "").replace(/\D/gu, "");
  if (digits.length >= 3 && String(said).replace(/\D/gu, "").includes(digits)) return false;
  return heard.some((w) => w.length >= 2 && !NOT_A_NAME.has(w) && name.some((n) => n !== w && n.startsWith(w)));
}

/** One shareable item: {field, label, value}; `fact` items carry their own label. */
function shareItem(raw, errors, index) {
  const field = String(raw?.field || "").trim();
  if (!SHARE_FIELDS.includes(field)) { errors.push(`share[${index}]: "${field}" is not shareable (one of ${SHARE_FIELDS.join(", ")})`); return null; }
  const label = field === "fact" ? text(raw?.label, 60) : field;
  const value = text(raw?.value, 200);
  if (field === "fact" && !label) { errors.push(`share[${index}]: a fact needs a label`); return null; }
  if (!value) { errors.push(`share[${index}]: ${label} has no value`); return null; }
  if (FORBIDDEN_LABEL.test(label)) { errors.push(`share[${index}]: ${label} is never shared on a call (payment data, ID numbers and codes are not)`); return null; }
  if (field === "callbackNumber" && !/^\+?[\d ()./-]{6,24}$/u.test(value)) { errors.push(`share[${index}]: callbackNumber is not a phone number`); return null; }
  const kinds = field === "callbackNumber" ? [] : forbiddenKinds(value);
  if (kinds.length) { errors.push(`share[${index}]: the value of ${label} looks like ${kinds.join(", ")}, which is never shared on a call`); return null; }
  return { field, label, value };
}

/**
 * Cleans and checks a brief written by the Assistant. Returns {ok, brief, errors}; `brief` is
 * only usable when ok. `defaults` come from the line (Settings > Phone > Assistant calls).
 */
export function normalizeBrief(input = {}, { defaults = {}, direction = "outgoing" } = {}) {
  const d = { ...BRIEF_DEFAULTS, ...defaults };
  const errors = [];
  const rawTarget = typeof input.target === "string" ? { number: input.target } : (input.target || {});
  const target = { number: text(rawTarget.number, 80), contactId: text(rawTarget.contactId, 120) || null, label: text(rawTarget.label || rawTarget.number, 120), confirmed: rawTarget.confirmed === true };
  if (direction === "outgoing" && !target.number) errors.push("target.number is required (resolve the contact first; never guess a number)");
  else if (direction === "outgoing" && !/^(\+?[\d ()./-]{3,24}|sips?:\S+)$/u.test(target.number)) errors.push(`target "${target.number}" is not a phone number or SIP address (look the contact up first: contacts named)`);
  const objective = text(input.objective || input.intent, 500);
  if (!objective) errors.push("objective is required");
  const seen = new Set();
  const share = [];
  (Array.isArray(input.share) ? input.share : []).slice(0, 10).forEach((raw, i) => {
    const item = shareItem(raw, errors, i);
    if (item && !seen.has(item.label.toLowerCase())) { seen.add(item.label.toLowerCase()); share.push(item); }
  });
  const ifVoicemail = VOICEMAIL.includes(input.ifVoicemail) ? input.ifVoicemail : d.ifVoicemail;
  const consult = CONSULT.includes(input.consult) ? input.consult : d.consult;
  const brief = {
    id: text(input.id, 64) || crypto.randomUUID(),
    direction,
    target,
    accountId: text(input.accountId, 120) || null,
    objective,
    successCriteria: list(input.successCriteria),
    mayAgree: list(input.mayAgree),
    share,
    mustNot: list(input.mustNot),
    ifVoicemail,
    voicemailMessage: ifVoicemail === "leave-message" ? text(input.voicemailMessage || input.message, 300) || null : null,
    ifIvr: { hints: text(input.ifIvr?.hints ?? input.ivrHints, 200) || null },
    ifHold: { maxWaitMin: clamp(input.ifHold?.maxWaitMin ?? input.maxWaitMin, d.maxWaitMin, 1, 60) },
    retry: { attempts: clamp(input.retry?.attempts, d.attempts, 0, 3), spacingMin: clamp(input.retry?.spacingMin, d.spacingMin, 1, 120) },
    maxDurationSec: clamp(input.maxDurationSec, d.maxDurationSec, 30, 1800),
    language: text(input.language, 16) || d.language,
    consult,
  };
  return { ok: errors.length === 0, brief, errors };
}

/** The fields the brief lets the Assistant say. */
export const mayShare = (brief) => (brief?.share || []).map((item) => item.label);

/**
 * What changed between two versions of a brief, in the person's words. A widening change needs
 * the person's approval again (design §4.1 step 3); a narrowing one does not.
 */
export function briefWidening(before, after) {
  const reasons = [];
  if (!before) return ["a new call"];
  if (before.target?.number !== after.target?.number) reasons.push(`calls ${after.target?.label || after.target?.number} instead`);
  if ((before.accountId || null) !== (after.accountId || null)) reasons.push("uses another line");
  if (before.objective !== after.objective) reasons.push("has a new objective");
  const shared = new Map((before.share || []).map((s) => [s.label.toLowerCase(), s.value]));
  for (const item of after.share || []) {
    if (!shared.has(item.label.toLowerCase())) reasons.push(`may also share ${item.label}`);
    else if (shared.get(item.label.toLowerCase()) !== item.value) reasons.push(`shares a different ${item.label}`);
  }
  const agreed = new Set((before.mayAgree || []).map((s) => s.toLowerCase()));
  for (const item of after.mayAgree || []) if (!agreed.has(item.toLowerCase())) reasons.push(`may also agree to "${item}"`);
  const forbidden = new Set((after.mustNot || []).map((s) => s.toLowerCase()));
  for (const item of before.mustNot || []) if (!forbidden.has(item.toLowerCase())) reasons.push(`no longer must not "${item}"`);
  if (after.maxDurationSec > before.maxDurationSec) reasons.push(`may last up to ${Math.round(after.maxDurationSec / 60)} min`);
  if (after.retry.attempts > before.retry.attempts) reasons.push(`may retry ${after.retry.attempts} times`);
  if (after.ifHold.maxWaitMin > before.ifHold.maxWaitMin) reasons.push(`may hold up to ${after.ifHold.maxWaitMin} min`);
  if (after.ifVoicemail === "leave-message" && (before.ifVoicemail !== "leave-message" || before.voicemailMessage !== after.voicemailMessage)) reasons.push("leaves a different voicemail");
  if (CONSULT_RANK[after.consult] > CONSULT_RANK[before.consult]) reasons.push("decides more without asking you");
  return reasons;
}

/** A plan's widening: added calls and each call's own widening, by position. */
export function planWidening(before = [], after = []) {
  const reasons = [];
  after.forEach((brief, i) => {
    const prior = before.find((b) => b.id === brief.id) || null;
    for (const reason of briefWidening(prior, brief)) reasons.push(`Call ${i + 1} (${brief.target.label || brief.target.number}): ${reason}`);
  });
  return reasons;
}

/** The brief as the call agent reads it (PHONE_GUIDE). Values appear only for what it may share. */
export function renderBrief(brief) {
  const lines = [`Objective: ${brief.objective}`];
  if (brief.target?.label) lines.push(`You are calling: ${brief.target.label}`);
  if (brief.successCriteria?.length) lines.push(`Done when you have: ${brief.successCriteria.join("; ")}`);
  lines.push(brief.mayAgree?.length ? `You may agree to: ${brief.mayAgree.join("; ")}. Anything else: consult.` : "You may not agree to anything on the user's behalf beyond the objective; anything else: consult.");
  lines.push(brief.share?.length
    ? `You may say only these details about the user, and only when asked or needed: ${brief.share.map((s) => `${s.label}: ${s.value}`).join("; ")}. Say no other personal detail; you don't have it.`
    : "You may not say any personal detail about the user; you don't have any.");
  if (brief.mustNot?.length) lines.push(`Never: ${brief.mustNot.join("; ")}.`);
  if (brief.ifIvr?.hints) lines.push(`Phone menu hint: ${brief.ifIvr.hints}`);
  lines.push(brief.ifVoicemail === "leave-message"
    ? `Voicemail: leave one short message${brief.voicemailMessage ? `: "${brief.voicemailMessage}"` : " with the objective and that the user will call back"}, then hang up.`
    : "Voicemail: hang up without a message.");
  lines.push(`On hold: wait up to ${brief.ifHold.maxWaitMin} min. The call ends after ${Math.round(brief.maxDurationSec / 60)} min.`);
  lines.push({ ask: "Something outside this brief: consult the user.", never: "Something outside this brief: decline politely; the user will call back.", "decide-within-limits": "Something outside this brief: decide only within what you may agree to; otherwise decline politely." }[brief.consult]);
  return lines.join("\n");
}

/** One call on the approval card, in the person's words. */
export function describeBrief(brief, { line = null, index = null } = {}) {
  const head = `${index !== null ? `${index + 1}. ` : ""}${brief.target.label || brief.target.number}${brief.target.label && brief.target.number && brief.target.label !== brief.target.number ? ` (${brief.target.number})` : ""}${line ? ` from ${line}` : ""}`;
  const parts = [head, `  Objective: ${brief.objective}`];
  if (brief.mayAgree.length) parts.push(`  May agree to: ${brief.mayAgree.join("; ")}`);
  parts.push(`  May share: ${brief.share.length ? brief.share.map((s) => `${s.label} (${s.value})`).join("; ") : "nothing about you"}`);
  parts.push(`  Voicemail: ${brief.ifVoicemail === "leave-message" ? "leave a message" : "hang up"}; up to ${Math.round(brief.maxDurationSec / 60)} min${brief.retry.attempts ? `, ${brief.retry.attempts} retry if busy or no answer` : ""}`);
  return parts.join("\n");
}

/** Estimated Assistant minutes for a plan: each call's limit, times its attempts. */
export const planMinutes = (briefs) => Math.round(briefs.reduce((sum, b) => sum + (b.maxDurationSec / 60) * (1 + b.retry.attempts), 0));
