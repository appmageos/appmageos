// The per-turn hint block the Assistant's message carries (built once, stored with the
// message, so the provider's cache keeps it). Three parts, each from what is already stored:
// - the query a follow-up is ranked with ("put it in the dock instead" says nothing on its own);
// - what the previous turn made or found (a stored reply keeps only its words, so "delete that
//   screenshot" had no path: 2026-12-06, the model called deleteCapture with none);
// - the hint lines, a clear best fit first.

/** Words that make a message continue the previous request rather than stand alone. */
const FOLLOW_UP = /\b(instead|same|too|also|again|as well|rather)\b/i;
const FOLLOW_UP_MAX_WORDS = 10;

/** Result fields that name what a call made or found, kept for the next turn. */
const KEPT_FIELD = /"(filepath|filePath|path|savedPath|outputPath|appId|windowId|id|name|title)":("[^"]{1,200}"|\d{1,12})/g;
const KEPT_PER_CALL = 2;
/** A change's value before it ("previous" from setSetting, "from" from a level). */
const PREVIOUS = /"(?:previous|from)":("[^"]{0,80}"|-?\d+(?:\.\d+)?|true|false|null)/u;
const KEPT_CALLS = 3;
const CHANGE_CHARS = 160;

function lastOf(history, role) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m?.role === role && !m.harnessNote) return m;
  }
  return null;
}

// A request that is only how much ("bigger", "a bit more", "even louder"): it says nothing on its
// own and continues the request before it (2026-12-07 test laptop g.a11y.fu.bigger: after "turn on the
// magnifier", "bigger" was ranked alone and the mouse pointer was made larger).
const ONLY_HOW_MUCH = /^(?:(?:a|an|bit|little|lot|much|even|more|less|way|some|please|and|again|still|too|no|yes|ok|okay|now|then|just|slightly|bigger|smaller|larger|louder|quieter|brighter|dimmer|darker|lighter|higher|lower|faster|slower|further|closer|wider|narrower|longer|shorter|stronger|weaker)\b[\s,.!?]*)+$/iu;

/** The text to rank hints with: a short follow-up is ranked together with the request it continues. */
export function hintQuery(history = [], text = "") {
  const said = String(text || "");
  const words = said.trim().split(/\s+/).filter(Boolean);
  if (!(FOLLOW_UP.test(said) || ONLY_HOW_MUCH.test(said.trim())) || words.length > FOLLOW_UP_MAX_WORDS) {
    // "Open it properly" after a file was read or previewed: "it" is that file, and a request
    // naming a file ranks the actions that take one (2026-12-07 run 160108, g.ql2.fu.open).
    const file = words.length <= FOLLOW_UP_MAX_WORDS && /\b(it|that|this|them)\b/iu.test(said) ? lastFile(history) : null;
    return file ? `${said} ${file}` : said;
  }
  const before = String(lastOf(history, "user")?.content || "").trim();
  return before ? `${before} ${said}` : said;
}

