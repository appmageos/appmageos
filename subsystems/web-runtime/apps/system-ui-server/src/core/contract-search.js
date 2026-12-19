// contract-search -- ranks generated contracts (CLI, RPC, apps, UI) for a plain-language query.
//
// Shared by `os-cfg contracts search` and the Assistant's os_discover fallback. Words, not one
// substring: "record my voice" must find a capture that records "microphone" audio, and
// "record screen" must find "screen recording". Each query word matches a contract word that
// shares its stem (record / recording / recorder), a camelCase part of an id (startScreencast),
// or a close everyday synonym (voice -> microphone). Entries matching more query words rank
// first; the whole query as a phrase ranks above that.

const STOP = new Set(["a", "an", "the", "my", "me", "i", "to", "of", "for", "and", "or", "in", "on", "with", "please", "can", "you", "it", "this", "that", "some", "do", "how"]);
const SYNONYMS = {
  voice: ["mic", "microphone", "audio"], mic: ["microphone"], microphone: ["mic"], audio: ["sound", "mic", "microphone"], sound: ["audio"],
  webcam: ["camera"], camera: ["webcam"], video: ["screencast", "capture"], film: ["record", "capture"], capture: ["record"], record: ["capture", "screencast"],
  picture: ["screenshot", "image"], photo: ["screenshot", "image", "camera"], wallpaper: ["background"], background: ["wallpaper"],
};

/** A word's stem: lowercase, common English endings off (recording -> record, recorder -> record). */
export function stem(word) {
  let w = String(word).toLocaleLowerCase();
  for (const end of ["ings", "ing", "ers", "er", "ed", "es", "s"]) {
    if (w.length - end.length >= 3 && w.endsWith(end)) { w = w.slice(0, -end.length); break; }
  }
  return w;
}

/** Words of an id or description: camelCase and punctuation split, stemmed. */
export function words(text) {
  return String(text || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLocaleLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(stem);
}

function queryTerms(query) {
  const raw = String(query || "").toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w));
  return raw.map((w) => {
    const s = stem(w);
    return new Set([s, ...(SYNONYMS[w] || SYNONYMS[s] || []).map(stem)]);
  });
}

/**
 * The best `limit` entries for `query`. `entries`: [{ kind, id, description, ... }].
 * An entry must match at least half the query's words (one of two is enough).
 */
export function rankContracts(entries, query, limit = 20) {
  const phrase = String(query || "").trim().toLocaleLowerCase();
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const need = Math.max(1, Math.ceil(terms.length / 2));
  const scored = [];
  for (const entry of entries) {
    const text = `${entry.id} ${entry.description || ""}`;
    const have = new Set(words(text));
    const idWords = new Set(words(entry.id));
    let score = 0, matched = 0;
    for (const alternatives of terms) {
      let hit = 0;
      for (const t of alternatives) {
        if (have.has(t)) hit = Math.max(hit, idWords.has(t) ? 3 : 2);
        else if (t.length >= 4 && [...have].some((h) => h.length >= 4 && (h.startsWith(t) || t.startsWith(h)))) hit = Math.max(hit, 1);
      }
      if (hit) { matched += 1; score += hit; }
    }
    if (matched < need) continue;
    if (phrase.length >= 3 && text.toLocaleLowerCase().includes(phrase)) score += 10;
    scored.push({ entry, score: score + matched * 5 });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.entry);
}
