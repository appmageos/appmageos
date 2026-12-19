// The speech output filter for Assistant calls (Assistant phone calls design §8.2): enforced in
// code before text-to-speech, not only in the prompt. It removes keyring secret values, one-time
// codes, card numbers, bank and government ID numbers, passwords, and any personal detail the
// brief does not let the Assistant share. Each removal is reported so the person can be shown it.
const SAID_INSTEAD = "that detail";

const digitsOf = (value) => String(value || "").replace(/\D+/gu, "");

export function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

function ibanValid(raw) {
  const iban = raw.replace(/\s+/gu, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/u.test(iban)) return false;
  const moved = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/gu, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const ch of moved) rest = (rest * 10 + Number(ch)) % 97;
  return rest === 1;
}

// Pattern detectors: [kind, regex, check?]. Global regexes; each match is removed.
const DETECTORS = [
  ["a card number", /\b\d(?:[ -]?\d){12,18}\b/gu, (m) => luhn(digitsOf(m))],
  ["a bank account number", /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/gu, ibanValid],
  ["an ID number", /\b\d{3}-\d{2}-\d{4}\b/gu],                       // US SSN shape
  ["an ID number", /\b\d{4}[ -]?\d{4}[ -]?\d{4}\b/gu],               // 12-digit national ID shape
  ["an ID number", /\b[A-Z]{5}\d{4}[A-Z]\b/gu],                      // tax ID (PAN) shape
  ["a password", /\b(?:password|passphrase|passcode)\s*(?:is|:|was)\s*(?!that detail)(\S+)/giu, null, 1],
  // A code word, then 4-10 digits: "the code is 4 8 2 9". Not a booking, reference or postal code.
  ["a one-time code", /(?<!(?:reference|booking|confirmation|order|case|ticket|postal|zip|area|pin|post)[ -])\b(?:code|otp|one[- ]time|verification|passcode|pin(?! ?code))\b[^.?!\d]{0,40}?(\d(?:[ -]?\d){3,9})\b/giu, null, 1],
];

/** What a value looks like that is never shared (for brief validation): card, ID or bank numbers. */
export function forbiddenKinds(value) {
  const kinds = new Set();
  for (const [kind, regex, check] of DETECTORS.slice(0, 5)) {
    for (const m of String(value || "").matchAll(new RegExp(regex.source, regex.flags))) if (!check || check(m[0])) kinds.add(kind);
  }
  return [...kinds];
}

export class SpeechGuard {
  /**
   * secrets: keyring values (exact match, never spoken); personal: [{label, value}] the person's
   * known details; shared: labels the brief lets the Assistant say.
   */
  /** For a brief: its shared labels and values are allowed through. */
  static forBrief(brief, { secrets = [], personal = [] } = {}) {
    return new SpeechGuard({ secrets, personal, shared: (brief?.share || []).map((s) => s.label), sharedValues: (brief?.share || []).map((s) => s.value) });
  }

  constructor({ secrets = [], personal = [], shared = [], sharedValues = [] } = {}) {
    this.secrets = secrets.map(String).filter((s) => s.length >= 4);
    // What the brief lets it say is never cut, even when it looks like a number above.
    this.sharedValues = sharedValues.map(String).filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
    const allowed = new Set(shared.map((s) => String(s).toLowerCase()));
    this.withheld = personal.filter((p) => p?.value && String(p.value).length >= 4 && !allowed.has(String(p.label).toLowerCase()));
  }

  /** Returns {text, blocked: [kind...]}: the text with every forbidden detail replaced. */
  filter(input) {
    let text = String(input ?? "");
    const kept = [];
    for (const value of this.sharedValues) text = text.split(value).join(`\u0000${kept.push(value) - 1}\u0000`);
    const blocked = [];
    const cut = (kind, find) => { const next = find(text); if (next !== text) { blocked.push(kind); text = next; } };
    for (const secret of this.secrets) cut("a secret", (t) => t.split(secret).join(SAID_INSTEAD));
    for (const [kind, regex, check, group] of DETECTORS) {
      cut(kind, (t) => t.replace(new RegExp(regex.source, regex.flags), (...m) => {
        const whole = m[0];
        const part = group ? m[group] : whole;
        if (check && !check(part)) return whole;
        return group ? whole.replace(part, SAID_INSTEAD) : SAID_INSTEAD;
      }));
    }
    for (const item of this.withheld) {
      const value = String(item.value);
      const kind = `your ${item.label}`;
      cut(kind, (t) => t.split(new RegExp(value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "giu")).join(SAID_INSTEAD));
      const digits = digitsOf(value);
      if (digits.length >= 6) cut(kind, (t) => t.replace(/\+?\d[\d ()./-]{4,}\d/gu, (m) => (digitsOf(m).includes(digits) ? SAID_INSTEAD : m)));
    }
    text = text.replace(/\u0000(\d+)\u0000/gu, (_, i) => kept[Number(i)]);
    return { text, blocked: [...new Set(blocked)] };
  }

  /**
   * A filter for streamed text: push() returns what may be spoken now (whole sentences, so a
   * number split across deltas is still seen whole); end() returns the rest. onBlock(kinds) is
   * called for every removal.
   */
  stream(onBlock = () => {}) {
    let pending = "";
    const release = (text) => {
      if (!text) return "";
      const { text: safe, blocked } = this.filter(text);
      if (blocked.length) onBlock(blocked);
      return safe;
    };
    return {
      push: (delta) => {
        pending += String(delta ?? "");
        const at = Math.max(...[".", "!", "?", "\n"].map((p) => pending.lastIndexOf(p === "\n" ? "\n" : `${p} `)));
        if (at < 0) return "";
        const ready = pending.slice(0, at + 1);
        pending = pending.slice(at + 1);
        return release(ready);
      },
      end: () => { const rest = pending; pending = ""; return release(rest); },
    };
  }
}
