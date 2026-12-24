// OCR for the QA gate (tesseract, available on the workstation and the dev image): lines of text with their boxes
// from a PNG, and the privacy rules applied to a line. The rules are the showcase privacy gate's
// (scripts/showcase/privacy-check.py) plus one: a letter-prefixed identifier (an invoice number such as
// CRC-202611-0345, a ticket UI-2026-0041) is an ID, not a phone number.

import { childEnvironment } from "@appmage/app-sdk/server";

/** Lines from tesseract TSV output: [{text, box: [x0, y0, x1, y1], conf}]. */
export function parseTsv(tsv) {
  const rows = String(tsv).split("\n");
  const head = rows.shift()?.split("\t") ?? [];
  const col = name => head.indexOf(name);
  const lines = new Map();
  for (const row of rows) {
    const c = row.split("\t");
    if (c[col("level")] !== "5" || !(c[col("text")] ?? "").trim()) continue;
    const key = `${c[col("block_num")]}:${c[col("par_num")]}:${c[col("line_num")]}`;
    const [x, y, w, h] = ["left", "top", "width", "height"].map(k => Number(c[col(k)]));
    const cur = lines.get(key) ?? { words: [], box: [x, y, x + w, y + h], conf: [] };
    cur.words.push(c[col("text")]);
    cur.conf.push(Number(c[col("conf")]));
    cur.box = [Math.min(cur.box[0], x), Math.min(cur.box[1], y), Math.max(cur.box[2], x + w), Math.max(cur.box[3], y + h)];
    lines.set(key, cur);
  }
  return [...lines.values()].map(l => ({ text: l.words.join(" "), box: l.box, conf: l.conf.reduce((a, b) => a + b, 0) / l.conf.length }));
}

/** OCR one image. `run(cmd, args, {env})`. psm 11: sparse text, as the privacy gate uses. */
export async function ocrLines(png, { run, psm = 11, signal } = {}) {
  const r = await run("tesseract", [png, "-", "--psm", String(psm), "tsv"], { env: childEnvironment({ OMP_THREAD_LIMIT: "1" }), signal });
  return r.code === 0 ? parseTsv(r.stdout) : null;
}

// Example addresses may show on screen. A demo mailbox a project records with is named in
// STUDIO_DEMO_EMAILS (comma-separated); OCR misreads of it are allowed too.
const ALLOWED_EMAIL = /@exam[a-z]{2,4}\.(?:com|org|net)$/i;
export const demoEmails = (env = process.env) =>
  String(env.STUDIO_DEMO_EMAILS ?? "").split(",").map(e => e.trim().toLowerCase()).filter(e => e.includes("@"));
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SIP = /\bsip\s*[:;]/i;
const IP = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const PHONE = /\+?\d[\d \-]{5,}\d/g;
const DATE = new RegExp([
  "(?<!\\d)(?:19|20)\\d{2}-\\d{2,4}(?:-\\d{2})?(?!\\d)", "(?<=[A-Za-z])1(?:19|20)\\d{2}-\\d{2,4}(?!\\d)",
  "(?<!\\d)\\d{1,2}:\\d{2}(?::\\d{2})?(?!\\d)", "(?<!\\d)\\d{2}-\\d{2}-\\d{2}(?!\\d)", "(?<!\\d)\\d{1,2}[/7|l]\\d{1,2}[/7|l](?:19|20)\\d{2}(?!\\d)",
].join("|"), "g");
// An identifier: letters, then a dash or slash or #, then digit groups (CRC-202611-0345, INV#2026-0012, UI-2026-0041).
const ID_TOKEN = /(?<![A-Za-z0-9])[A-Za-z]{2,6}\s?[-/#]\s?\d[\d-]*\d(?![\d])/g;

/** Similarity of two strings (0..1), Ratcliff-Obershelp like Python's difflib, for the OCR-misread demo account. */
export function similarity(a, b) {
  const match = (s, t) => {
    if (!s.length || !t.length) return 0;
    let best = 0, bi = 0, bj = 0;
    for (let i = 0; i < s.length; i++) for (let j = 0; j < t.length; j++) {
      let k = 0;
      while (i + k < s.length && j + k < t.length && s[i + k] === t[j + k]) k++;
      if (k > best) { best = k; bi = i; bj = j; }
    }
    return best ? best + match(s.slice(0, bi), t.slice(0, bj)) + match(s.slice(bi + best), t.slice(bj + best)) : 0;
  };
  return (2 * match(a, b)) / (a.length + b.length || 1);
}

const demoAccount = (email, demos = demoEmails()) => {
  const [local, domain = ""] = email.toLowerCase().split("@");
  return demos.some(demo => {
    const [dLocal, dDomain] = demo.split("@");
    return domain.startsWith(dDomain.split(".")[0]) && similarity(local, dLocal) >= 0.7;
  });
};

const inHash = (text, start, end) => {
  const s = text.lastIndexOf(" ", start) + 1;
  const e = text.indexOf(" ", end);
  const word = text.slice(s, e >= 0 ? e : text.length).replace(/¢/g, "c").toLowerCase();
  return (word.match(/[0-9a-f]{12,}/g) ?? []).some(run => /[a-f]/.test(run));
};

/** Private things in one OCR line: [{kind: phone|sip|email|ip|name, what}]. `names` are lower-case. */
export function privateIn(text, names = []) {
  const hits = [];
  if (SIP.test(text)) hits.push({ kind: "sip", what: text });
  for (const m of text.matchAll(EMAIL)) {
    if (Math.max(...m[0].split("@")[1].split(".").map(x => x.length)) < 3) continue;
    if (!ALLOWED_EMAIL.test(m[0]) && !demoAccount(m[0])) hits.push({ kind: "email", what: m[0] });
  }
  for (const m of text.matchAll(IP)) if (m[0].split(".").every(p => Number(p) <= 255)) hits.push({ kind: "ip", what: m[0] });
  const clean = text.replace(ID_TOKEN, " ").replace(DATE, " ");
  for (const m of clean.matchAll(PHONE)) {
    const digits = m[0].replace(/\D/g, "");
    // numbers in table columns ("101200 2 8": a memory figure beside two counts) are not one number: at most one
    // single-digit group, as in a phone number's own grouping
    const singles = m[0].trim().split(/[\s-]+/).filter(g => g.length === 1).length;
    if (digits.length >= 7 && new Set(digits).size >= 4 && singles < 2 && !inHash(clean, m.index, m.index + m[0].length)) hits.push({ kind: "phone", what: m[0].trim() });
  }
  const low = text.toLowerCase();
  for (const n of names) if (n && new RegExp(`(?<![a-z])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z])`).test(low)) hits.push({ kind: "name", what: n });
  return hits;
}

/** The private names to look for: each given name and its parts of 3+ letters, lower-case. */
export const nameParts = names => [...new Set(names.flatMap(n => [String(n).trim(), ...String(n).split(/\s+/)]).map(p => p.trim().toLowerCase()).filter(p => p.length >= 3))].sort();
