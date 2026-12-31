// The agent capability catalogue at runtime: what the Assistant can do on AppMageOS,
// generated from the code (scripts/generate-agent-catalogue.mjs -> catalogue.json). Three calls,
// all behind the one `os` tool:
//
//   find <words>        the best entries for a request: commands first, then app commands, then
//                       RPC methods, plus matching guide sections. Replaces the command hints.
//   caps <app|group>    everything for an app (Files, org.appmage.Media), an RPC class
//                       (DesktopWindowRpc), a command namespace (calendar) or an area word
//                       (windows): its commands, app commands, RPCs and guides, one line each,
//                       so bigger and cross-app tasks are planned from the whole picture at once.
//   caps <entry id>     one entry in full (inputs, example, how it is checked) or a guide's text.
//   do <entry id>       runs it (see CommandRegistry.resolve: an RPC or app command becomes the
//                       operation the tool loop approves and runs, then reads its result back).
//
// Docs: project/docs/architecture/design/subsystems/ai-abstraction/agent-capability-catalogue-and-full-coverage.md
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { catalogueOverlay } from "../../app-runtime/InstalledApps.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CANDIDATES = [
  process.env.APPMAGE_AGENT_CONTRACTS_ROOT,
  "/usr/share/appmage/agent-contracts",
  path.resolve(HERE, "../../../../../../../../project/agent-contracts/generated"),
].filter(Boolean);

const STOP = new Set(("a an the to of in on for and or my me i am im ive it is be please can you could would will this that with into from at by up so do make turn get"
  + " right now currently just again really there here hey ok okay thanks"
  + " many have").split(" ")); // "how many meetings do I have" is about meetings, not about what else can be counted
/** What caps may answer with (below CommandRegistry's MAX_INLINE_CHARS, guides included), and its lines from long to short. */
const CAPS_CHARS = 11_000;
const CAPS_LINES = [{}, { words: 80 }, { words: 80, inputs: false }, { words: 45, inputs: false }, { words: 0, inputs: false }];
const SOURCE_ORDER = { command: 0, setting: 1, "app-command": 1, "app-state": 1, rpc: 2, "ui-control": 3, guide: 4 };
/** How far the best action must lead the next one to be shown as the best fit. */
export const BEST_FIT_LEAD = 1.5;
/** What another app's own command keeps of its score when the request names an app. */
const OTHER_APP_FACTOR = 0.5;
/** What an action on the whole computer keeps when the request names another thing. */
const OTHER_THING_FACTOR = 0.25;

