// What a malware scan did: what was checked, what was not and why, and the one set of words for it. Every
// scan answers through scanResult(), so "No threats detected!" stands only when something was really checked
// and nothing was left out, in Settings, the task's notice, the Assistant's answer and os-cfg alike.

/** The scanner's limits: a file beyond them is named by it (and so by us) instead of passing as clean. */
export const SCAN_LIMITS = ["--alert-exceeds-max=yes", "--max-filesize=256M", "--max-scansize=1G"];

/** Reasons that hold for the whole scan, with their sentence; the others count files. */
const WHOLE = {
  "no-signatures": "No virus signatures are installed yet. Update the signatures, then scan again.",
  "scanner-unavailable": "The malware scanner is not running. Try again in a moment.",
  "scanner-error": "The malware scanner stopped with a problem.",
  cancelled: "The scan was cancelled before it was finished.",
};
const FILES = {
  "no-permission": "Not checked, because this account may not read them: {count}",
  "too-large": "Not checked, because they are too large or too deeply packed: {count}",
  "timed-out": "Not checked, because it took too long: {count}",
  "scanner-error": "Not checked, because the scanner had a problem with them: {count}",
};

/** One line of the scanner's output, or null: { checked }, { threat, path } or { reason }. */
export function scanLine(line) {
  const found = /^(.*): (\S.*) FOUND$/u.exec(line);
  if (found) {
    const [, path, threat] = found;
    if (/^Heuristics\.Limits\.Exceeded/u.test(threat)) return { reason: /Time/u.test(threat) ? "timed-out" : "too-large", path };
    return { threat, path };
  }
  if (/: (OK|Empty file)$/u.test(line)) return { checked: true };
  if (/: Virus\(es\) detected ERROR$/u.test(line)) return null; // the same file's second line
  if (/: Access denied\b|: Can't open directory|Permission denied/u.test(line)) return { reason: "no-permission" };
  if (/ ERROR$/u.test(line)) return { reason: "scanner-error" };
  return null;
}

/**
 * The scanner's answer. FOUND_FILES is how many files there are (null: not known): the scanner's daemon answers a
 * folder that is fine with one line, so it doesn't tell how many it checked. UNREADABLE: folders the count could not enter.
 */
export function readScan({ stdout = "", stderr = "", code = null, daemon = false, foundFiles = null, unreadable = 0 }) {
  const threats = [], counts = new Map(), whole = new Set();
  const leave = (reason, count = 1) => counts.set(reason, (counts.get(reason) || 0) + count);
  let checked = 0;
  for (const line of `${stdout}\n${stderr}`.split("\n")) {
    const seen = scanLine(line.trimEnd());
    if (seen?.checked) checked += 1;
    else if (seen?.threat) { checked += 1; threats.push({ path: seen.path, threat: seen.threat }); }
    else if (seen) leave(seen.reason);
  }
  if (unreadable && !counts.has("no-permission")) leave("no-permission", unreadable);
  const named = () => [...counts.values()].reduce((sum, count) => sum + count, 0);
  if (/No supported database files|Can't load|Malformed database/iu.test(stderr)) whole.add("no-signatures");
  if (/connect to clamd|Can't connect|Connection refused/iu.test(stderr)) whole.add("scanner-unavailable");
  // The scanner counts more errors than it named, or ends with an error it did not name.
  const errors = Number(/^Total errors:\s*(\d+)/mu.exec(stdout)?.[1] || 0);
  if (!whole.size && errors > named()) leave("scanner-error", errors - named());
  if (!whole.size && !named() && code !== 0 && code !== 1) whole.add("scanner-error");
  if (daemon) {
    if (whole.size) checked = null;
    else if (Number.isInteger(foundFiles)) checked = Math.max(0, foundFiles - named());
    else { checked = null; whole.add("scanner-error"); } // nobody knows whether anything was checked
  }
  return { threats, checkedFiles: checked, notChecked: [...[...whole].map((reason) => ({ reason, count: null })), ...[...counts].map(([reason, count]) => ({ reason, count }))] };
}

/**
 * The full answer of a scan: outcome "threats", "clean", "incomplete" (something was left out) or "nothing" (there was
 * no file). `words` are the sentences, the first one the headline, each a text to translate with its values;
 * `summary` is the same in English, for an answer in a conversation.
 */
export function scanResult({ threats = [], checkedFiles = null, notChecked = [], cancelled = false }) {
  const left = cancelled ? [...notChecked.filter(({ count }) => count !== null), { reason: "cancelled", count: null }] : notChecked;
  const outcome = threats.length ? "threats" : left.length ? "incomplete" : checkedFiles === 0 ? "nothing" : "clean";
  const words = [];
  const say = (text, values) => words.push(values ? { text, values } : { text });
  if (threats.length) say("{count} threat(s) detected!", { count: threats.length });
  if (left.length) say("Not everything could be checked");
  if (outcome === "nothing") say("There was no file to check");
  if (outcome === "clean") say("No threats detected!");
  for (const { reason, count } of left) {
    if (count === null) say(WHOLE[reason]); else say(FILES[reason], { count });
  }
  if (Number.isInteger(checkedFiles) && outcome !== "nothing") say("Files checked: {count}", { count: checkedFiles });
  const summary = words.map(({ text, values }) => text.replace("{count}", values?.count ?? "")).map((text) => (/[.!]$/u.test(text) ? text : `${text}.`)).join(" ");
  return { outcome, clean: outcome === "clean", threats, infectedFiles: threats.length, checkedFiles, scannedFiles: checkedFiles, notChecked: left, cancelled, words, summary };
}
