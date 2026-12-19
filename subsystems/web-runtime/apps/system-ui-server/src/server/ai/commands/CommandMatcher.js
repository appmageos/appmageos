// Deterministic matching of words to commands, for `os search` and the commands
// suggested with each message. No embeddings: the same words always give the same commands,
// and a table of messages -> expected commands keeps it honest (tests/agent-command-matcher).
// What a command answers to lives with the command: its path, description and `intents`.

const STOPWORDS = new Set(("a an and are as at be by can could do does for from get go how i in is it its me my of on or "
  + "please show the this that to up use what when where which will with would you your can't i'd i'm let lets want need "
  + "some any just now there here then them they we our us all").split(" "));

/** Lowercase words without stopwords, lightly stemmed so "recording" meets "record". */
export function terms(text) {
  // "what's" / "today's": the possessive or contraction is not a word (2026-12-04: a stray "s"
  // matched the intent "that's all" and offered voice end for "what's playing right now").
  return String(text || "").toLowerCase().replace(/['’]s\b/gu, "").replace(/[^a-z0-9\s-]/gu, " ").split(/[\s-]+/u)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w)).map(stem);
}

export function stem(word) {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

// Compare whole utterances before stemming removes action words such as "use".
const normalizeIntent = text => String(text || "").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

const WEIGHTS = { path: 3, intent: 2, description: 1, namespace: 0.5 };

/** The searchable fields of one command, computed once. */
export function commandIndex(command, namespace) {
  return {
    exact: new Set((command.intents || []).map(normalizeIntent)),
    path: new Set(terms(command.path)),
    intents: (command.intents || []).map((phrase) => new Set(terms(phrase))),
    intent: new Set((command.intents || []).flatMap(terms)),
    description: new Set(terms(command.description)),
    namespace: new Set(terms(namespace?.description || "")),
  };
}

/** Score: each distinct query word counts once, at its best field; a whole intent phrase
 * found in the query adds 3. */
export function score(queryTerms, index) {
  const unique = [...new Set(queryTerms)];
  let total = 0;
  for (const word of unique) {
    total += index.path.has(word) ? WEIGHTS.path : index.intent.has(word) ? WEIGHTS.intent
      : index.description.has(word) ? WEIGHTS.description : index.namespace.has(word) ? WEIGHTS.namespace : 0;
  }
  const words = new Set(unique);
  for (const phrase of index.intents) if (phrase.size && [...phrase].every((w) => words.has(w))) total += 3;
  return total;
}

/** Ranked matches, ties broken by path so the order never varies. */
export function rank(query, entries, { limit = 5, min = 2 } = {}) {
  const q = terms(query);
  if (!q.length) return [];
  const phrase = normalizeIntent(query);
  return entries.map(({ command, index }) => ({ command, score: score(q, index) + (index.exact.has(phrase) ? 3 : 0) }))
    .filter((m) => m.score >= min)
    .sort((a, b) => b.score - a.score || a.command.path.localeCompare(b.command.path))
    .slice(0, limit);
}