/** Words of what a person says or reads, lower-cased and lightly stemmed; capitals change nothing. */
export function words(text) {
  return String(text || "")
    .replace(/['\u2019]/gu, "") // "what's" is one word, not "what" and a stray "s"
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((w) => w && !STOP.has(w))
    .map(stem);
}

const SPLIT_AT = /([a-z])([A-Z])/gu;
/** Words of a name or a description in the catalogue: "clearAppState" is its parts and also one word, as a person writes "WhatsApp". */
const indexWords = (text) => [...new Set([...partWords(text), ...words(text)])];
const partWords = (text) => words(String(text || "").replace(SPLIT_AT, "$1 $2"));

/** words() without stemming, one for one with it. */
function rawWords(text) {
  return String(text || "").replace(/['\u2019]/gu, "").toLowerCase()
    .split(/[^a-z0-9]+/u).filter((w) => w && !STOP.has(w));
}

// British spellings people say or type, as the catalogue writes them ("minimise the window").
const SPELLING = Object.freeze({ minimise: "minimize", maximise: "maximize", minimised: "minimized", maximised: "maximized",
  colour: "color", colours: "colors", centre: "center", favourite: "favorite", favourites: "favorites", organise: "organize",
  customise: "customize", personalise: "personalize", recognise: "recognize", synchronise: "synchronize", licence: "license" });
// Words that mean the same as the catalogue's own: "whenever I open the calendar, put it on the
// right" is "always" (2026-12-06: the rare "whenever" in a Calculator description ranked it first).
// "hotkeys" are what the catalogue calls shortcuts (2026-12-06: "I forget the hotkeys, show me the list").
// "Don't disturb me" is "do not disturb" (2026-12-07: it ranked the Assistant's own notify settings).
// "Mute my notifications" is "silence notifications" (2026-12-07 run 160108, g.chain3.night:
// the third part ranked the sound's mute switch and was said to be impossible).
const SAME = Object.freeze({ dont: "not", doesnt: "not", whenever: "always", hotkey: "shortcut", hotkeys: "shortcuts", keybinding: "shortcut", keybindings: "shortcuts",
  silence: "mute", silenced: "muted", directory: "folder", directories: "folders", appointment: "meeting", appointments: "meetings" });
function stem(word) {
  word = SPELLING[word] || SAME[word] || word;
  // "copied" and "copies" are "copy" (2026-12-06: "copi" matched nothing, and "the dentist thing
  // I copied" ranked window memory first instead of the clipboard history).
  if (word.length > 4 && /(ied|ies)$/u.test(word)) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("es") && /(sh|ch|x|s)es$/u.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

// Words that carry nothing in a request, whatever else it says. "Turn" and "on" do: they are the whole difference
// between starting and stopping, although words() drops them.
const COURTESY = new Set("a an the my me this that please can could would you will hey ok okay thanks".split(" "));
// Words people use for one another, so that a command needs one sentence and not each way to say it.
const SAID_FOR = new Map(Object.entries({ create: "make", add: "make", switch: "turn", pc: "computer", laptop: "computer", photo: "picture",
  email: "mail", begin: "start" }).map(([word, as]) => [stem(word), stem(as)]));
const WISH = /^\s*(?:i (?:want|need|would like) to|id like to|lets|help me)\s/u;
/** All a sentence says, in any order: what "turn the virtual machine on" and "turn on the virtual machine" share. */
function wholeRequest(text) {
  const said = String(text || "").replace(/['\u2019]/gu, "").toLowerCase().replace(WISH, " ").split(/[^a-z0-9]+/u).filter((w) => w && !COURTESY.has(w));
  const all = said.map(stem).map((w) => SAID_FOR.get(w) || w);
  // "New folder" is "make a folder", and so is "make a new folder"; "read new messages" is not "make messages".
  if (all[0] === "new" && all.length > 1) all[0] = "make";
  return [...new Set(all.includes("make") ? all.filter((w) => w !== "new") : all)].sort().join(" ");
}

/** The word a sentence starts with, after "please" and the like. */
const firstWord = (text) => String(text || "").toLowerCase().replace(/['\u2019]/gu, "").replace(WISH, " ").split(/\s+/u).map(wholeRequest).find(Boolean) || "";

/** "12 times 14", "3.5 plus 2": a sum said in words or typed. A date, a phone number or "1920 x 1080" is none. */
const SUM = /\d\s*(?:times|multiplied by|plus|minus|divided by|[*+×÷])\s*\(?\d/iu;
/**
 * What ends or takes away something, or reaches other people, by its risk class; ending the session is "local-write"
 * and belongs here too. More words in a request then often name something smaller: "turn off the computer screen".
 */
const ENDS_SESSION = "rpc:DesktopSessionRpc.requestAction";
const ends = (entry) => ["destructive", "privileged", "outward"].includes(entry.risk) || entry.id === ENDS_SESSION;
/** One that takes nothing to act on: a name in the request is then another thing ("restart the router", "turn off the computer fan"). Not what is
 * done with other people, whose names people say: "end the call with Anna". */
const endsWhole = (entry) => entry.id === ENDS_SESSION || (["destructive", "privileged"].includes(entry.risk) && (!entry.input || (entry.input.type === "object" && !Object.keys(entry.input.properties || {}).length)) && /^(?:z\.object\(\{\s*\}\)|$)/u.test(String(entry.schema || "")));

const WHICH = new Set(words("last latest first next all both old new"));

/** The shortest word _heard corrects. */
const HEARD_MIN = 6;
/** Whether a and b differ by one letter added, dropped or changed. */
function oneEdit(a, b) {
  if (a === b) return false;
  if (a.length === b.length) {
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i] && ++diff > 1) return false;
    return diff === 1;
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (long.length - short.length !== 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i += 1;
  return short.slice(i) === long.slice(i + 1);
}

/** A word's consonants after its first letter, doubles once: "keybored" and "keyboard" are both "kbrd". */
export function skeleton(word) {
  const w = String(word || "").toLowerCase();
  return (w[0] || "") + w.slice(1).replace(/[aeiouy]/gu, "").replace(/(.)\1+/gu, "$1");
}
/** The shortest word two heard words may be joined into. */
const JOINED_MIN = 6;

const VOWEL = /[aeiouy]/u;
/** How likely a one-letter slip is as heard: 2 a vowel for a vowel, 1 a letter added or dropped, 0 another. */
function editKind(a, b) {
  if (a.length !== b.length) return 1;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return VOWEL.test(a[i]) && VOWEL.test(b[i]) ? 2 : 0;
  return 0;
}

/** File names with an extension, and home or absolute paths. */
const FILE_NAME = /(?:^|\s)(?:~\/|\/home\/)[^\s,;]*|\b[\w.-]+\.(?:txt|md|pdf|png|jpe?g|gif|webp|svg|heic|mp4|mkv|webm|mov|mp3|wav|ogg|flac|m4a|docx?|xlsx?|pptx?|odt|ods|odp|csv|json|html?|js|ts|py|sh|zip|tar|gz|log|ini|conf|ya?ml|epub|iso|img)\b/giu;
// Parts of a request that each ask for something: "turn off the magnifier and the colour filter".
const CLAUSE = /\s*(?:;|\band then\b|\bthen\b|\band\b|\balso\b)\s*/iu;
const CLAUSE_MIN_WORDS = 2;
const PLACE_ONLY = /^(?:in|at|from|to|into|inside|under|on|of)\b/iu;
/** A part that starts with what it acts on, not a verb ("the start menu", "my notifications"). */
const NO_VERB = /^(?:the|my|your|its|their|this|that|these|those|a|an)\b/iu;

const norm = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/gu, "");
const POINTING = /\b(this|that|these|those|their|theirs|they|them|it|its|here|page|site|website|box|field|button|link)\b/iu;
const QUESTION = /^\s*(is|are|was|what|what's|whats|which|how|do i|does|did|have i|can you tell|tell me|show me what|check)\b/iu;
// The same with the occasion first: "Before installing an app, what should you check?"
const ASKS_BEFORE = /^\s*before\b[^?]*\b(what|which|how)\b[^?]*\?/iu;
// A lasting choice ("from now on", "whenever it opens", "every time"), not a change made now. Its
// words are stop words or rare, so "open the text editor on the right two thirds from now on"
// ranked placeWindow (once) and never the command that remembers (2026-12-07 run 160108,
// g.place2.*). "Always on top" is a window state, not a lasting choice.
export const LASTING_REQUEST = /\b(from now on|whenever|every ?time|each time|by default|in (the )?future|next time|always(?! on top)|anymore|any more|remember)\b/iu;
// Several apps, each given a side: "files on the left and the calculator on the right" is one
// layout of two apps, not two requests (2026-12-07 run 160108, g.chain3.side-by-side.*).
const SIDES = /\b(left|right|top|bottom|side by side|next to each other|beside each other|one side|other side)\b/iu;
/** What a lasting entry keeps of its score when the request is for now only. */
const NOW_ONLY_FACTOR = 0.6;
const takesApps = (entry) => entry.input?.properties?.apps?.type === "array" || /\bapps:\s*(z\.)?array\(/u.test(String(entry.schema || ""));
const LASTING_PHRASE = /\b(from now on|every ?time|each time|by default|in (the )?future|next time)\b/giu;
/** An entry whose own description says it keeps a choice for later (a setting always does). */
const LASTING_ENTRY = /\b(remember|always|from now on|every time|each new|by default|default app|next time|opens there)\b/iu;
const lastingEntry = (entry) => entry.source === "setting" || /^setting:/u.test(entry.id) || LASTING_ENTRY.test(String(entry.description || ""));
/** How far below the best a lasting entry may score and still lead a lasting request's hints. */
const LASTING_NEAR = 0.25;
// A request for something to happen after a time ("a ten minute timer", "in 5 minutes", "at 3pm")
// is led by an entry that takes that time, when one fits at all: "Start a ten minute timer on my
// desktop clock" ranked only placeDesktopWidget (it lists a Timer widget), the scheduled timer fell
// just below the cut, and the call answered "there's no clock app" (2026-12-09 default, s04b).
export const TIMED_REQUEST = /\b(\d+|an?|one|two|three|four|five|ten|fifteen|twenty|thirty|forty|fifty|sixty|ninety|half an?)[- ](second|sec|minute|min|hour|hr)s?\b|\b(at|by) \d{1,2}(:\d\d)?\s*(am|pm)?\b|\b(timer|countdown|alarm|remind me)\b/iu;
const takesTime = (entry) => /\b(inSeconds|atISO|seconds|minutes|durationS(ec)?|delayM?s(ec)?)\b/u.test(String(entry.schema || "")) || ["inSeconds", "atISO", "seconds", "minutes"].some((k) => entry.input?.properties?.[k]);
/** How far below the best a time-taking entry may score and still lead a timed request's hints. */
const TIMED_NEAR = 0.4;

const reads = (entry) => entry.risk === "read";
const takesApp = (entry) => Boolean(entry.input?.properties?.app || entry.input?.properties?.appId || entry.input?.properties?.apps
  || /\b(app|appId|apps)\s*:/u.test(String(entry.schema || "")));

// An entry that takes a file ("open notes.txt", "open it" after a file was read or previewed).
const takesPath = (entry) => Boolean(entry.input?.properties?.path || entry.input?.properties?.paths || entry.input?.properties?.filePath
  || /\b(path|paths|filePath)\s*:/u.test(String(entry.schema || "")));

/** Property names and enum values of an entry's inputs ("mute", "brightness" on controls set). */
function inputWords(entry) {
  const out = [];
  const walk = (schema) => {
    if (!schema || typeof schema !== "object") return;
    if (Array.isArray(schema.enum)) out.push(...schema.enum.map(String));
    for (const [key, value] of Object.entries(schema.properties || {})) { out.push(key); walk(value); }
    if (schema.items) walk(schema.items);
  };
  walk(entry.input);
  if (entry.schema) out.push(...[...String(entry.schema).matchAll(/"([a-zA-Z][\w-]{2,30})"/gu)].map((m) => m[1]));
  return out.join(" ");
}

/** A zod source expression or JSON schema as a short input hint. */
export function inputHint(entry) {
  if (entry.schema) return zodHint(entry.schema).slice(0, 180);
  if (entry.input) return compactJsonSchema(entry.input).slice(0, 180);
  return "";
}

/**
 * `key: <value>.optional()` -> `key?: <value>.optional()`, for any value, nested objects included:
 * placeWindow's `rect: object({...}).optional()` read as a required rect (2026-12-07).
 */
function markOptional(text) {
  const keys = [...text.matchAll(/(?<![\w?])(\w+): /gu)];
  let out = text;
  for (const key of keys.reverse()) {
    let depth = 0; let end = key.index + key[0].length;
    for (; end < text.length; end += 1) {
      const ch = text[end];
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") { if (depth === 0) break; depth -= 1; } else if (ch === "," && depth === 0) break;
    }
    if (/\.optional\(\)(\.nullable\(\))?\s*$/u.test(text.slice(key.index + key[0].length, end))) {
      out = `${out.slice(0, key.index + key[1].length)}?${out.slice(key.index + key[1].length)}`;
    }
  }
  return out;
}

/** A zod source expression, readable: {app: string, action: "minimize"|"restore", index?: number}. */
export function zodHint(source) {
  let text = String(source).replace(/\s+/gu, " ").replace(/\bz\./gu, "");
  // preprocess(fn, schema): what the model writes is the schema.
  const pre = text.match(/^\s*preprocess\(\s*\w+\s*,\s*/u);
  if (pre) text = text.slice(pre[0].length).replace(/\)\s*\}?\s*$/u, (m) => m.replace(")", ""));
  // drop refinements and their arguments (balanced parentheses)
  const drop = /\.(min|max|regex|describe|refine|transform|default|finite|int|positive|nonnegative|nonempty|trim|strict|passthrough|length|url|email|uuid|datetime|catchall|superRefine)\(/u;
  for (let match = text.match(drop); match; match = text.match(drop)) {
    let depth = 0; let end = match.index + match[0].length - 1;
    for (; end < text.length; end += 1) { if (text[end] === "(") depth += 1; if (text[end] === ")" && --depth === 0) break; }
    text = text.slice(0, match.index) + text.slice(end + 1);
  }
  text = markOptional(text);
  text = text.replace(/enum\(\[([^\]]*)\]\)/gu, (_, values) => values.split(",").map((v) => v.trim()).filter(Boolean).join("|"))
    .replace(/\b(string|number|boolean|any|unknown)\(\)/gu, "$1")
    .replace(/(\w+): ([^,{}]+?)\.optional\(\)/gu, "$1?: $2")
    .replace(/\.optional\(\)/gu, "").replace(/\.nullable\(\)/gu, "")
    .replace(/^object\(\{\s*/u, "{").replace(/\s*\}\)\s*(?:\}\s*)?$/u, "}")
    .replace(/object\(\{/gu, "{").replace(/\}\)/gu, "}");
  return text.trim();
}

/** {"type":"object","properties":{"open":{"type":"boolean"}},"required":["open"]} -> {open: boolean} */
function compactJsonSchema(schema) {
  if (!schema || typeof schema !== "object") return "";
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join("|");
  if (schema.type === "object" && schema.properties) {
    const required = new Set(schema.required || []);
    return `{${Object.entries(schema.properties).map(([k, v]) => `${k}${required.has(k) ? "" : "?"}: ${compactJsonSchema(v)}`).join(", ")}}`;
  }
  if (schema.type === "array") return `${compactJsonSchema(schema.items) || "any"}[]`;
  return schema.type || "any";
}

/**
 * The system catalogue plus installed apps' entries. An installed app never
 * replaces a system entry or app, and cannot take a system app's name: it is shown as
 * "<name> (installed app)" instead (§11.2 security 4).
 */
export function mergeInstalled(document, overlay) {
  if (!overlay?.entries?.length && !overlay?.apps?.length) return document;
  const systemApps = document.apps || [];
  const taken = new Set(systemApps.flatMap((a) => [a.name, ...(a.aliases || [])].map((n) => String(n).toLowerCase())));
  const ids = new Set(systemApps.map((a) => a.id));
  const apps = [...systemApps];
  for (const app of overlay.apps || []) {
    if (ids.has(app.id)) continue;
    ids.add(app.id);
    apps.push({ ...app, name: taken.has(String(app.name).toLowerCase()) ? `${app.name} (installed app)` : app.name, aliases: [] });
  }
  const known = new Set((document.entries || []).map((e) => e.id));
  const systemAppIds = new Set(systemApps.map((a) => a.id));
  const extra = (overlay.entries || []).filter((e) => !known.has(e.id) && !systemAppIds.has(e.app));
  return { ...document, apps, entries: [...(document.entries || []), ...extra] };
}

// A device the person owns, said as theirs and not as an app ("my phone", not "my phone app").
const OWNED_DEVICE = /\b(?:my|your)\s+(phone|mobile|tablet)\b(?!\s*(?:'s\s+)?app\b)/giu;

export class AgentCatalogue {
  /** @param {{ document?: object, roots?: string[], log?: object }} options */
  constructor({ document = null, roots = CANDIDATES, log = null, installed } = {}) {
    this.log = log;
    this.roots = roots;
    this._document = document;
    this._loading = null;
    // Installed apps' commands, merged in memory (the file is never rewritten).
    // A test that passes its own document gets no overlay unless it passes `installed` too.
    this.installed = installed === undefined ? (document ? null : () => catalogueOverlay()) : installed;
    this._builtGeneration = -1;
  }

  async load() {
    let overlay = null;
    if (this.installed) {
      try { overlay = await this.installed(); } catch (error) { this.log?.warn?.("AgentCatalogue: installed apps unavailable", { error: error.message }); }
    }
    const generation = overlay?.generation ?? 0;
    if (this._index && this._builtGeneration === generation) return this;
    if (!this._document) {
      this._loading ||= (async () => {
        for (const root of this.roots) {
          try { return JSON.parse(await readFile(path.join(root, "catalogue.json"), "utf8")); } catch { /* next */ }
        }
        throw Object.assign(new Error("The agent capability catalogue is not installed."), { code: "NO_CATALOGUE" });
      })();
      this._document = await this._loading;
    }
    this._build(mergeInstalled(this._document, overlay));
    this._builtGeneration = generation;
    return this;
  }

  _build(document) {
    this._index = false;
    this._appNames = null;
    this.apps = document.apps || [];
    this.entries = (document.entries || []).filter((e) => !e.hidden);
    this.byId = new Map((document.entries || []).map((e) => [e.id, e]));
    const df = new Map();
    const acts = new Map(); // how many commands and settings use a word, guides left out
    const written = new Set(); // words that stand in the catalogue as such: "text editor" is not the "TextEditor" of an id
    this._docs = this.entries.map((entry) => {
      const app = entry.app || entry.apps?.[0];
      const appInfo = app ? this.apps.find((a) => a.id === app) : null;
      const fields = [
        // example file names in intents ("quick look notes.txt") are left out, as in requests
        [words(String(entry.intents?.join(" ") || "").replace(FILE_NAME, " ")), 3],
        [indexWords(entry.id.replace(/^(rpc|cmd|app|ui|guide):/u, "")), 2],
        [indexWords(entry.title), 2],
        [indexWords(appInfo ? `${appInfo.name} ${appInfo.aliases.join(" ")}` : ""), 1.5],
        [indexWords(entry.description), 1],
        [indexWords(inputWords(entry)), 0.75],
      ];
      for (const w of partWords([entry.intents?.join(" "), entry.id, entry.title, appInfo?.name, appInfo?.aliases.join(" "), entry.description, inputWords(entry)].join(" "))) written.add(w);
      const weights = new Map();
      for (const [list, weight] of fields) for (const w of list) weights.set(w, Math.max(weights.get(w) || 0, weight));
      for (const w of weights.keys()) df.set(w, (df.get(w) || 0) + 1);
      if (entry.kind !== "guide") for (const w of weights.keys()) acts.set(w, (acts.get(w) || 0) + 1);
      const all = (entry.intents || []).map((intent) => [...new Set(words(String(intent).replace(FILE_NAME, " ")))]);
      const phrases = all.filter((p) => p.length >= 2);
      const singles = new Set(all.filter((p) => p.length === 1).map((p) => p[0]));
      const whole = new Map((entry.intents || []).map((say) => [wholeRequest(say), firstWord(say)]).filter(([said]) => said)); // its words -> its first one
      return { entry, weights, phrases, singles, whole, sayable: new Set([...whole.keys()].flatMap((said) => said.split(" "))) };
    });
    const n = this._docs.length;
    this._vocab = [...df.keys()];
    this._written = written;
    this._heardCache = new Map();
    this._skeletons = null;
    this._df = (w) => df.get(w) || 0;
    // A word that at most one command uses says no action: it is a name ("Anna" stands in a guide's example).
    this._isName = (w) => (acts.get(w) || 0) < 2;
    this._idf = (w) => Math.log(1 + n / (1 + (df.get(w) || 0)));
    this._index = true;
  }

  /**
   * Words as heard: a word no entry has, one letter away from a word entries have, is that word
   * ("do not disturbe", "screen reeder": 2026-12-07 test laptop g.heard.dnd turned the sound off, and
   * g.a11y.heard.reader said there was no screen reader). Only longer words, same first letter, one
   * edit, and only when exactly one word fits, so names and addresses stay as said.
   */
  _heard(list) {
    return list.map((w) => {
      if (w.length < HEARD_MIN || this._df(w) > 0 || /\d/u.test(w)) return w;
      if (this._heardCache.has(w)) return this._heardCache.get(w);
      const near = this._vocab.filter((v) => v[0] === w[0] && Math.abs(v.length - w.length) <= 1 && oneEdit(w, v));
      // "reeder" is one letter from "reader" and "render": a vowel heard as another vowel is the
      // likelier slip, then a letter added or dropped.
      const best = Math.max(...near.map((v) => editKind(w, v)));
      const top = near.filter((v) => editKind(w, v) === best);
      const fixed = top.length === 1 ? top[0] : w;
      this._heardCache.set(w, fixed);
      return fixed;
    });
  }

  /**
   * Two heard words that are one word of the catalogue: "short cuts" is "shortcuts", "key bored" is
   * "keyboard" (2026-12-07 run 160108, g.heard2.sheet: "show me the key bored short cuts"
   * ranked account sign-in, and the shortcut sheet was never opened). Joined when the two make a
   * catalogue word as written, or, when one of them is a word no entry has, sound like exactly one
   * (same first letter, same consonants). Names and ordinary pairs stay as said.
   */
  _joinHeard(text) {
    const tokens = String(text || "").split(/(\s+)/u);
    const plain = (t) => /^[a-z]+$/iu.test(t);
    for (let i = 0; i + 2 < tokens.length; i += 2) {
      const a = tokens[i]; const b = tokens[i + 2];
      if (!plain(a) || !plain(b) || STOP.has(a.toLowerCase()) || STOP.has(b.toLowerCase())) continue;
      const joined = `${a}${b}`.toLowerCase();
      if (joined.length < JOINED_MIN) continue;
      let word = this._written.has(stem(joined)) ? joined : null;
      if (!word && (this._df(stem(a.toLowerCase())) === 0 || this._df(stem(b.toLowerCase())) === 0)) {
        const key = skeleton(joined);
        if (!this._skeletons) {
          this._skeletons = new Map();
          for (const v of this._written) if (v.length >= JOINED_MIN) this._skeletons.set(skeleton(v), [...(this._skeletons.get(skeleton(v)) || []), v]);
        }
        const near = this._skeletons.get(key) || [];
        if (near.length === 1 && near[0][0] === joined[0]) word = near[0];
      }
      if (word) tokens.splice(i, 3, word);
    }
    return tokens.join("");
  }

  /** The apps a request names ("the text editor", "files"), and its words without them. */
  mentions(query) {
    const q = words(query);
    if (!this._appNames) {
      this._appNames = [];
      for (const app of this.apps) {
        const proper = new Set([app.name, app.id.split(".").pop()]);
        // "MageLink" is said as one word or as two.
        const spoken = [...new Set([...proper, ...app.aliases])].flatMap((name) => [...new Set([name, String(name).replace(SPLIT_AT, "$1 $2")])].map((said) => [name, words(said)]));
        for (const [name, nameWords] of spoken) {
          // An alias that is an everyday word ("open", "install") names an action, not the app.
          const raw = String(name).replace(SPLIT_AT, "$1 $2").split(/[^A-Za-z0-9]+/u).filter(Boolean).length;
          const everyday = nameWords.length === 1 && this._df(nameWords[0]) > 25;
          // "Open With" -> "open": a name that is only an everyday word once stop words go is not a mention.
          if (!nameWords.length || (everyday && (!proper.has(name) || nameWords.length < raw))) continue;
          // An everyday one-word name names the app only as written: "open tasks" is the Tasks
          // app, "add a task" is a to-do (round 3: every "add a task" ranked Tasks' commands).
          this._appNames.push({ app: app.id, words: nameWords, ...(everyday ? { exact: String(name).toLowerCase() } : {}) });
        }
      }
      this._appNames.sort((a, b) => b.words.length - a.words.length);
    }
    const apps = new Set();
    const rest = [...q];
    const names = new Set();
    const raw = rawWords(query); // rest[i] is stem(raw[i]) until a name is taken out
    // "My phone" is the person's phone (MageLink devices), not the Phone app: "check my phone" and
    // "send buy milk to my phone" lost the word and ranked check* RPCs and project tasks
    // (2026-12-08 run 211514, g.phone.check / g.phone.send). "The phone app" still names it.
    const owned = new Set([...String(query || "").matchAll(OWNED_DEVICE)].map((m) => stem(m[1].toLowerCase())));
    for (const { app, words: nameWords, exact } of this._appNames) {
      if (nameWords.length === 1 && owned.has(nameWords[0])) continue;
      for (let i = 0; i + nameWords.length <= rest.length; i += 1) {
        if (!nameWords.every((w, k) => rest[i + k] === w)) continue;
        if (exact && raw[i] !== exact) continue;
        for (const w of nameWords) names.add(w);
        apps.add(app); rest.splice(i, nameWords.length, "\u0000"); raw.splice(i, nameWords.length, "\u0000");
      }
    }
    return {
      apps: [...apps],
      names,
      words: [...new Set(rest.filter((w) => w !== "\u0000" && w !== "app" && w !== "window"))],
      // For whole-intent matches, a named app reads as "app" ("is the files app open" ~ "is the app open").
      phrase: new Set(rest.map((w) => (w === "\u0000" ? "app" : w))),
    };
  }

  /** The best entries for a request, guides listed apart. An app the request names counts for
   * that app's entries (and generic ones still win on the action words); a question prefers reads. */
  find(query, { limit = 6, guides = 2, includeUi = false, front = null } = {}) {
    const scored = this.rank(query, { includeUi, front });
    return {
      entries: scored.filter((s) => s.entry.kind !== "guide").slice(0, limit).map((s) => s.entry),
      guides: scored.filter((s) => s.entry.kind === "guide").slice(0, guides).map((s) => s.entry),
    };
  }

  /** Every matching entry with its score, best first. */
  rank(query, { includeUi = false, front = null, nowOnly = true } = {}) {
    // A file's name or path is what to act on, not which action: "take budget-notes.txt off my
    // recent files" ranked Quick Look first on "budget" (2026-12-06).
    // It does say the action takes a file: "path" meets commands whose input is a path.
    const fileNamed = new RegExp(FILE_NAME.source, "iu").test(String(query || ""));
    const asked = String(query || "");
    query = this._joinHeard(String(query || "").replace(FILE_NAME, " path "))
      // "From now on" is all stop words: it is "always", as the catalogue's intents say it.
      .replace(LASTING_PHRASE, " always ");
    const mention = this.mentions(query);
    const lasting = LASTING_REQUEST.test(query) || /\balways\b/u.test(query);
    const layout = mention.apps.length >= 2 && SIDES.test(query);
    // "Show me their roses", "search this site": words that point at what is on screen mean the
    // app in front (2026-12-06: the Assistant searched the web with the nursery's site open).
    const pointing = Boolean(front) && !mention.apps.length && POINTING.test(String(query));
    const q = this._heard(mention.words.length ? mention.words : [...new Set(words(query))]);
    if (!q.length && !mention.apps.length) return [];
    const question = QUESTION.test(String(query));
    const said = new Set(words(query));
    // The request is a command's own sentence, word for word. "The calculator app" is also "the app" there: "end the
    // calculator app" is "end the app", not "end the call".
    const wholes = new Set([wholeRequest(asked)]);
    if (mention.apps.length === 1 && /\bapp\b/iu.test(asked)) wholes.add(wholeRequest(asked).split(" ").filter((w) => !mention.names.has(w)).join(" "));
    if (SUM.test(asked)) wholes.add(wholeRequest("calculate the sum"));
    wholes.delete("");
    const first = firstWord(asked);
    const saidWords = [...wholes].map((w) => new Set(w.split(" ")));
    // "Everything is too small for me, zoom in on the screen": the wish may come after the reason, so each part starts anew.
    // Not after a colon: what follows it is often text to write down or send.
    const parts = asked.split(/[,;.!?]\s+/u);
    const starts = [{ first, said: saidWords }, ...(parts.length > 1 ? parts.map((part) => ({ first: firstWord(part), said: [new Set(wholeRequest(part).split(" "))] })) : [])];
    const scored = [];
    const knownWords = q.filter((w) => this._df(w) > 0);
    const known = knownWords.length || q.length;
    // A word that names an app the request mentions says what to act on, not which action, for
    // entries that are not that app's: "screenshot the calculator window" ranked forgetting the
    // calculator's window place first, from "calculator" in its intents (2026-12-08 run 041554,
    // g.today.shot.calc-window).
    // Only with two apps named (one acting on the other): "is my camera on" is still the device.
    const appWord = mention.apps.length >= 2 ? new Map(q.map((w) => [w, this.appId(w)]).filter(([, id]) => id && mention.apps.includes(id))) : new Map();
    for (const { entry, weights, phrases, singles, whole: sentences, sayable } of this._docs) {
      if (entry.kind === "ui" && !includeUi) continue;
      let score = 0;
      let hits = 0;
      for (const w of q) {
        if (appWord.has(w) && entry.app !== appWord.get(w) && !entry.apps?.includes(appWord.get(w))) continue;
        const weight = weights.get(w);
        if (weight) { score += weight * this._idf(w); hits += 1; }
      }
      const owned = mention.apps.length && (mention.apps.includes(entry.app) || entry.apps?.some((a) => mention.apps.includes(a)));
      // An installed app wrote its sentences itself: they count like this only when the request names that app.
      const trusted = !entry.external || owned;
      const own = trusted && [...wholes].some((w) => sentences.has(w));
      // Of a request for something that ends or takes away, every further word must be from one of its
      // own sentences, a name, one that only says which ("the last mail") or one that says nothing.
      const nothingElse = (sentence) => !ends(entry) || saidWords.some((said) => sentence.every((w) => said.has(w))
        && [...said].every((w) => sentence.includes(w) || STOP.has(w) || WHICH.has(w) || sayable.has(w) || (this._isName(w) && !endsWhole(entry))));
      // "Call Anna", "install VLC": a command's one-word sentence comes first, and what to act on follows.
      const verb = trusted && !own && first && sentences.has(first) && nothingElse([first]);
      // A request that starts like a command's own sentence and says all of it and more: "make a folder called holiday".
      // One that only mentions it ("before installing an app, what ...") asks something else.
      let within = 0;
      if (trusted && !own) for (const [sentence, opening] of sentences) {
        const all = sentence.split(" ");
        if (all.length >= 2 && all.length > within && starts.some((part) => part.first === opening && part.said.some((said) => all.every((w) => said.has(w)))) && nothingElse(all)) within = all.length;
      }
      if (!hits && !owned && !own && !within) continue;
      // All the request's words matter, not one rare one; a word no entry has ("221b", a name,
      // "openstreetmap") is what to act on and does not dilute the rest: "can you copy 221B Baker
      // Street for me" had no hint at all, and the reply refused to copy it (2026-12-07 test laptop, g.clip.copy6).
      if (q.length) score *= hits / known;
      // A whole intent phrase in the request beats sharing one word with it. A word that also
      // names an app may complete only a specific phrase (3+ words): "what is on my task list"
      // fits although "task" names Task Manager; "open the file" does not fit "is files open".
      // A one-word request that is a whole intent ("screenshot") fits that intent: 2026-12-07 test laptop
      // g.shot.screen1 tied five Capture entries, and the model started a recording.
      // So does a request whose only known word is one ("can you copy 221B Baker Street for me").
      const whole = knownWords.length === 1 && singles.has(knownWords[0]) ? 1 : 0;
      const phrase = phrases.reduce((best, p) => (p.every((w) => mention.phrase.has(w) || (p.length >= 3 && said.has(w))) ? Math.max(best, p.length) : best), Math.max(whole, 1.5 * within, verb ? 1 : 0));
      if (phrase) score += 1.5 * phrase;
      if (!own && endsWhole(entry) && q.some((w) => this._isName(w) && !sayable.has(SAID_FOR.get(w) || w))) score *= OTHER_THING_FACTOR;
      if (pointing && hits && entry.app === front) score += 1.5;
      // The named app's own command with every action word beats another area's command that
      // shares the word: "clear the calculator" ran AppStateRpc.clearAppState, ranked under
      // ClipboardRpc.clear, not calculator.clear (2026-12-07 test laptop, g.calc.clear).
      // A word no entry has ("openstreetmap", a person's name) is what to act on, not an action word.
      if (owned) score += q.length && hits >= known ? 4 : 2;
      // Another app's own command rarely fits a request naming an app: "whenever I open the
      // calendar, put it on the right" ranked Calculator's "put it into the calculator" (2026-12-06).
      else if (mention.apps.length && entry.source === "app-command" && entry.app) score *= OTHER_APP_FACTOR;
      // A request naming an app fits the generic actions that take an app ("close files").
      else if (mention.apps.length && takesApp(entry) && (!question || reads(entry))) score += 1.5;
      if (question) score += reads(entry) ? 1.5 : -1;
      // A request naming a file fits the actions that take one: "open notes.txt" ranked opening
      // the Files app and Quick Look, never opening the file (2026-12-07 run 160108, g.ql2.fu.open).
      if (fileNamed && hits && takesPath(entry)) score += 1.5;
      // A change for now is not one kept for later: "open files, files on the left" ranked the
      // command that remembers a place first.
      if (nowOnly && !lasting && entry.risk !== "read" && entry.source !== "setting" && LASTING_ENTRY.test(String(entry.description || ""))) score *= NOW_ONLY_FACTOR;
      score -= (SOURCE_ORDER[entry.source] ?? 3) * 0.15; // ties go to commands, then app commands
      scored.push({ entry, score, ownedAll: Boolean(owned && q.length && hits >= known), phrase: Boolean(phrase), own, trusted, said: own || verb || within > 0 });
    }
    // That rule holds whatever the other entry's word weights: an intent sharing only the action
    // word ("clear what the calculator remembers ...") outweighed calculator.clear, which has no
    // intents (2026-12-08, g.calc.clear again). Only a whole intent phrase, or the named app's
    // own command, may lead; the owned commands keep their order among themselves.
    if (mention.apps.length) {
      const owned = scored.filter((s) => s.ownedAll);
      const rival = Math.max(-Infinity, ...scored.filter((s) => !s.ownedAll && !s.phrase && !mention.apps.includes(s.entry.app)).map((s) => s.score));
      const lift = owned.length ? rival + 0.5 - Math.max(...owned.map((s) => s.score)) : 0;
      if (lift > 0) for (const s of owned) s.score += lift;
    }
    // Several named apps, each on a side, is one layout: what lays out several apps leads, however
    // many single-window intents share its words ("put", "left", "side").
    if (layout) {
      const top = Math.max(0, ...scored.map((s) => s.score));
      for (const s of scored) if (takesApps(s.entry) && /\b(side|tile|column)/iu.test(String(s.entry.description || "")) && !/Assistant's own/iu.test(String(s.entry.description || ""))) s.score = Math.max(s.score, top + 1);
    }
    // Where the request says one of our own commands, no installed app comes before it, however closely its text fits.
    const ours = Math.max(-Infinity, ...scored.filter((s) => s.trusted && s.said).map((s) => s.score));
    for (const s of scored) if (!s.trusted) s.score = Math.min(s.score, ours === -Infinity ? s.score : ours - 0.5);
    // A command's own sentence finds that command, however many words other commands share with it.
    const others = Math.max(-Infinity, ...scored.filter((s) => !s.own).map((s) => s.score));
    const own = scored.filter((s) => s.own);
    const raise = own.length ? others + 0.5 - Math.min(...own.map((s) => s.score)) : 0;
    if (raise > 0 && Number.isFinite(raise)) for (const s of own) s.score = Math.max(s.score, others + 0.5);
    scored.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
    return scored;
  }

  /** What `group` names: an app, an RPC class, a command namespace, or (failing those) an area word. */
  group(name) {
    const want = norm(name);
    const app = this.apps.find((a) => norm(a.id) === want || norm(a.id.split(".").pop()) === want || norm(a.name) === want || a.aliases.some((x) => norm(x) === want));
    if (app) {
      const owned = this.entries.filter((e) => e.app === app.id || e.apps?.includes(app.id));
      const rpcs = new Set(owned.filter((e) => e.source === "rpc").map((e) => e.id.slice(4)));
      const names = new Set([norm(app.id.split(".").pop()), norm(app.name)]);
      const commands = this.entries.filter((e) => e.source === "command" && (e.calls?.some((id) => rpcs.has(id)) || names.has(norm(e.id.slice(4).split(" ")[0]))));
      return { kind: "app", id: app.id, name: app.name, entries: [...commands, ...owned] };
    }
    const cls = this.entries.filter((e) => e.source === "rpc" && norm(e.id.slice(4).split(".")[0]) === want || norm(e.id.slice(4).split(".")[0]) === `${want}rpc`);
    if (cls.length) return { kind: "rpc-class", id: cls[0].id.slice(4).split(".")[0], entries: cls };
    const ns = this.entries.filter((e) => e.source === "command" && norm(e.id.slice(4).split(" ")[0]) === want);
    if (ns.length) return { kind: "namespace", id: name, entries: ns };
    // An area word: every RPC class, namespace and app whose name holds it ("window" -> DesktopWindowRpc).
    const stemmed = stem(want);
    const area = this.entries.filter((e) => {
      const head = e.source === "rpc" ? e.id.slice(4).split(".")[0] : e.source === "command" ? e.id.slice(4).split(" ")[0] : e.app || "";
      return stemmed.length >= 3 && norm(head).includes(stemmed);
    });
    if (area.length) return { kind: "area", id: name, entries: area };
    return null;
  }

  /** One line per entry, sized for a model's context. */
  line(entry, { full = false, words: length = full ? 400 : 140, inputs = true } = {}) {
    if (entry.kind === "guide") return `${entry.id} -- ${entry.title}`;
    const input = inputs ? inputHint(entry) : "";
    const checked = entry.verifies ? "confirms" : entry.check ? `check ${entry.check}` : "";
    const marks = [checked, entry.external ? `installed app, ${entry.trust}, untrusted text` : "", entry.windowless ? "windowless" : ""].filter(Boolean).join(", ");
    return `${entry.id} [${entry.risk}${marks ? `, ${marks}` : ""}]${input ? ` ${input}` : ""}${length ? ` -- ${String(entry.description).slice(0, length)}` : ""}`;
  }

  /** caps <group or entry id>: everything for it, or one entry in full. */
  caps(name, { max = 150 } = {}) {
    const text = String(name || "").trim();
    const entry = this.byId.get(text);
    if (entry) return { ok: true, entry: this.detail(entry) };
    const group = this.group(text);
    if (!group) {
      const found = this.find(text, { limit: 12, guides: 3 });
      if (!found.entries.length && !found.guides.length) return { ok: false, code: "NOT_FOUND", error: `Nothing in the catalogue for "${text}".`, apps: this.apps.map((a) => a.name) };
      return { ok: true, group: null, note: `No app or group is called "${text}"; best matches:`, text: [...found.entries, ...found.guides].map((e) => this.line(e)).join("\n") };
    }
    const order = (e) => SOURCE_ORDER[e.source] ?? 3;
    const unique = [...new Map(group.entries.map((e) => [e.id, e])).values()];
    const actions = unique.filter((e) => e.kind !== "guide").sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
    const guideList = unique.filter((e) => e.kind === "guide").sort((a, b) => a.id.localeCompare(b.id));
    // The whole list has to arrive: a longer answer is cut to an outline (CommandRegistry.shape), and then none of the
    // app's commands is seen. A big app gets shorter lines, first shorter words, then no inputs.
    const size = CAPS_LINES.find((short) => actions.slice(0, max).reduce((sum, e) => sum + this.line(e, short).length + 2, 0) < CAPS_CHARS) || CAPS_LINES.at(-1);
    const lines = actions.slice(0, max).map((e) => this.line(e, size));
    if (guideList.length) lines.push("Guides:", ...guideList.slice(0, 40).map((e) => `  ${this.line(e)}`));
    return {
      ok: true, group: { kind: group.kind, id: group.id, ...(group.name ? { name: group.name } : {}) },
      count: actions.length, guides: guideList.length, ...(actions.length > max ? { shown: max, more: `Narrow it: caps <RpcClass> or find <words>.` } : {}),
      text: lines.join("\n"),
      ...(size.inputs === false ? { note: "Inputs are left out here; caps <id> shows them." } : {}),
      howTo: "Run one with os({\"cmd\":\"do <id>\",\"args\":{...}}). Full inputs: caps <id>. Guides: caps guide:<id>.",
    };
  }

  detail(entry) {
    const { intents, ...rest } = entry;
    return { ...rest, ...(intents?.length ? { intents } : {}), ...(entry.kind === "guide" ? {} : { run: `os({"cmd":"do ${entry.id}","args":${JSON.stringify(entry.example || {})}})` }) };
  }

  /** An app id from what a person calls it ("calculator", "Text Editor"), or null. */
  appId(name) {
    const want = norm(name);
    if (!want) return null;
    const app = this.apps.find((a) => norm(a.id) === want) || this.apps.find((a) => norm(a.name) === want || norm(a.id.split(".").pop()) === want)
      || this.apps.find((a) => a.aliases.some((x) => norm(x) === want));
    if (app) return app.id;
    // "media-player", "calculator app": the name with a generic word after it (2026-12-06:
    // launchApp("media-player") failed and the Assistant said the media player wasn't there).
    const bare = String(name).replace(/[\s_-]*(app|application|player|program)$/iu, "");
    return bare && bare !== String(name) ? this.appId(bare) : null;
  }

  /** RPC inputs naming an app by its name get its id (appId, and id where the method takes an appId). */
  withAppIds(entry, input) {
    if (!input || typeof input !== "object") return input;
    const keys = ["appId", ...(/\bappId\b/u.test(String(entry.schema || "")) ? ["id"] : [])];
    const out = { ...input };
    // The app named under the other key ("app" where the method takes appId, and back):
    // setAppPinned { app: "machines" } was refused and the turn spent its budget looking up the id
    // (2026-12-07 run 170113, g.dock.machines.pin).
    const schema = String(entry.schema || "");
    const takes = (key) => new RegExp(`(?:[{,]\\s*|\\b)${key}\\s*[:,}]`, "u").test(schema);
    if (typeof out.app === "string" && out.appId === undefined && takes("appId") && !takes("app")) { out.appId = out.app; delete out.app; }
    else if (typeof out.appId === "string" && out.app === undefined && takes("app") && !takes("appId")) { out.app = out.appId; delete out.appId; }
    for (const key of keys) {
      if (typeof out[key] === "string" && !out[key].includes(".")) out[key] = this.appId(out[key]) || out[key];
    }
    return out;
  }

  get(id) {
    return this.byId.get(id) || null;
  }

  /** Every entry id. */
  ids() {
    return [...this.byId.keys()];
  }

  /** The hint block stored with a message: the few entries close to the best match, with inputs. */
  suggest(message, { limit = 3, exclude = new Set(), min = 3, near = 0.6, front = null } = {}) {
    // Several parts ("turn on snap to grid and remember window sizes"): the best for each part, so
    // the second is not lost to the first (2026-12-06: only the first part had a hint). No part is
    // marked the one best fit.
    // A part that is only a file and where it is ("budget.txt in my AppMageTest folder") is not a
    // request of its own.
    // A part with no verb of its own continues the one before: "pin it to the dock and the start
    // menu" is "pin ... the start menu" (2026-12-07 run 160108, g.chain3.pin-both-open: "the
    // start menu" ranked the recent-files setting, and the launcher pin was never done).
    const raw = String(message || "").split(CLAUSE).map((p) => p.replace(FILE_NAME, " ").trim());
    const parts = raw.reduce((out, p, i) => [...out, i > 0 && NO_VERB.test(p) && out[i - 1] && !NO_VERB.test(out[i - 1]) ? `${out[i - 1].split(/\s+/u)[0]} ${p}` : p], [])
      .filter((p) => !PLACE_ONLY.test(p) && words(p).length >= CLAUSE_MIN_WORDS);
    if (parts.length > 1) {
      const merged = [];
      // One layout of several apps leads with what lays them out (tileWindows), then the parts.
      const whole = this._layout(message) ? this._suggestOne(message, { limit: 1, exclude, min, near, front }) : [];
      for (const hit of whole) merged.push({ id: hit.id, text: this.line(this.get(hit.id)) });
      // Parts that want the same thing ("quick look a.txt and b.txt") are one request.
      const per = parts.slice(0, 4).map((part) => this._suggestOne(part, { limit: 2, exclude, min, near, front })).filter((hits) => hits.length);
      const tops = new Set(per.map((hits) => hits[0].id));
      if (tops.size < 2 && !merged.length) return this._suggestOne(message, { limit, exclude, min, near, front });
      for (const hits of per) {
        for (const hit of hits) {
          if (!merged.some((m) => m.id === hit.id)) merged.push({ id: hit.id, text: hit.best ? this.line(this.get(hit.id)) : hit.text });
        }
      }
      if (merged.length) return merged.slice(0, Math.max(limit, Math.min(parts.length + 1, 5)));
    }
    return this._suggestOne(message, { limit, exclude, min, near, front });
  }

  /** Whether a request lays out several apps, each on a side. */
  _layout(message) {
    return SIDES.test(String(message || "")) && this.mentions(String(message || "")).apps.length >= 2;
  }

  _suggestOne(message, { limit = 3, exclude = new Set(), min = 3, near = 0.6, front = null } = {}) {
    const ranked = this.rank(message, { front }).filter((r) => !exclude.has(r.entry.id));
    const best = ranked.find((r) => r.entry.kind !== "guide")?.score || 0;
    if (best < min) return [];
    let actions = ranked.filter((r) => r.entry.kind !== "guide" && r.score >= best * near).slice(0, limit);
    // A lasting request ("from now on", "whenever it opens") is led by the entry that keeps the
    // choice, when one fits at all; the one-time change stays listed, and neither is the one best
    // fit (2026-12-07 run 160108, g.place2.*: placeWindow alone, marked best, placed it once).
    if (LASTING_REQUEST.test(String(message || "")) && actions.length && !lastingEntry(actions[0].entry)) {
      // It must fit what is asked without the lasting words too ("use dark mode from now on" is
      // not a window place).
      const core = this.rank(String(message).replace(new RegExp(LASTING_REQUEST.source, "giu"), " ").replace(LASTING_PHRASE, " "), { front, nowOnly: false });
      const coreBest = core.find((r) => r.entry.kind !== "guide")?.score || 0;
      const fits = new Set(core.filter((r) => r.score >= Math.min(coreBest * LASTING_NEAR, min)).map((r) => r.entry.id));
      const keeper = ranked.find((r) => r.entry.kind !== "guide" && r.entry.risk !== "read" && LASTING_ENTRY.test(String(r.entry.description || "")) && fits.has(r.entry.id));
      if (keeper) {
        actions = [keeper, ...actions.filter((r) => r !== keeper)].slice(0, Math.max(limit, 2));
        const guide = ranked.find((r) => r.entry.kind === "guide" && r.score >= best * near);
        return [...actions, ...(guide ? [guide] : [])].map((r) => ({ id: r.entry.id, text: this.line(r.entry) }));
      }
    }
    if (TIMED_REQUEST.test(String(message || "")) && actions.length && !takesTime(actions[0].entry)) {
      const timed = ranked.find((r) => r.entry.kind !== "guide" && takesTime(r.entry) && r.score >= best * TIMED_NEAR);
      if (timed) actions = [timed, ...actions.filter((r) => r !== timed)].slice(0, Math.max(limit, 2));
      if (timed) return actions.map((r) => ({ id: r.entry.id, text: this.line(r.entry) }));
    }
    const guide = ranked.find((r) => r.entry.kind === "guide" && r.score >= best * near);
    // A clear winner (well ahead of the next action) is marked best and keeps its whole
    // description: the cheap voice model ran "files read" for "quick look notes.txt" with Quick
    // Look as the only hint, its "reading it out is not previewing it" cut off (2026-12-06).
    const second = ranked.filter((r) => r.entry.kind !== "guide")[1]?.score || 0;
    // Somebody who asks about something hasn't asked for it: what takes away or needs an administrator stays one of several.
    const asks = QUESTION.test(String(message || "")) || ASKS_BEFORE.test(String(message || ""));
    const clear = best >= second * BEST_FIT_LEAD && !(asks && ["destructive", "privileged"].includes(actions[0]?.entry.risk));
    return [...actions, ...(guide ? [guide] : [])].map((r, i) => (i === 0 && clear && r.entry.kind !== "guide"
      ? { id: r.entry.id, text: this.line(r.entry, { full: true }), best: true }
      : { id: r.entry.id, text: this.line(r.entry) }));
  }

}
