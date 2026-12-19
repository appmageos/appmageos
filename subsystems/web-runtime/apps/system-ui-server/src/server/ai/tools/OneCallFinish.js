// For speed: finish a turn after its one model call when the call's own result already
// says everything the reply would. Measured on a test laptop trace (2026-12-07, 4,497 corpus turns):
// a quarter of turns were "one change, then a second model call to say it" (~0.83 s each), and
// that second call almost always said "I've <did it>." The reply here is built from the change's
// own result, only when it is safe to:
//   - the turn's first model call made exactly one call, and it was a local change (not outward,
//     destructive or delegated) that the method itself confirmed (verified: true or changed: true),
//     with no error, no-op, pending step, leftover or note the person should hear;
//   - the request is one plain English request (no "and"/"then", not a question): the template
//     is English, and a two-part request needs its other half done or explained;
//   - the request stands on its own: nothing in it refers back ("that", "it", "the second one",
//     "back", "same", "undo") and it is not a lasting choice ("always", "from now on"), which
//     the template cannot tell apart from a change made now;
//   - the reply says what changed in the person's terms: a setting's own short label and a value
//     they said, or a window's new state or place (the place they named). Never a bare "Done.":
//     the next turn's "same for files" has only the reply to go on;
//   - the claim check passes on the templated reply.
// Anything else returns null and the model writes the reply as before.
// 2026-12-07 run 145323: "cancel that change" got "Done, group notifications by app (theme
// follows the desktop style's choice) is set to theme."; "close the second one" and "undo that"
// got "Done."; "open the text editor on the right two thirds from now on" placed it once, "Done.".
import { claimCheck } from "./ClaimCheck.js";

