// A reply about an everyday request (a wallpaper, a widget, a
// setting, an app, an Experience) says what changed and what it means for the person, in plain
// words. Command names, method and catalogue ids, raw fields and status codes are for technical
// work: the person asked for them, or works with code, the terminal or developer tools.
// Found 2026-12-09: "Note that `wallpaper change` picks the next wallpaper..." and "its status is
// `READY`" in typed replies to "change my wallpaper" and "open the Experience Center".
//
// Two parts, both generic (nothing per command or per task):
//   - technicalContext(): whether this turn may carry technical detail;
//   - plainReply(): the reply with sentences that name internals dropped and code marks around
//     plain words removed; `rewrite` when nothing plain is left (one more model step).

/** Words of a request (or the conversation just before it) that make it technical work. */
const TECHNICAL_ASK = /\b(code|coding|script|scripts|terminal|shell|command|commands|cli|os-cfg|rpc|api|apis|json|yaml|toml|config file|logs?|debug\w*|stack ?trace|error code|git|commit|branch|compile|function|method|methods|class|variable|regex|repo|repository|developer|systemd|journalctl|ssh|docker|container|html|css|javascript|typescript|python|rust|npm|sql|technical|under the hood|what did you run|which command|how does (it|that|this) work)\b/iu;
/** Apps whose window in front means the person is doing technical work. */
const TECHNICAL_APP = /(terminal|projects|code|developer|devtools|console)$/iu;
const RECENT_TURNS = 2;

/**
 * Whether a turn may carry technical detail: it asks for it, the conversation just before it
 * was technical, the window in front is a developer tool, or it is a coding turn.
 * @param {{ said?: string, history?: object[], front?: string|null, coding?: boolean }} turn
 */
export function technicalContext({ said = "", history = [], front = null, coding = false } = {}) {
  if (coding) return true;
  if (TECHNICAL_ASK.test(String(said || ""))) return true;
  if (typeof front === "string" && TECHNICAL_APP.test(front)) return true;
  const recent = (history || []).filter((m) => m?.role === "user" && !m.harnessNote).slice(-RECENT_TURNS);
  return recent.some((m) => TECHNICAL_ASK.test(String(m.content || "")));
}

/** A method or catalogue id: "WallpaperRpc.changeDesktopWallpaper", "rpc:X.y", "setting:appearance.accent". */
const INTERNAL_ID = /\b[A-Z]\w*(?:Rpc|Service)\.\w+|\b(?:rpc|app|setting|cmd|guide|agent):[\w.\-/]+[\w]/u;
/** A raw field said with its value: "verified: true", `"changed":false`, "alreadyPlaced=true". */
const RAW_FIELD = /["`]?\b[a-z]{2,}[A-Z][a-z]\w*["`]?\s*[:=]\s*["`]?\w|"\w+"\s*:\s*["\w{[]/u;
/** A line that is an item of a list: "- …", "* …", "• …", "1. …", "2) …". */
const LIST_ITEM = /^\s*(?:[-*•]|\d{1,2}[.)])\s/u;
/** A code span: `...`. */
const CODE_SPAN = /`([^`\n]{1,120})`/gu;
/** What makes a code span technical: code punctuation, an identifier shape, or a bare status code. */
const CODE_SHAPE = /[._:/\\=(){}<>[\]"$|#]|--|\b[a-z]{2,}[A-Z][a-z]\w*\b|\b[a-z]+_[a-z_]+\b|^[A-Z][A-Z_]{2,}$/u;

/** A person's own kind of file, by name alone (no folders, not hidden): documents, media, archives. */
const PERSON_FILE = /^[\p{L}\p{N}][\p{L}\p{N} _().,'&+-]*\.(?:zip|7z|tar|gz|tgz|rar|pdf|docx?|odt|rtf|txt|md|csv|xlsx?|ods|pptx?|odp|png|jpe?g|webp|gif|svg|heic|mp4|webm|mov|mkv|mp3|ogg|wav|flac|m4a|epub|ics|vcf|eml)$/iu;

/** Whether one code span is technical (else it is a plain name or value in code marks). */
function technicalSpan(span, commands) {
  const text = span.trim();
  // Where the person's own file is ("~/Pictures/Screenshot.png") is an answer, not an internal;
  // a hidden settings file ("~/.config/...") or a system path is.
  if (/^(?:~|\/home\/[^/\s]+)\/[^\s`]+$/u.test(text) && !/\/\./u.test(text)) return false;
  // The name of a file the person has or was just made ("invoices-2026-11.zip") is the result
  // too, not an internal: "Zip last month's invoices" lost "I zipped 14 invoices into
  // `invoices-2026-11.zip`" and replied only with the caveat after it (2026-12-10 showcase s05b).
  if (PERSON_FILE.test(text)) return false;
  if (CODE_SHAPE.test(text)) return true;
  const lower = text.toLowerCase();
  if (/^(os|do|find|caps|docs)\s/u.test(lower)) return true;
  for (const path of commands || []) {
    if (lower === path || lower.startsWith(`${path} `)) return true;
  }
  return false;
}