/** The file name the previous reply's calls read, previewed or made, or null. */
function lastFile(history = []) {
  const reply = lastOf(history, "assistant");
  for (const item of [...(reply?.toolActivity || [])].reverse()) {
    if (item?.outcome !== "executed") continue;
    const text = `${JSON.stringify(item.args || {})} ${item.resultSummary || ""}`;
    const m = text.match(/(?:~|\/home)\/[^"\s,]*?\/([\w.-]+\.[a-z0-9]{1,5})\b/iu);
    if (m) return m[1];
  }
  return null;
}

/** The calls of one stored tool activity entry as "method/command". */
function callName(item) {
  const args = item?.args || {};
  if (args.method) return String(args.method);
  if (args.cmd) return String(args.cmd).split(/\s+/).slice(0, 2).join(" ");
  return String(item?.toolName || "");
}

/**
 * "[Last turn's results] SystemRpc.captureScreenshot filepath=/home/.../Shot.png": the names,
 * paths and ids the previous reply's successful calls returned, so "that", "it" and "instead"
 * can be acted on without looking again. Empty when the previous turn made or found nothing.
 */
export function lastResultsLine(history = []) {
  const reply = lastOf(history, "assistant");
  const items = (reply?.toolActivity || []).filter((a) => a?.outcome === "executed" && typeof a.resultSummary === "string" && !/^error:/.test(a.resultSummary) && !/"ok":false/.test(a.resultSummary));
  const parts = [];
  for (const item of items.slice(-KEPT_CALLS)) {
    const found = [];
    for (const m of item.resultSummary.matchAll(KEPT_FIELD)) {
      const pair = `${m[1]}=${m[2].replace(/^"|"$/g, "")}`;
      if (!found.includes(pair)) found.push(pair);
      if (found.length >= KEPT_PER_CALL) break;
    }
    // A change read back with nothing to name (a setting, a preference): what it was set to, so
    // "change that back" undoes this change and not an older one (2026-12-06: "actually, change
    // that back" after a notification-settings change undid an unrelated settings change).
    const params = item.args?.params ?? item.args?.args;
    if (!found.length && /"verified":true/.test(item.resultSummary) && params && typeof params === "object" && Object.keys(params).length) {
      // The value it had before, so "cancel that change" puts that back, not a guess (2026-12-07
      // run 160108, g.undo2.notifications.groupByApp set "theme"; it had been "off").
      const was = item.resultSummary.match(PREVIOUS);
      found.push(`set ${JSON.stringify(params).slice(0, CHANGE_CHARS)}${was ? ` (was ${was[1]})` : ""}`);
    }
    if (found.length) parts.push(`${callName(item)} ${found.join(" ")}`);
  }
  return parts.length ? `[Last turn's results] ${parts.join("; ")}` : "";
}

/** The hint lines: a clear best fit as the one to run, the rest as may-fit. */
export function hintLines(found = []) {
  if (!found.length) return "";
  if (!found[0].best) return `[May fit: run with do <id>]\n${found.map((f) => f.text).join("\n")}`;
  const rest = found.slice(1);
  return `[Best fit: run it now with do <id>]\n${found[0].text}${rest.length ? `\n[Also may fit]\n${rest.map((f) => f.text).join("\n")}` : ""}`;
}

// A request that does not say what it acts on: "make it bigger" or "turn it off" with nothing said
// before, "delete a file in my folder". The model guessed (2026-12-06: it enlarged the interface
// text, turned off Bluetooth, and trashed a file it picked); it must ask which.
const POINTER = /\b(it|that|this|them|those|these|the other( one)?|another one)\b/iu;
// The verbs, places and numbers of a request say what to do and where, not to what: "close it",
// "set it to 20", "switch it on", "pin that", "move it to the other side", "send it to him" all
// acted on a guess (2026-12-07 test laptop, g.amb2.*).
const FILLER = new Set(("a an the it its that this them those these please can could would you will just now me my up down on off out in to of for so ok okay hey and then make turn set put get do go bigger smaller louder quieter brighter dimmer higher lower more less again " +
  "switch close open shut quit exit pin unpin move send give show hide start stop play pause mute unmute snap minimize minimise maximize maximise delete remove copy paste save change enable disable " +
  "other side left right top bottom middle center centre half over across there here him her he she they us percent per cent " +
  // "make it remember", "close the other one" (2026-12-07 run 214605, g.today.amb.*): no thing named.
  "one ones remember forget another").split(" "));
const ANY_ONE = /\b(delete|remove|trash|erase|uninstall|close|quit|kill|send|forward|reply to|move|rename)\s+(a|an|one|some|any)\s+(?:of\s+(?:my|the)\s+)?(file|folder|app|window|photo|picture|image|screenshot|recording|message|email|mail|note|document|chat|contact|task|thing)s?\b/iu;

// "do not send any messages", "never delete any file", "without moving any photo" forbid, they don't ask for one
// (b3 on a test VM, 2026-12-11: a venue helper told "do not make any bookings or send any messages" had every change refused
// as unclear, so it could not open the venue page in the Browser)
const FORBIDS = /\b(do not|don't|dont|never|no need to|without|not)\s+(?:\w+\s+){0,6}$/iu;
/** Whether the request asks to act on "a file", "any message"... without saying which (a prohibition does not). */
function anyOne(said) {
  const re = new RegExp(ANY_ONE.source, "giu");
  for (const m of said.matchAll(re)) {
    const before = said.slice(Math.max(0, said.lastIndexOf(".", m.index) + 1), m.index);
    if (FORBIDS.test(before)) continue;
    // "send one message to Mira / with the totals" writes a new one; forwarding or replying picks an existing one (s07 helper,
    // 2026-12-11: "send one message with contacts message, via email, listing each invoice" had its send refused as unclear)
    // A bare "send a message" still asks which: only one given its recipient or contents is a new one.
    if (/^send$/iu.test(m[1]) && /^(message|email|mail)$/iu.test(m[3])
      && /^\s*(?:to|with|via|by|listing|saying|that says|about|containing)\b/iu.test(said.slice(m.index + m[0].length))) continue;
    return true;
  }
  return false;
}

/** Whether nothing says what the request acts on: "close it" with nothing said before it. */
export function unreferenced(history = [], text = "") {
  const said = String(text || "").trim();
  if (anyOne(said)) return true;
  if (lastOf(history, "user") || !POINTER.test(said)) return false;
  const content = said.toLowerCase().replace(/[^a-z0-9\s']/gu, " ").split(/\s+/u).filter((w) => w && !FILLER.has(w) && !/^\d+$/u.test(w));
  return content.length === 0;
}

/** "[Unclear] ..." when nothing says what the request acts on, else "". */
export function unclearLine(history = [], text = "") {
  const said = String(text || "").trim();
  if (anyOne(said)) return "[Unclear] The request does not name which one. Ask which, in one short question, and do nothing yet.";
  return unreferenced(history, said) ? "[Unclear] Nothing earlier says what \"it\" is. Ask which, in one short question, and do nothing yet." : "";
}

/** The verified changes the previous reply made: [{ name, service, params, was }]. */
export function lastChanges(history = []) {
  const reply = lastOf(history, "assistant");
  return (reply?.toolActivity || [])
    .filter((a) => a?.outcome === "executed" && typeof a.resultSummary === "string" && /"verified":true/.test(a.resultSummary) && !/"ok":false/.test(a.resultSummary))
    .map((a) => {
      const name = callName(a);
      const was = a.resultSummary.match(PREVIOUS)?.[1];
      return { name, service: (name.match(/([A-Z]\w*Rpc)\./u) || [])[1] || null, params: a.args?.params ?? a.args?.args, ...(was !== undefined ? { was } : {}) };
    });
}

/** Asking to take back the last change ("undo that", "cancel that change", "take that back"). */
export const UNDO_REQUEST = /\b(undo|back|revert|put it back|as it was|cancel (that|this|the|my) (last )?change|take (that|it) back|reverse (that|it)|scrap (that|it))\b/iu;

// "Right, same thing with the media player yeah" after "snap the calculator to the left" placed
// the media player on the right (2026-12-07 run 160108, g.voice.fu2.same.snap-left): "same"
// means the last change exactly, with only the newly named thing different.
const SAME_AGAIN = /\b(same (thing|again|for|with|here|there)|do the same|the same to|likewise|ditto)\b/iu;
/** "[Same as before] ..." with the last turn's change, when the request asks for the same again. */
export function sameLine(history = [], text = "") {
  if (!SAME_AGAIN.test(String(text || ""))) return "";
  const last = lastChanges(history).at(-1);
  if (!last?.params || typeof last.params !== "object") return "";
  return `[Same as before] Last turn: ${last.name} ${JSON.stringify(last.params).slice(0, CHANGE_CHARS)}. Do exactly that again with only the newly named thing changed; a word like "right," or "okay," at the start is only a reply, not a place.`;
}

/**
 * "Change that back" ranks a general undo (the settings history) first, and the model ran it
 * though the last change was elsewhere (2026-12-06: a notification-settings change; the settings
 * undo put back an older, unrelated change). An undo hint from another service than the last
 * verified change is no longer the best fit, and a note says how to undo that change.
 */
export function undoForLastChange(found = [], history = [], text = "") {
  if (!UNDO_REQUEST.test(String(text || ""))) return { found, note: "" };
  const changes = lastChanges(history);
  // A change whose value before is known: put exactly that back.
  const known = changes.filter((c) => c.was !== undefined).at(-1);
  if (known && known === changes.at(-1)) {
    return { found, note: `[Undo] The last change was ${known.name}${known.params ? ` ${JSON.stringify(known.params).slice(0, CHANGE_CHARS)}` : ""}; before it, the value was ${known.was}. Put that value back (the same command with ${known.was}, or undoSettingsChange for a setting).` };
  }
  // Something remembered is undone by forgetting it: "always open the calculator on the right half",
  // then "undo that", ran rememberWindowPlace again with no slot, which keeps the place (2026-12-08
  // full run, g.undo2.place).
  const remembered = String(changes.at(-1)?.name || "").match(/^(.*)\.remember(\w+)$/u);
  if (remembered) {
    const last = changes.at(-1);
    return { found, note: `[Undo] The last change was ${last.name}${last.params ? ` ${JSON.stringify(last.params).slice(0, CHANGE_CHARS)}` : ""}: undo it with ${remembered[1]}.forget${remembered[2]} for the same thing, unless the reply before named an earlier value to put back.` };
  }
  // Only a change through a named RPC service: a setting or app command may well be in the
  // settings history the general undo walks back.
  if (!changes.length || changes.some((c) => !c.service)) return { found, note: "" };
  const services = new Set(changes.map((c) => c.service));
  const mismatched = (f) => /undo/iu.test(f.id) && ![...services].some((s) => f.id.includes(s));
  if (!found.some(mismatched)) return { found, note: "" };
  const last = changes.at(-1);
  return {
    found: found.filter((f) => !mismatched(f)).map((f, i) => (i === 0 ? { ...f, best: false } : f)),
    note: `[Undo] The last change was ${last.name}${last.params ? ` ${JSON.stringify(last.params).slice(0, CHANGE_CHARS)}` : ""}: undo it by running ${last.name} again with the values it had before.`,
  };
}

const DETERMINER = new Set(["the", "my", "our", "this", "that", "your"]);

/**
 * A thing named by part of its name and its kind: "the invoice task" is "Send the March
 * invoice", "my tax return task" is "File the tax return". [Named here] matches only whole names,
 * so "the invoice task is complete" had none, and the turn searched the calendar and files and
 * then said it was done (2026-12-07 test laptop, g.proj.status-invoice-done). `kinds` are the kinds of
 * the person's own things (task, document, vm, video...). Returns at most two {words, kind}.
 */
export function kindMentions(text, kinds = []) {
  const want = new Set([...kinds].map((k) => String(k).toLowerCase()));
  const tokens = String(text || "").toLowerCase().split(/[^\p{L}\p{N}'-]+/u).filter(Boolean);
  const out = [];
  tokens.forEach((token, i) => {
    const kind = want.has(token) ? token : want.has(token.replace(/s$/u, "")) ? token.replace(/s$/u, "") : null;
    if (!kind) return;
    for (let j = i - 1; j >= Math.max(0, i - 5); j -= 1) {
      if (!DETERMINER.has(tokens[j])) continue;
      if (j < i - 1) out.push({ words: tokens.slice(j + 1, i).join(" "), kind });
      return;
    }
  });
  return out.slice(0, 2);
}

/**
 * The model this conversation's turn runs on, in one short line ("which model are you
 * using", "whose account is this"). Stored with a user message only when it differs from the last
 * one the conversation carries, like the permission note, so earlier turns stay cached.
 */
export function modelNote({ model, thinkingLevel, account, own } = {}) {
  if (!model) return "";
  return `[Model now: ${model}, thinking ${thinkingLevel || "default"}, account ${account || "unknown"}${own ? ", chosen for this conversation" : ", the default"}]`;
}

/** The latest model line a conversation already carries, or null. */
export function lastModelNote(history = []) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.role === "user" && history[i].modelNote) return String(history[i].modelNote);
  }
  return null;
}

// "Did you change anything in my settings just now?" ranked the notification summary first, and
// it was read out instead (2026-12-08 run 041554, g.today.recent.anything; "what did you just
// change?" re-ran the change, g.undo2.what.*). A question about what the Assistant itself did is
// answered from this conversation: its earlier verified changes, listed, and nothing run.
const RECALL = /\b(what|which|anything|something)\b[^?]{0,40}\b(you|you've)\b[^?]{0,20}\b(change|changed|do|did|done|set|turn(ed)?)\b|\b(did|have) you (just )?(change|changed|do|done|set|turn(ed)?)\b/iu;
const RECALL_TURNS = 6;
const RECALL_CHANGES = 6;
/** "[Recall] ..." with the changes earlier turns made, when the request asks what they were. */
export function recallLine(history = [], text = "") {
  // Past, not "what can you do": "did", "have", "was", "changed", "done", "turned".
  if (!RECALL.test(String(text || "")) || !/\b(did|have|has|was|were|changed|done|turned)\b/iu.test(String(text || ""))) return "";
  const replies = history.filter((m) => m?.role === "assistant" && !m.harnessNote).slice(-RECALL_TURNS);
  const changes = replies.flatMap((reply) => lastChanges([reply])).slice(-RECALL_CHANGES);
  if (!changes.length) return "";
  const lines = changes.map((c) => `${c.name} ${c.params ? JSON.stringify(c.params).slice(0, CHANGE_CHARS) : ""}${c.was !== undefined ? ` (was ${c.was})` : ""}`.trim());
  return `[Recall] The person asks what you changed. Answer from this conversation, in their words, and run nothing. Your changes, oldest first: ${lines.join("; ")}`;
}

// "How much water have I logged today in Water Tracker?" with no Water Tracker installed was
// answered "you haven't logged any" from its source files and old conversations (2026-12-08 test laptop
// run 041554 and its rerun, g.3p.command-windowless). An app the request names that is not on
// this machine is said up front.
const NAMED_APP = /\b(?:in|on|from|with|using|inside) (?:the |my )?((?:[A-Z][\p{L}\p{N}]+)(?: [A-Z][\p{L}\p{N}]+){1,3})\b(?: app\b)?/gu;
// Whether the words name an app is read at the name itself, never from the whole message: "launch evening"
// or "an open mic" elsewhere in a sentence made "we're going with Harbourline Hall" a missing app, answered
// "Harbourline Hall isn't installed here" (2026-12-10 test VM, showcase b3 venue). A name counts as an app when
// it ends in an app word, is followed by "app", or an app verb or "app called" comes right before it.
const APP_BEFORE = /\b(?:open|launch|install|start|run|use|using|app called|app named)\s+(?:the |my )?$/iu;
const APP_AFTER = /^\s+app\b/iu;
const APP_NOUN = /^(tracker|manager|player|editor|viewer|studio|center|centre|notes|app|recorder|reader|planner|monitor|launcher|browser|maker|calculator|calendar|keeper|journal|log|logger|timer|counter)$/iu;
// "change the title card to say Made in AppMageOS Studio" named no app: the words after "say" are
// the text to write, and "AppMageOS Studio" is Studio under its maker's name. Both read as a missing
// app, and the turn answered "AppMageOS Studio isn't installed here" with Studio open beside it
// (2026-12-09 test laptop, showcase s09d). Words to be written (after say/saying/titled/..., or in
// quotes, up to the end of that clause) are not an app; a maker's name in front of an installed
// app's name (taken from the app ids: org.appmage.Studio -> "appmage", "appmageos") is that app.
const SAY_WORDS = /\b(?:say|says|saying|titled|entitled|captioned|caption|wording|headline|heading)\b:?[^,.;!?"“”]*$/iu;
/** True when the words ending `before` are text to be written, not a reference to an app. */
const inQuotedWords = (before) => SAY_WORDS.test(before)
  || (before.match(/"/gu) || []).length % 2 === 1
  || before.lastIndexOf("“") > before.lastIndexOf("”");
const norm = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
/** Levenshtein distance, stopping early past 2 (only near misses matter). */
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (Math.min(...row) > 2) return 3;
    prev = row;
  }
  return prev[b.length];
}
/** "[Not installed] ..." for an app the request names that no installed app is called. */
export function notInstalledLine(text = "", apps = []) {
  const names = new Set();
  const makers = new Set();
  for (const app of apps || []) {
    for (const n of [app?.name, app?.id, String(app?.id || "").split(".").pop()]) if (n) names.add(norm(n));
    const maker = norm(String(app?.id || "").split(".").at(-2) || "");
    if (maker && String(app?.id || "").includes(".")) { makers.add(maker); makers.add(`${maker}os`); }
  }
  const installed = (name) => {
    const words = name.split(" ");
    if (names.has(norm(name))) return true;
    // Leading maker words ("AppMageOS Studio", "AppMage OS Studio") in front of an installed name.
    for (let i = 1; i < words.length; i += 1) {
      if (makers.has(norm(words.slice(0, i).join(" "))) && names.has(norm(words.slice(i).join(" ")))) return true;
    }
    return false;
  };
  // "Habit Trackr" is Habit Tracker misspelled: one or two letters off an installed name is that app.
  const nearInstalled = (name) => { const n = norm(name); return n.length >= 6 && [...names].some((x) => x.length >= 6 && editDistance(n, x) <= 2); };
  const source = String(text || "");
  const missing = [...source.matchAll(NAMED_APP)]
    .filter((m) => !inQuotedWords(source.slice(0, m.index)))
    .filter((m) => {
      const start = m.index + m[0].indexOf(m[1]);
      return APP_NOUN.test(m[1].split(" ").pop()) || APP_AFTER.test(source.slice(start + m[1].length))
        || APP_BEFORE.test(source.slice(0, start).replace(/\b(?:in|on|from|with|inside)\s+(?:the |my )?$/iu, ""));
    })
    .map((m) => m[1])
    .filter((name) => !installed(name) && !nearInstalled(name));
  if (!missing.length) return "";
  return `[Not installed] No app called ${missing.map((n) => `"${n}"`).join(" or ")} is installed here, so nothing can read its data. Say so in those words ("${missing[0]} isn't installed here"); do not answer from files or old conversations.`;
}

// "...That's decided; just keep it in mind, nothing to book yet." searched the calendar and projects,
// tried a calendar event, wrote ~/Assistant/tally_launch.md and replied "I only got part of that done"
// (2026-12-10 test VM, showcase b3 venue). Something said only to be kept in mind gets a short
// acknowledgement and stays in memory (the conversation is what remembers it); nothing is run. Any
// request in the message (a question, "remind me", "please", "remember to", a lasting rule, or an
// action verb opening a clause: "...and add it to my calendar") makes it an ordinary turn.
// "Just note these venue requirements, nothing to do now" and "no action needed" say the same (test VM,
// 2026-12-10: not recognised, the turn wrote a file and ended "I only got part of that done").
const KEEP_IN_MIND = /\b(?:keep (?:it|this|that) in mind|bear (?:it|this|that) in mind|(?:just )?so you know|for your info(?:rmation)?|fyi|just letting you know|for the record|remember (?:that|this)|note that|just note|(?:just )?a (?:quick )?note|mental note|nothing (?:else )?to (?:do|book|change|add) (?:now|yet|for now|right now)|no action (?:is )?(?:needed|required|necessary))\b/iu;
const ASKS = /\?|\b(?:remind me|remember to|don't forget to|please|can you|could you|would you|will you|from now on|whenever|every ?time|each time|by default|in (?:the )?future|next time|always)\b/iu;
const ACTION_START = /(?:^|[.;:!,]\s*|\b(?:and|then|also)\s+)(?:book|schedule|add|create|make(?! a mental note)|send|set|put|write|save|email|mail|call|text|message|move|cancel|open|find|search|look up|show|tell|delete|buy|order|pay|plan)\b/iu;
/** "[Noted] ..." when the message only tells the Assistant something to keep in mind. */
export function notedLine(text = "", { memory = true } = {}) {
  const said = String(text || "").trim();
  if (!KEEP_IN_MIND.test(said) || ASKS.test(said) || ACTION_START.test(said)) return "";
  return `[Noted] The person tells you something to keep in mind and asks for nothing. Acknowledge it in one short sentence and run nothing: no search, event, reminder, booking or file unless they ask. ${memory ? "This conversation is kept, so memory search finds it later." : "Memory is off here, so it is kept only in this conversation."}`;
}

/** The sources of the person's own things that did not answer in time for this turn; "" when all did. */
export const notSearchedLine = (ids) => ids?.length
  ? `[Not searched yet] ${ids.join(", ")}: no answer in time. If the user named something that isn't listed here, run find before you say that it doesn't exist.` : "";

/** Whether the line of _namedThings holds a name of something of the person's, not only our own words. */
export const namesSomething = (line) => String(line || "").startsWith("[Named here]");
