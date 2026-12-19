// How a name sounds, for names heard rather than typed ("Mira" for Meera, s07 on default 2026-12-11). Used by
// contact search (UnifiedContactsService) and by the Assistant's "contacts message" resolver (packs/reach.js).

/** A spelling-free key for a name heard by speech recognition: Meera, Mira and Myra share one. */
export function soundKey(word) {
  return String(word || "").toLowerCase().normalize("NFKD").replace(/[^a-z]/gu, "")
    .replace(/ph/gu, "f").replace(/(ee|ea|ie|ei|y)/gu, "i").replace(/(oo|ou)/gu, "u").replace(/(.)\1+/gu, "$1").replace(/h$/u, "");
}

/** Whether the query (one or more words) sounds like the start of a name's words: "mira" ~ "Meera Iyer". */
export function soundsLikeName(name, query) {
  const want = String(query || "").split(/\s+/u).filter(Boolean).map(soundKey).filter((k) => k.length >= 3);
  if (!want.length) return false;
  const have = String(name || "").split(/\s+/u).map(soundKey);
  return want.every((k) => have.includes(k));
}