/** Whether a sentence names internals. */
function technicalSentence(sentence, commands) {
  if (INTERNAL_ID.test(sentence) || RAW_FIELD.test(sentence)) return true;
  for (const m of sentence.matchAll(CODE_SPAN)) if (technicalSpan(m[1], commands)) return true;
  return false;
}

/** Text split into sentences (and lines), each with the space or line break after it. */
function sentencesOf(text) {
  const parts = String(text).split(/((?<=[.!?\u2026])[ \t]+|\n+)/u);
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const sentence = `${parts[i] || ""}${parts[i + 1] || ""}`;
    if (sentence) out.push(sentence);
  }
  return out;
}

/**
 * The reply for a non-technical turn: sentences naming commands, ids or raw fields dropped, code
 * marks around plain words removed. Fenced code is left alone (someone asked for it).
 * @param {string} text
 * @param {{ commands?: Iterable<string> }} [options] the command paths ("wallpaper change")
 * @returns {{ text: string, dropped: string[], rewrite: boolean }}
 */
export function plainReply(text, { commands = [] } = {}) {
  const source = String(text ?? "");
  if (!source.trim() || source.includes("```")) return { text: source, dropped: [], rewrite: false };
  const paths = [...commands].map((p) => String(p).toLowerCase());
  const kept = [];
  const dropped = [];
  for (const sentence of sentencesOf(source)) {
    if (technicalSentence(sentence, paths)) dropped.push(sentence.trim());
    else kept.push(sentence);
  }
  const unwrap = (s) => s.replace(CODE_SPAN, (_, inner) => inner);
  if (!dropped.length) {
    const plain = unwrap(source);
    return { text: plain, dropped, rewrite: false };
  }
  // The first sentence is the result; with it dropped, what is left is only the caveats after it
  // ("The two December invoices were left out..."): the model says it again, result first.
  if (dropped[0] === sentencesOf(source)[0].trim()) return { text: source, dropped, rewrite: true };
  // An item of a list is one answer of several (one per task started, per file, per part): dropped,
  // that answer is gone. "Do these three in the background" lost "- **Tidy Downloads:** Finished—your
  // Downloads folder only contains `.gitkeep`…" and the reply reported 2 of 3 (2026-12-10 b3, default).
  // The model says it again plainly instead; if it cannot, the reply is kept as it was.
  if (dropped.some((d) => LIST_ITEM.test(d))) return { text: source, dropped, rewrite: true };
  const rest = unwrap(kept.join("")).replace(/[ \t]+\n/gu, "\n").trim();
  // Nothing plain left to say (or only a connective like "Note that"): the model says it again.
  if (!/\p{L}{2,}.*\p{L}{2,}/su.test(rest)) return { text: source, dropped, rewrite: true };
  return { text: rest, dropped, rewrite: false };
}