/** Tools whose single confirmed change may close a turn without a second model call. */
const FINISHING_TOOLS = new Set(["os_rpc_call", "os_semantic_ui"]);
/** Profiles that talk to the person directly (a background agent's result goes to its parent). */
const FINISHING_PROFILES = new Set(["voice", "text"]);
/** Two requests in one ("open files and the calculator", "mute, then lock"). */
const SEVERAL = /\b(and|then|also|plus|after that|afterwards|as well|instead|but)\b|[,;&+]/iu;
/** A question gets an answer from the model, not a confirmation. */
const QUESTION = /\?|^\s*(what|which|who|whose|when|where|why|how|is|are|am|was|were|do|does|did|can|could|would|will|should|has|have|tell me|show me how)\b/iu;
/** Fields of a result that carry something the person should hear (relayed by the model). */
const TELL = ["note", "warning", "hint", "message", "remaining", "pending", "notice", "caveat"];
const FAILED = /"(ok|success|verified)":false|"error":|"refused":true|"denied":true|"skipped":true|"notRun":true/u;
/** A request that refers to something said or done before: the template cannot know what. */
const REFERS = /\b(it|its|it's|that|this|those|these|them|they|one|ones|same|back|again|too|undo|revert|previous|last|other|instead|before|earlier|either|both|another)\b/iu;
/** A lasting choice, not a change made now ("always open it on the left"). */
const LASTING = /\b(always|from now on|whenever|every ?time|each time|by default|next time|in future|in the future|default|anymore|any more)\b/iu;
/** A few common English words: the template is English, so the request must be too. */
const ENGLISH = new Set(("the my a an to on off up down in into of for it its this that these those me please now again back " +
  "turn set open close put show hide pin unpin make switch go mute unmute play pause stop start minimize minimise maximize " +
  "maximise restore snap move bring keep take clear copy save add remove use change undo redo lock full half left right top " +
  "bottom volume brightness window windows screen dock panel launcher menu workspace app apps settings mode light dark " +
  "night louder quieter bigger smaller next previous all everything").split(" "));

/** The method's own answer inside an os_rpc_call envelope, else the result itself. */
function innerOf(result) {
  if (result && typeof result === "object" && result.dispatched === true && result.result && typeof result.result === "object") return result.result;
  return result;
}

/** One plain English request (ASCII words, at least one common English word). */
export function plainEnglishRequest(said) {
  const text = String(said || "").trim();
  if (!text || text.length > 160) return false;
  if (/[^\x20-\x7E‘’]/u.test(text)) return false;
  if (SEVERAL.test(text) || QUESTION.test(text) || REFERS.test(text) || LASTING.test(text)) return false;
  return text.toLowerCase().split(/[^a-z']+/u).some((word) => ENGLISH.has(word));
}

/** Whether the change confirmed itself: the method said verified or changed, nothing failed. */
export function confirmedChange(toolName, result) {
  if (!result || typeof result !== "object" || result.ok === false || result.error || result.readBack?.error !== undefined) return false;
  // The envelope's own verified:false only says the dispatcher did not check; the method's answer
  // inside is what happened (ClaimCheck.recordOf).
  const inner = innerOf(result);
  if (!inner || typeof inner !== "object" || Array.isArray(inner) || FAILED.test(JSON.stringify(inner))) return false;
  if (inner.changed === false || inner.noop === true || inner.interrupted === true) return false;
  if (TELL.some((key) => typeof inner[key] === "string" && inner[key].trim())) return false;
  if (toolName === "os_semantic_ui") return result.verified === true;
  return inner.verified === true || inner.changed === true;
}

const lowerFirst = (text) => (/^[A-Z][a-z]/u.test(text) ? text[0].toLowerCase() + text.slice(1) : text);

/** A setting's own short name, as Settings shows it: no notes in brackets, no explanations. */
const HUMAN_LABEL = /^[A-Za-z][A-Za-z0-9 '-]{1,40}$/u;
const wordsOf = (text) => String(text || "").toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
/** "org.appmage.TextEditor" -> "Text Editor". */
const appName = (id) => String(id || "").split(".").pop().replace(/([a-z])([A-Z])/gu, "$1 $2");
/** A window's new state, by the action that made it. */
const WINDOW_STATE = { maximize: "is maximized", minimize: "is minimized", restore: "is restored", close: "is closed", focus: "is in front", fullscreen: "is full screen", unmaximize: "is back to its normal size", unfullscreen: "is out of full screen" };
/** A slot in words, and the words the person must have said for it. */
function slotWords(slot) {
  if (slot === "center") return { where: "in the middle of the screen", said: ["center", "centre", "middle"] };
  if (slot === "full") return { where: "filling the screen", said: ["full", "whole", "entire", "fill"] };
  const parts = slot.split("-");
  const half = parts.length === 1 && ["left", "right", "top", "bottom"].includes(slot);
  const corner = parts.length === 2 && ["top", "bottom"].includes(parts[0]) && ["left", "right"].includes(parts[1]);
  const where = half ? `on the ${slot} half` : corner ? `in the ${parts.join(" ")} corner` : `on the ${parts.join(" ").replace("center", "middle")}`;
  return { where, said: parts, all: true };
}

/**
 * The confirmation in the person's terms, or null when the result does not say it plainly: a
 * setting's label with a value they said, a level, a window's new state or place.
 * @param {object} result - the change's result (os_rpc_call envelope or the method's own)
 * @param {{ said?: string, args?: object }} context - the request, and the call's arguments
 */
export function confirmationText(result, { said = "", args = {} } = {}) {
  const inner = innerOf(result);
  const heard = new Set(wordsOf(said));
  const params = args?.params && typeof args.params === "object" ? args.params : (args || {});
  if (typeof inner?.setting === "string" && typeof inner.label === "string" && inner.observed && "value" in inner.observed) {
    const raw = inner.label.trim().replace(/[.:]+$/u, "");
    if (!HUMAN_LABEL.test(raw)) return null;
    const label = lowerFirst(raw);
    const value = inner.observed.value;
    if (value === true) return `Done, ${label} is on.`;
    if (value === false) return `Done, ${label} is off.`;
    // A value is said back only as the person said it ("16", "dark"), never an internal one.
    if (["string", "number"].includes(typeof value) && String(value).length <= 40 && wordsOf(value).length && wordsOf(value).every((w) => heard.has(w))) return `Done, ${label} is set to ${value}.`;
    return null;
  }
  if (typeof inner?.type === "string" && /^[a-z ]{2,24}$/u.test(inner.type) && Number.isFinite(inner.to)) return `Done, the ${inner.type} is at ${inner.to} now.`;
  const app = inner?.observed?.appId || inner?.app;
  if (typeof params.action === "string" && WINDOW_STATE[params.action] && typeof app === "string" && app) return `Done, ${appName(app)} ${WINDOW_STATE[params.action]}.`;
  const slot = typeof inner?.slot === "string" ? inner.slot : null;
  if (slot && typeof app === "string" && app && params.slot === slot && !params.rect) {
    const { where, said: needed, all } = slotWords(slot);
    const named = all ? needed.every((w) => heard.has(w) || (w === "center" && heard.has("middle"))) : needed.some((w) => heard.has(w));
    return named ? `Done, ${appName(app)} is ${where}.` : null;
  }
  return null;
}

/**
 * The reply that finishes this turn without another model call, or null.
 * @param {object} turn - { profile, iteration, said, wakeSource, steering, preText, activity, record, toolName, risk, result, args }
 */
export function oneCallFinish({ profile, iteration, said, wakeSource = null, steering = false, preText = "", activity = [], record = [], toolName, risk, result, args = {} } = {}) {
  if (!FINISHING_PROFILES.has(profile) || iteration !== 1 || wakeSource || steering) return null;
  if (String(preText || "").trim()) return null; // the model already said something with the call
  if (!FINISHING_TOOLS.has(toolName) || risk !== "local-write") return null;
  if (activity.filter((entry) => entry?.toolName || entry?.kind).length !== 1 || record.length !== 1) return null;
  const [step] = record;
  if (!step.change || !step.ok || step.noop || step.pending || step.remaining) return null;
  if (!plainEnglishRequest(said) || !confirmedChange(toolName, result)) return null;
  const reply = confirmationText(result, { said, args });
  if (!reply) return null;
  return claimCheck(reply, record, { said }) ? null : reply;
}