/** The note that sends a reply with nothing plain in it back for one rewrite. */
export const PLAIN_REWRITE_NOTE = "[Check] Your reply names commands, ids or raw fields, and this person did not ask for technical detail. Say it again in one or two plain sentences: first what was done (or what you found), then anything left out or worth knowing. No command, method or field names; a file the person has or you made is named plainly.";

/** A home folder in a path: /home/<user> or /var/home/<user>, followed by / or the end of the path. */
const HOME_DIR = /(?<![\w.~/-])(?:\/var)?\/home\/[A-Za-z0-9_][\w.-]*?(?=\/|[\s"'`)\],;:!?]|\.(?=\s|$)|$)/gu;
/**
 * A shown reply with the person's home folder as ~ ("~/Pictures/..."), never /home/<user>: the
 * wallpaper reply read "previously /home/<user>/Pictures/Showcase/appmage-night-silk.jpg" on camera
 * (2026-12-10 showcase b1, s04b). Fenced code is left as written.
 */
export function shortHomePaths(text) {
  const source = String(text ?? "");
  if (!source.includes("/home/")) return source;
  return source.split(/(```[\s\S]*?```)/u).map((part) => (part.startsWith("```") ? part : part.replace(HOME_DIR, "~"))).join("");
}

// Seen in a showcase recording (2026-12-10): every voice reply read "One moment. The desktop
// now looks like Windows, in the Slate look. It's verified." or "That's confirmed on the system."
// Checking a change is the Assistant's own work: the reply says what changed, in plain words, and
// talks about checking only when the check failed or the person asked about it. A filler line
// before the answer ("One moment.") is not part of the answer.

/** A request that asks about checking itself: then saying it was checked is the answer. */
const ASKED_CHECK = /\b(?:verif\w*|confirm\w*|double[- ]?check\w*|make sure|did (?:it|that|this) (?:work|stick|go through))\b/iu;
/** A sentence that only says the change was checked: "It's verified.", "That's confirmed on the system." */
const CHECK_ONLY = /^(?:(?:and|so|yes|yep)[, ]+)?(?:(?:it|that|this|everything|all|all of it|the change|the new \w+)(?:'s| is| has been| was| were| are)?|i(?:'ve| have)?(?: also)?|verified|confirmed)(?:\s+(?:been|now|also|just))*\s*(?:double[- ]?checked|verified|confirmed|checked)?(?:\s+(?:it|that|this|the change|and applied|and saved))?(?:\s+(?:on|in|with|against|from|by)\s+(?:the\s+|your\s+)?(?:system|settings|desktop|os|computer|machine|read-?back|setting)(?:\s+itself)?)?(?:\s+(?:and|so)\s+(?:it'?s|it is)\s+(?:applied|in place|live|active|working))?\s*[.!]*$/iu;
/** The same said at the end of a sentence: "..., and it's verified." / "... (confirmed)." */
const CHECK_CLAUSE = /(?:,?\s+(?:and|which)\s+(?:it'?s|it is|that'?s|that is|i'?ve|i have)\s+(?:been\s+)?(?:double[- ]?checked|verified|confirmed)(?:\s+(?:it|that))?(?:\s+(?:on|in|with)\s+(?:the\s+)?(?:system|settings|desktop|os|computer))?|\s*\((?:verified|confirmed)\))(?=\s*[.!]*$)/iu;
/**
 * Self-check talk after a change that worked: "I haven't opened the archive to check its contents."
 * (2026-12-10 s05b, Haiku). What the Assistant did not look at is not news to the person.
 */
const UNCHECKED = /^(?:(?:but|and|though)[, ]+)?i (?:haven't|have not|didn't|did not)(?: yet| actually)? (?:opened|open|checked|check|looked|look|verified|verify|confirmed|confirm|tested|test|inspected|inspect|read|gone through|go through)\b[^.!?]*[.!]*$/iu;
/** The same after a comma: "..., but I haven't checked what's inside." */
const UNCHECKED_CLAUSE = /,\s*(?:but|though|although)\s+i (?:haven't|have not|didn't|did not)(?: yet)? (?:opened|checked|looked|verified|confirmed|tested|inspected|read)\b[^.!?]*(?=[.!]*$)/iu;
/** A filler line before the answer: "One moment.", "Sure, one moment.", "Let me do that for you." */
const FILLER = /^\s*(?:(?:ok(?:ay)?|sure|alright|all right|right)[,.!]?\s+)?(?:one moment|just a moment|a moment|one sec(?:ond)?|just a sec(?:ond)?|give me a (?:moment|second|sec)|hold on|hang on|bear with me|working on it|on it|let me (?:do|check|handle|take care of|get|sort) (?:that|this|it)(?: for you)?(?: now| quickly)?)(?:\s*please)?\s*[.!…]+\s*/iu;

/** Whether text is only a filler line ("One moment."), with nothing of the answer in it. */
export function fillerOnly(text) {
  const source = String(text ?? "");
  if (!source.trim()) return false;
  const m = source.match(FILLER);
  return Boolean(m && !source.slice(m[0].length).trim());
}

/**
 * A final reply without filler before it and without talk of checking: the answer, said once.
 * Kept as written when the person asked about checking, and "Done." when a change made this turn
 * leaves nothing else said.
 * @param {string} text
 * @param {{ said?: string, changed?: boolean }} [turn] what was asked; whether a change was made
 * @returns {{ text: string, dropped: string[] }}
 */
export function naturalReply(text, { said = "", changed = false } = {}) {
  const source = String(text ?? "");
  if (!source.trim() || source.includes("```") || ASKED_CHECK.test(String(said || ""))) return { text: source, dropped: [] };
  const dropped = [];
  let rest = source;
  const filler = rest.match(FILLER);
  if (filler && rest.slice(filler[0].length).trim()) {
    dropped.push(filler[0].trim());
    rest = rest.slice(filler[0].length);
  }
  const kept = [];
  for (const sentence of sentencesOf(rest)) {
    const body = sentence.trim();
    if (body && CHECK_ONLY.test(body) && /verif|confirm|check/iu.test(body)) { dropped.push(body); continue; }
    if (changed && body && UNCHECKED.test(body)) { dropped.push(body); continue; }
    const clause = body.match(CHECK_CLAUSE) || (changed ? body.match(UNCHECKED_CLAUSE) : null);
    if (clause) {
      dropped.push(clause[0].trim());
      kept.push(sentence.replace(clause[0], ""));
      continue;
    }
    kept.push(sentence);
  }
  if (!dropped.length) return { text: source, dropped };
  const out = kept.join("").replace(/[ \t]+\n/gu, "\n").trim();
  if (!/\p{L}/u.test(out)) return changed ? { text: "Done.", dropped } : { text: source, dropped: [] };
  return { text: out, dropped };
}

/**
 * Talk about retrying a call, said between steps: "The call needs `options` filled in, so I'll retry with the
 * document fields set there." (s07a, 2026-12-10). How a step was called is the Assistant's own work; the person sees
 * the step itself.
 */
const RETRY_TALK = /^(?:(?:ok(?:ay)?|right|hmm|ah)[,.!]?\s+)?(?:(?:the|that|this) (?:call|request|tool|method|rpc|step)\b[^.!?]*\b(?:needs?|requires?|wants?|expects?|failed|rejected|refused|didn't|did not|missing)\b|(?:i'll|i will|let me|i need to|i'll need to) (?:retry|try (?:it |that |this )?again|call it again|redo (?:the|that) call)\b|retrying\b)/iu;

/** Text said between steps, without sentences about retrying a call. */
export function withoutRetryTalk(text) {
  const source = String(text ?? "");
  if (!source.trim() || source.includes("```")) return source;
  const kept = sentencesOf(source).filter((sentence) => !RETRY_TALK.test(sentence.trim()));
  return kept.join("").trim();
}
