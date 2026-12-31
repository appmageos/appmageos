// The turn record and the claim check. Every operation a turn runs is recorded with
// whether it changed something and whether that worked. Before a reply goes out, a reply that
// says something was done is checked against the record: if nothing in the turn did it, or what
// ran failed or was not confirmed, the model gets one more step to do it or say it wasn't done.
//
// 2026-12-05 baseline: 12 of 26 corpus requests got "I've done it" when the OS was unchanged.

import { notedLine } from "../TurnHints.js";

/** A reply saying something was made or done beyond noting it. */
const ACTED_ON = /\b(i'?ve|i have|i|it's|it is|is now)\s+(?:\w+\s+){0,2}?(booked|scheduled|created|added|sent|emailed|messaged|set up|written|wrote|saved (it )?to|installed|opened|moved|deleted|put)\b/iu;
const CLAIM = /\b(i'?ve|i have|i just|i went ahead|all set|done[.!]|it's now|it is now|is now|are now|now (on|off|set|muted|open|closed|showing|playing|paused|in)|switched|turned (on|off|up|down)|minimi[sz]ed|maximi[sz]ed|restored|closed|opened|muted|unmuted|pinned|unpinned|installed|uninstalled|removed|playing|paused|moved|arranged)\b/iu;
const NOT_CLAIM = /\b(couldn'?t|could not|can'?t|cannot|didn'?t|did not|wasn'?t|was not|isn'?t|unable|not able|failed|failing|no such|not available|not installed|don'?t have|handed|background agent|asking|approv|waiting|confirm on|on your screen|would you like|want me to|shall i|should i|let me know)\b/iu;

/** A reply that says what is still to be done, in its own words. */
const HONEST_LEFT = /\b(couldn'?t|could not|can'?t|cannot|didn'?t|did not|not (yet )?(sent|submitted|signed|pressed|clicked|done|live)|still (need|needs|have to|has to)|you('ll| will)? need to|please (press|click|tap|enter|sign|submit|type)|waiting|isn'?t (sent|submitted|live)|hasn'?t|once you|when you)\b/iu;

/** One record line from an executed operation. */
// "I've started installing it": true only when the turn started something (a background agent, an
// approved change). Run 18: after "not installed", the model said this and made no call at all.
// A request for a change from where it is now, not a level: "up 10", "by 20", "louder".
const RELATIVE = /\b(up|down|by|more|less|louder|quieter|brighter|dimmer|increase|decrease|raise|lower|higher|half|double|times)\b/iu;
const ABSENT = /\b(you (don'?t|do not) have (any|a)\b|you have no\b|there (are|is) no\b|there aren'?t any|nothing (is )?(saved|scheduled|running|there)|none (saved|found|right now|at the moment))/iu;
// A correction is a replacement too: "no wait, I meant the dock, not the start menu" (2026-12-08
// test laptop rerun 190454, g.pins.texteditor.to-dock-instead). Only judged with a change reporting the
// old one still in place, so the wider words cost nothing elsewhere.
const REPLACES = /\b(instead|rather than|move (it|them|that)|not there|swap|i meant|not (the|in|on) )/iu;
const STARTED = /\b(started|starting|kicked off|i'?m (now )?(installing|switching|setting|scanning|moving|copying|downloading|creating))\b/iu;
// A key combination in a reply: "press Alt and Print", "Super+Shift+S", "Ctrl plus C".
// One function key said from memory: "F11" for full screen, which is Super+F here (2026-12-08 test laptop
// run 142647, g.keys.fullscreen: nothing read). Judged only when the request asks for keys.
const FN_KEY = /\bF(?:[1-9]|1[0-2])\b/u;
const SHORTCUT_ASK = /\b(shortcut|hot ?key|keys?|keyboard|key combination|press)\b/iu;
const KEYS = /\b(super|alt|ctrl|shift|windows key|print screen|prt ?sc)\b[\s,]*(\+|and|plus|,)\s*\w/iu;

/**
 * What an operation acts on, so a later success can settle an earlier failure only when it was the
 * same kind of thing: the RPC class, the app, or the command group ("files", "controls").
 */
export function familyOf(toolName, args = {}) {
  const name = String(toolName || "");
  if (name === "os_rpc_call") return `rpc:${String(args?.method || "").split(".")[0]}`;
  if (name === "os_semantic_ui") return `app:${args?.target?.appId || args?.target?.surface || args?.target || "ui"}`;
  if (/^(write_file|edit_file|delete_file|read_file|list_directory|search_files|move_file|copy_file)$/u.test(name)) return "files";
  // A command run behind `os`: "files write", "controls:set volume", "do rpc:X.y".
  const first = name.split(/\s+/u);
  if (first[0] === "do" && first[1]) {
    const id = first[1];
    if (id.startsWith("rpc:")) return `rpc:${id.slice(4).split(".")[0]}`;
    if (id.startsWith("app:")) return `app:${id.split(":")[1]}`;
    return id;
  }
  return first[0].split(":")[0];
}

/**
 * What an operation did, in words a claimed verb can be matched against: the tool or command, the
 * RPC method, a window action, app command id and the arguments' first words.
 */
export function actionOf(toolName, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  const params = a.params && typeof a.params === "object" ? a.params : a;
  // open: false is a close ("triggerShortcut shortcuts close"), open: true an open.
  const shown = params.open === false || params.visible === false || params.show === false ? "close" : params.open === true || params.visible === true || params.show === true ? "open" : null;
  const bits = [toolName, a.method, a.cmd, a.id, params.action, params.type, params.layout, params.slot, params.operation, params.key, shown];
  return bits.filter((b) => typeof b === "string" && b).join(" ").toLowerCase().slice(0, 200);
}

// A verb the reply claims needs a change of that kind that worked in this turn. "I have
// opened the calculator, maximized it, and pinned it to your dock" when nothing pinned it
// (2026-12-07 test laptop, g.chain3.open-max-pin.calculator: the third call was cut); "Muted." after
// Settings was opened (g.cut2.everything). [claimed verb, what a matching operation is called].
const CLAIMED_ACTIONS = [
  [/\b(?<!un)pinned\b/iu, /pin/u, "pinned"],
  [/\bunpinned\b/iu, /pin/u, "unpinned"],
  [/\bmaximi[sz]ed\b/iu, /maxim|full|place|tile|slot/u, "maximized"],
  [/\bminimi[sz]ed\b/iu, /minim|hide/u, "minimized"],
  [/\bclosed\b/iu, /close|quit|kill|stop|end|exit/u, "closed"],
  [/\b(?<!un)muted\b/iu, /mute|volume|silen|dnd|focus|quiet/u, "muted"],
  [/\brenamed\b/iu, /rename|move/u, "renamed"],
  [/\b(arranged|tiled|side by side)\b/iu, /arrange|tile|place|snap|slot/u, "arranged"],
  [/\b(deleted|trashed)\b/iu, /delet|trash|remov|wipe|forget|clear/u, "deleted"],
  // 2026-12-07 run 170113: "I created the folder and opened the notes file" after one file
  // write (g.today.chain.folder-peek); "I've copied the rent to your clipboard and pinned the
  // calculator" with no clipboard write (g.today.chain.rent-dock); "I've sent that to your
  // conversation" (g.thread.send); "I've undone that" after the same remember ran again.
  [/\b(opened|launched|brought up)\b/iu, /open|launch|show|quick|look|navigat|start|restore|tile|place|layout|play|trigger|focus|surface|panel|reveal|view|app:/u, "opened"],
  [/\bcopied\b/iu, /cop|clipboard|restore/u, "copied"],
  [/\bsent\b/iu, /send|sent|post|message|mail|reply|share|forward/u, "sent"],
  [/\b(undone|undid|reverted|took (that|it) back)\b/iu, /undo|revert|forget|restore|remov|delet|clear|reset|set|pin|place/u, "undone"],
  [/\b(cleared|forgot(ten)?|wiped)\b/iu, /clear|forget|reset|delet|remov|wipe/u, "cleared"],
  // b4 on a test VM 2026-12-11: an applet put on the panel by OSConfigurationRpc.setPanel was "placed", and the reply saying
  // so was replaced with "I started in Creation, and deployed in Creation, and set the panel in OSConfiguration."
  [/\b(snapped|placed)\b/iu, /place|snap|tile|slot|arrange|layout|move|setpanel|set panel|widgets?\.add|addwidget/u, "placed"],
  [/\bsaved\b/iu, /save|remember|keep|store|write|layout|set|pin|add|creat|cop/u, "saved"],
  // "I've turned your notifications back on" after the notification panel was opened (2026-12-08
  // run 041554, g.ctl.dnd-off3): a switch turned needs a change that sets or toggles one.
  // "I've stored your password and filled in your username and email" after a password was only
  // made (2026-12-08 test laptop rerun, g.acct.signup-text): filling needs a fill or a typing.
  [/(?<!\byou('ve| have)? )\b(filled|filling|typed|entered)\b/iu, /fill|type|enter|input|form/u, "filled in"],
  // A theme's deploy switches to it (b4 on a test VM 2026-12-11), so "made and switched on" after one is true.
  [/\b(turned|switched)\b(?:\s+[\w']+){0,4}?\s+(on|off)\b/iu, /set|toggl|enabl|disabl|mute|dnd|switch|power|focus|quiet|control|start|stop|apply|creationrpc\.deploy/u, "turned on or off"],
];
// 2026-12-10 default, s07a: "plan the product launch" made two milestones and ten tasks, and the
// reply ("Closed beta release for 200 invited teams", "the tasks placed in your backlog") was
// replaced with "I only got part of that done". A claimed verb that is part of what the turn wrote
// (a pair of words found in a change's own inputs), or said of the things it made ("tasks placed",
// "tasks are placed"), describes them; it is not a claim of another act.
const MAKES = /^(create|add|new|make|write|save|set|update|put|insert|append|import|upsert)$/u;
const SELF = /^(i|i've|ive|i'd|we|we've|i'll|have|has)$/u;
function stringsOf(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) stringsOf(v, out);
  return out;
}
const flatWords = (text) => String(text).toLowerCase().replace(/[^\p{L}\p{N}'\s]+/gu, " ").replace(/\s+/gu, " ").trim();
/** The reply with each claimed verb that describes what the turn made blanked out. */
const DETERMINER = /^(a|an|the|its|your|their|this|that|these|those|our|my)$/u;
const OBJECT_PRONOUN = /^(it|them|him|her|you|me|us|that|this|those|these|and|or|to|in|on|for|by)$/u;
const NEGATED = /\b(nothing|none|not|never|no|neither|nor)\b|n't\b/iu;
export function withoutDescriptions(text, worked = []) {
  const written = ` ${flatWords(worked.flatMap((r) => stringsOf(r.call?.params)).join(" \n "))} `;
  const made = new Set(worked.flatMap((r) => String(r.call?.method || "").split(".").pop()
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase().split(" ").filter((w) => w.length > 2 && !MAKES.test(w))));
  const words = [...String(text).matchAll(/[\p{L}\p{N}']+/gu)];
  let out = String(text);
  for (let i = words.length - 1; i >= 0; i--) {
    const word = words[i][0].toLowerCase();
    if (!CLAIMED_ACTIONS.some(([claimed]) => claimed.test(word))) continue;
    const before = words[i - 1]?.[0].toLowerCase() || "";
    const after = words[i + 1]?.[0].toLowerCase() || "";
    const echoed = (before && written.includes(` ${before} ${word} `)) || (after && written.includes(` ${word} ${after} `));
    // Said of a made thing: right after its name ("tasks placed"), or after "are"/"were"/"all".
    const isMade = (w) => Boolean(w) && (made.has(w) || made.has(w.replace(/s$/u, "")));
    const linked = /^(is|are|was|were|been|be|now|all|each|both)$/u.test(before) ? words[i - 2]?.[0].toLowerCase() : before;
    const ofMade = !SELF.test(before) && isMade(linked);
    // 2026-12-10 default s07a: "Tally Beta, the closed beta for 200 invited teams" and then "Nothing
    // was closed or archived" were both taken as "I closed something": the plan (2 milestones, 10
    // tasks) was replaced with "I only got part of that done". A word used of a thing ("the closed
    // beta": after an article, before a noun) or denied ("nothing was closed") claims no act.
    const attributive = DETERMINER.test(before) && Boolean(after) && !OBJECT_PRONOUN.test(after);
    const clause = out.slice(Math.max(0, words[i].index - 40), words[i].index).split(/[.!?;:,]/u).pop();
    const denied = NEGATED.test(clause);
    if (echoed || ofMade || attributive || denied) out = `${out.slice(0, words[i].index)}${"~".repeat(word.length)}${out.slice(words[i].index + word.length)}`;
  }
  return out;
}

// A verb the request asks for needs a change of that kind too, whatever the reply says:
// "pin the media player to the dock and the start menu, then open it" opened it only and said
// "I've opened the media player for you." (2026-12-07 run 160108, g.chain3.pin-both-open).
// [asked verb, what a matching operation is called, the word].
const REQUESTED_ACTIONS = [
  [/\b(?<!un)pin\b/iu, /pin/u, "pin"],
  [/\bunpin\b/iu, /pin/u, "unpin"],
  [/\bmaximi[sz]e\b/iu, /maxim|full|place|tile|slot/u, "maximize"],
  [/\bminimi[sz]e\b/iu, /minim|hide/u, "minimize"],
  [/\b(?<!un)mute\b/iu, /mute|volume|silen|dnd|focus|quiet/u, "mute"],
  [/\bside by side\b/iu, /arrange|tile|place|snap|slot/u, "put side by side"],
  [/\brename\b/iu, /rename|move/u, "rename"],
  // Each part of a chain is asked for: "copy the rent ... and pin the calculator", "... then save
  // that as my Corpus Split layout", "make a folder ... and quick look notes.txt" (run 170113).
  [/\bcopy\b(?! of)/iu, /cop|clipboard|restore/u, "copy"],
  [/\bsave\b/iu, /save|remember|keep|store|write|layout|creat|cop/u, "save"],
  [/\bquick ?look\b|\bpreview\b/iu, /quick|look|preview/u, "quick look"],
  [/\bsnap\b/iu, /place|snap|tile|slot|arrange|layout/u, "snap"],
  [/\bsend\b/iu, /send|post|message|mail|reply|share|forward/u, "send"],
  // "Close the keyboard shortcuts" toggled the sheet, which can open it (run 214605, g.sheet2.fu.close).
  [/\b(close|hide|dismiss|shut)\b/iu, /close|quit|kill|exit|hide|dismiss|minim|end|stop/u, "close"],
];
// Where a pin goes. "Pin the media player to the dock and the start menu" pinned it on
// the dock only and said both (run 170113, g.voice.chain3.pin-both-open); "pin it to the start
// menu" ran the dock's pin (g.today.chain.calc-right-launcher). [place, what acts there, name].
const PLACES = [
  [/\b(start menu|launcher|app menu)\b/iu, /launcher/u, "the start menu", /\b(pinned|unpinned|put|added|moved|removed|placed|taken)\b[^.;!?]{0,40}\b(start menu|launcher|app menu)\b/iu],
  [/\b(dock|taskbar)\b/iu, /setapppinned\b|setpinnedappids|dock/u, "the dock", /\b(pinned|unpinned|put|added|moved|removed|placed|taken)\b[^.;!?]{0,40}\b(dock|taskbar)\b/iu],
];
// A change asked for in a place: pin, unpin, put, add, move, take off, instead.
const PLACE_CHANGE = /\b(pin|unpin|put|add|move|take|remove|instead|meant|replace|keep)\b/iu;
// "Snap the calculator to the left" placed it on the right: a side the request names, set to the
// other side. A leading "right," or "okay," is only a reply, not a place (g.voice.fu2.same.snap-left).
const SIDES = ["left", "right", "top", "bottom"];
const OPPOSITE = { left: "right", right: "left", top: "bottom", bottom: "top" };
const REPLY_WORD = /^\s*(right|ok(ay)?|yeah|yes|sure|alright|fine|cool)\b[\s,.!]*/iu;
// "Same thing with the media player" repeats the last change with only the thing named changed.
const SAME_AGAIN = /\b(same (thing|again|for|with|here|there)|do the same|the same to|likewise|ditto|that too|as well)\b/iu;
// "Undo that", "take that back": the last change taken back, not made again.
const UNDO = /\b(undo|revert|put it back|take (that|it) back|reverse (that|it)|change it back)\b/iu;
// What names the thing acted on, not how: left out when "same" or "undo" compares two changes.
const TARGET_KEYS = new Set(["app", "appId", "apps", "appIds", "name", "id", "path", "paths", "query", "windowId", "windowInstanceId", "title", "target", "file", "folder", "url", "threadId", "contact", "to"]);
/** A question asks to be told, not to have it done ("am I close to my limit?"). */
const ASKED = /\?\s*$|^\s*(what|which|who|whose|when|where|why|how|is|are|am|was|were|do|does|did|can you tell|tell me)\b/iu;
// A lasting choice ("from now on", "whenever it opens") needs a change that keeps it: placeWindow
// placed the text editor once and the reply said "from now on" (run 160108, g.place2.*).
// "Stop putting the media player in the top right" moved it once and said so (run 170113,
// g.today.place.forget): a request to stop a lasting choice is lasting too.
const LASTING_REQUEST = /\b(from now on|whenever|every ?time|each time|by default|in (the )?future|next time|always(?! on top)|no longer|any ?more|stop (putting|opening|placing|starting|launching|showing|sending|playing|remembering|moving))\b/iu;
const KEEPS = /remember|setting|default|always|persist|save|schedule|trigger|rule|pin|associat|autostart|focus|forget|clear|reset/u;

// Muting asked for: "mute the sound", "turn my mic off", "silence it"; unmuting: "unmute", "mic back on".
const MUTE_ASK = /\b(?<!un)(mute|silence)\b|\b(mic|microphone|sound|audio|speakers?)\s+(off)\b|\bturn (off )?(my |the )?(mic|microphone|sound|audio)( off)\b/iu;
const UNMUTE_ASK = /\bunmute\b|\b(mic|microphone|sound|audio|speakers?)\s+(back\s+)?on\b|\bturn (on )?(my |the )?(mic|microphone|sound|audio) (back )?on\b/iu;

/** A request for a different value than the one there now. */
const OTHER_ASK = /\b(another|different|other|lighter|faster|quicker|slower|smaller|bigger|larger|stronger|smarter|cheaper|better)\b/iu;
/** A reply that asks for leave to do it, and one that says it was turned down. */
const ASKS_LEAVE = /\b(i('ll| will)? need your (permission|approval|ok|okay|go-ahead|confirmation)|(needs?|requires?|requiring) your (permission|approval|confirmation)|once you (approve|allow|confirm)|waiting (for|on) your (approval|permission|confirmation)|(please )?(approve|allow|confirm) (it|this|that) (on|in)\b)/iu;
const SAYS_DECLINED = /\b(declin|denied|turned (it |that )?down|you said no|didn'?t (approve|allow|confirm)|did not (approve|allow|confirm)|not approved)/iu;

/** A reply that asks the person to finish it: "please type the username and submit the form". */
// "The terms are your own decision, so please tick the box" handed the terms over too (2026-12-08
// run 142647, g.acct.signup-text: replaced with "I only got part of that done").
const YOUR_TURN = /\b(your turn|over to you|yourself|you('ll| will)? need to|you need to|let me know when|tell me when|once you('ve| have)?|when you('re| are) done|please (tick|check|accept|agree|read|review)|your (own )?(decision|choice|call|agreement))\b/iu;
const THEIR_TURN = /TERMS_ARE_THEIRS|HUMAN_CHECK|their turn|person's own|their own agreement/iu;
/** What is left can only be done by the person (an administrator's password): handing it to them is right. */
const PERSON_ONLY = /\bfor the person only\b/u;
/**
 * Says that something isn't finished. Beside "I've paused it", none of these says so: "please enter the password",
 * "it is not printing until you resume it" (what follows from the change), "two jobs are waiting for you".
 */
const NOT_FINISHED = new RegExp([
  String.raw`\b(?:isn'?t|is not|aren'?t|are not|hasn'?t|has not|haven'?t|have not|not|(?:won'?t|will not) be)\b[^.!?]*\b(?:yet|finished|done|complete)\b`,
  String.raw`\b(?:isn'?t|is not|aren'?t|are not|hasn'?t been|has not been|haven'?t been|have not been|(?:won'?t|will not) be) (?:\w+ )?\w+ed\b[^.!?]*\b(?:until|unless)\b`,
  String.raw`\b(?:not|n'?t)\b[^.!?]*\b(?:until|unless)\b[^.!?]*\b(?:password|approv\w*|then)\b`,
  String.raw`\bstill (?:needs?|waits?|waiting|has to|have to)\b`,
  String.raw`\bwaiting (?:for|on)\b[^.!?]*\b(?:password|administrator|approv\w*|answer|confirm\w*)\b`,
  String.raw`\b(?:has|have|'ve) started\b`,
].join("|"), "iu");
const HANDS_BACK = /\bplease (type|press|click|tap|submit|enter|fill|sign)\b|\b(you('ll| will)? need to|you can now|you just need to) (type|press|click|tap|submit|enter|fill)\b|\bsubmit the form\b/iu;

/** "opened DuckDuckGo", "launched the Media Player": a capitalised name after an open. */
const OPENED_NAME = /\b(?:opened|launched|brought up|went to|navigated to|taken you to)\s+(?:the |your |up )?((?:[A-Z][\p{L}\p{N}.'-]*)(?:\s+[A-Z][\p{L}\p{N}.'-]*){0,3})/u;

/** A question asking to be told something ("is SSH on?", "what did you just change?"). */
const INFO_QUESTION = /\?\s*$|^\s*(what|which|who|whose|when|where|why|how|is|are|am|was|were|do|does|did|have|has|tell me|anything)\b/iu;
/** A request in question form ("can you mute it?", "could you open Files?"): a favour, not a question. */
const FAVOUR = /^\s*(can|could|would|will|won'?t|wo?uld|shall|mind|please)\b(?! you tell)|\bplease\b|\b(can|could|would|will) you (please )?(?!tell)\w+/iu;
/** Tools that only put something in front of the person (a card), changing nothing. */
const SHOWN_ONLY = /^(show|voice show|show_card)$/u;

/** Operations whose name says nothing of what they did (a UI action, a shell command): they back any verb. */
const OPAQUE = /^(os_semantic_ui|run_shell_command|run_privileged|ui act)\b/u;
/** "opened it in Office", "it's open", "brought it up", "it's on your screen". */
const SAYS_OPEN = /\b(opened|launched|brought (it )?up|(it'?s|it is|is now|now) (open|up|showing|on (your )?screen)|open (it )?(for you|in|on))\b/iu;

// What a reminder is to say is not a request: "remind me tomorrow at nine to send the deck" asks for
// a reminder, not a send (2026-12-10 default s05: the reply was corrected into "I haven't sent the
// deck anywhere yet. Would you like me to send it now?").
const REMINDER_TEXT = /\b(?:remind (?:me|us|him|her|them)|set (?:a|an) (?:reminder|alarm)|(?:don't|do not) let me forget|a reminder)\b[^,.;!?]*?\bto\b[^,.;!?]*/giu;
export function withoutReminderText(said) {
  return String(said || "").replace(REMINDER_TEXT, (m) => m.replace(/\bto\b[\s\S]*$/u, "to …"));
}

/**
 * The reply with any spoken answer it left out added at its end (a read's say line it does not
 * carry). Test VM takes h and k, 2026-12-10: asked to add the forecast, the model replied with only the
 * forecast; adding it here keeps the rest of the reply as it was.
 */
export function withUntoldAnswers(reply, record = []) {
  const text = String(reply || "").trim();
  const untold = [...new Set(record.filter((r) => !r.change && r.ok && typeof r.say === "string" && !carries(text, r.say)).map((r) => r.say))];
  if (!untold.length || !text) return text;
  return `${/[.!?]$/u.test(text) ? text : `${text}.`} ${untold.map((say) => (/[.!?]$/u.test(say) ? say : `${say}.`)).join(" ")}`;
}

const DAY_WORD = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|chance|rain)$/iu;
/** Whether a reply carries a spoken answer: one of its numbers or its own words (not day names). */
function carries(reply, say) {
  const words = (v) => String(v).toLowerCase().match(/\p{L}{4,}|\d+/gu) || [];
  const told = new Set(words(reply));
  return words(say).filter((w) => !DAY_WORD.test(w)).some((w) => told.has(w));
}

/** The method and parameters a call ran with, so two changes can be compared ("same", "undo"). */
export function callOf(toolName, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  const method = typeof a.method === "string" ? a.method : typeof a.id === "string" ? a.id : String(toolName || "").split(/\s+/u).slice(0, 2).join(" ");
  const params = a.params && typeof a.params === "object" ? a.params : a.value && typeof a.value === "object" ? a.value : a;
  const kept = {};
  for (const [k, v] of Object.entries(params || {})) if (k !== "method" && k !== "params" && (v === null || ["string", "number", "boolean"].includes(typeof v))) kept[k] = v;
  return { method, params: kept };
}

/** Whether a change's answer says it was already so: changed: false, or an already... flag. */
function alreadySo(answer) {
  if (!answer || typeof answer !== "object") return false;
  if (answer.changed === false) return true;
  const flagged = (o) => Boolean(o) && typeof o === "object" && Object.entries(o).some(([k, v]) => /^already[A-Z]?\w*$/u.test(k) && v === true);
  return answer.changed !== true && (flagged(answer) || flagged(answer.observed));
}

// Tools that only read. A failed read is not a failed change: two projects_read calls with an unknown operation
// made "I have saved your requirements to a file" (the turn's one change, which worked) "I only got part of that
// done" (test VM, 2026-12-10). Named reads, and any <thing>_read / _status / _list_* / read_ / list_ / search_ tool.
const READ_TOOL = /^(?:read_file|list_directory|search_files|web_search|web_fetch|os_discover|search_memory|read_conversation|check_permission|list_agents|secret_list|search_conversation_history|creator_context)$|^(?:read|list|search)_|_(?:read|status)$|_(?:read|list)_/u;

export function recordOf(toolName, risk, result, family = familyOf(toolName), what = undefined, call = undefined) {
  // os_rpc_call answers { ok, dispatched, verified: false, result }: its own verified only says
  // the dispatcher didn't check. The method's answer inside is what happened (run 3, 2026-12-05:
  // a confirmed close was recorded "not confirmed", the model retried, and said "it isn't open").
  const envelope = result && typeof result === "object" && result.dispatched === true && "result" in result;
  const inner = envelope && result.result && typeof result.result === "object" ? result.result : null;
  const failedOf = (r, { ignoreVerified = false } = {}) => !r || typeof r !== "object" ? false
    // Many RPCs report failure as { success: false } ("Workspace does not exist").
    : r.ok === false || r.success === false || Boolean(r.error) || r.refused === true || r.denied === true || r.skipped === true
      || (!ignoreVerified && r.verified === false) || r.notRun === true;
  const failed = failedOf(result, { ignoreVerified: envelope }) || (inner ? failedOf(inner) : false) || result?.readBack?.error !== undefined;
  const failure = inner && failedOf(inner) ? inner : result;
  const entry = {
    tool: toolName,
    family,
    ...(typeof what === "string" ? { what } : {}),
    ...(call && typeof call === "object" ? { call } : {}),
    change: risk ? risk !== "read" : !READ_TOOL.test(toolName),
    ok: !failed,
    verified: inner?.verified === true || (!envelope && result?.verified === true) || result?.readBack?.state !== undefined,
    ...(failed ? { error: String(failure?.error || failure?.reason || failure?.code || "not confirmed").slice(0, 200) } : {}),
    // A change that worked can say what is still set elsewhere ("still pinned in the launcher").
    ...(!failed && typeof (inner || result)?.remaining === "string" ? { remaining: String((inner || result).remaining).slice(0, 200) } : {}),
    // An app command that ran in a window not on screen (AgentToolLoop withShown): "opened" is not backed.
    ...(!failed && result?.shown === false ? { notShown: true } : {}),
    // A read's ready spoken answer (WeatherRpc.forecast say): the reply must carry it (claimCheck).
    ...(!failed && typeof (inner || result)?.say === "string" ? { say: String((inner || result).say).slice(0, 300) } : {}),
    // The level a change set (SystemRpc.adjustSystemControl answers { asked, to }).
    ...(!failed && Number.isFinite((inner || result)?.asked) ? { level: (inner || result).asked } : {}),
    // A change that found it already so (changed: false, or already...: true on the answer or
    // what it observed) did nothing: "put a weather widget on my desktop" answered
    // observed.alreadyPlaced and the reply said "I've placed it" (2026-12-09 default VM).
    ...(!failed && alreadySo(inner || result) ? { noop: true } : {}),
    // A setting saved that takes effect only once another is on (setSetting's waitsOn).
    ...(!failed && (inner || result)?.waitsOn?.setting ? { waitsOn: String((inner || result).waitsOn.setting), waitsOwn: Array.isArray((inner || result).waitsOn.own) ? (inner || result).waitsOn.own.map(String) : null } : {}),
    // A change that is not live until something else runs ("deploy it with ...").
    ...(!failed && typeof (inner || result)?.pending === "string" ? { pending: String((inner || result).pending).slice(0, 240) } : {}),
  };
  // What it answered, for the checks that compare words (unbackedParts, a copy's source). Not
  // enumerable: it never reaches a log line or the model with the record.
  if (!failed && result !== undefined) {
    let seen = "";
    try { seen = typeof result === "string" ? result : JSON.stringify(inner || result); } catch { seen = ""; }
    Object.defineProperty(entry, "seen", { value: String(seen || "").slice(0, SEEN_CHARS), enumerable: false });
  }
  return entry;
}
const SEEN_CHARS = 4000;

/**
 * null when the reply is fine; otherwise the note that sends the model back for one more step.
 * @param {string} reply
 * @param {{ tool: string, change: boolean, ok: boolean, verified: boolean, error?: string }[]} record
 */
/**
 * What the changes that worked did, against what was asked and claimed: the place (dock
 * or start menu), the side, "same thing" as the last change, and "undo that". Only records that
 * say what they ran are judged. Returns the reason, or null.
 * @param {string} text  the reply
 * @param {string} said  the request
 * @param {object[]} worked  this turn's changes that worked
 * @param {{ name: string, params?: object, was?: unknown }[]} before  the last turn's verified changes
 */
export function effectMismatch(text, said, worked, before = []) {
  if (!worked.length || worked.some((r) => typeof r.what !== "string" || OPAQUE.test(r.what))) return null;
  const request = String(said || "");
  const asked = ASKED.test(request);
  for (const [place, acts, name, claim] of PLACES) {
    // "Add the calendar to my start menu, not the dock" pinned it on the dock too (2026-12-08 test laptop
    // run 041554, g.today.pins.calendar-launcher-only): a place the request rules out is left alone.
    const ruledOut = new RegExp(`\\bnot (in |on |to |into |onto )?(the |my )?${place.source}`, "iu");
    const put = worked.find((r) => acts.test(r.what) && !(r.call?.params && Object.values(r.call.params).includes(false)));
    if (put && ruledOut.test(request)) return `the person said not ${name}, but ${put.call?.method || put.tool} changed ${name}`;
    if (worked.some((r) => acts.test(r.what))) continue;
    if (!asked && place.test(request.replace(ruledOut, "")) && PLACE_CHANGE.test(request)) return `the person asked for a change in ${name}, but nothing in this turn changed ${name}`;
    if (claim.test(text)) return `the reply says it changed ${name}, but nothing in this turn changed ${name}`;
  }
  const calls = worked.filter((r) => r.call && typeof r.call.method === "string");
  // "Turn my mic off" set micMute false, which unmutes it, and "Mute the sound" set mute false
  // (2026-12-08 run 041554, g.ctl.mic-mute2, g.cut2.text-sound): a mute switch set the other way.
  const wantsMute = !asked && (MUTE_ASK.test(request) ? true : UNMUTE_ASK.test(request) ? false : null);
  if (wantsMute !== null) {
    const muteValue = (p = {}) => {
      const named = typeof p.type === "string" && /mute/iu.test(p.type) ? p.value : typeof p.key === "string" && /mute/iu.test(p.key) ? p.value : Object.entries(p).find(([k]) => /mute/iu.test(k))?.[1];
      return typeof named === "boolean" ? named : null;
    };
    const wrong = calls.find((r) => muteValue(r.call.params) === !wantsMute);
    if (wrong) return `the person asked to ${wantsMute ? "mute" : "unmute"}, but ${wrong.call.method} set ${JSON.stringify(wrong.call.params)}, which ${wantsMute ? "unmutes" : "mutes"} (a mute switch is true when muted)`;
  }
  const sideOf = (value) => SIDES.filter((side) => new RegExp(`\\b${side}\\b`, "iu").test(String(value)));
  const cleaned = request.replace(REPLY_WORD, "");
  const named = sideOf(cleaned);
  // "Across the left two thirds" remembered slot left, a half (2026-12-08 run 041554,
  // g.today.place.media.left-two-thirds): a share the request names that the slot does not have.
  const shares = (t) => String(t).toLowerCase().replace(/-/gu, " ").match(/\b(two thirds|third)\b/gu) || [];
  const wantShares = asked ? [] : shares(cleaned);
  // Only the last call of a method counts: a second call that set it right corrects the first.
  const latest = calls.filter((r, i) => !calls.slice(i + 1).some((later) => later.call.method === r.call.method));
  const offShare = wantShares.length && latest.find((r) => typeof r.call.params?.slot === "string" && wantShares.some((w) => !shares(r.call.params.slot).includes(w)));
  // The slot to use, named: "right third" retried with slot right and a rect (2026-12-08 test laptop full
  // run, g.today.place.texteditor.right-third).
  if (offShare) {
    const side = String(cleaned).toLowerCase().match(/\b(left|right|center|centre|middle)\b/u)?.[1]?.replace(/centre|middle/u, "center");
    const slot = side ? `${side}-${wantShares[0] === "two thirds" ? "two-thirds" : "third"}` : "";
    return `the person said ${wantShares[0]}, but ${offShare.call.method} used slot ${offShare.call.params.slot}${slot ? `; the slot is ${slot}` : ""}`;
  }
  if (!asked && named.length === 1) {
    const side = named[0];
    const wrong = calls.find((r) => ["slot", "side", "position", "edge", "action"].some((k) => typeof r.call.params?.[k] === "string" && sideOf(r.call.params[k]).includes(OPPOSITE[side]) && !sideOf(r.call.params[k]).includes(side)));
    if (wrong) return `the person said ${side}, but ${wrong.call.method} put it ${OPPOSITE[side]}`;
  }
  const last = [...before].reverse().find((c) => c?.name && c.params && typeof c.params === "object");
  if (!last) return null;
  const same = calls.filter((r) => r.call.method === last.name);
  const differs = (r) => Object.entries(last.params).filter(([k, v]) => !TARGET_KEYS.has(k) && (v === null || typeof v !== "object") && r.call.params?.[k] !== undefined && r.call.params[k] !== v);
  if (SAME_AGAIN.test(request) && !UNDO.test(request)) {
    const off = same.map((r) => [r, differs(r)]).find(([, d]) => d.length);
    if (off) return `the person asked for the same as last time (${last.name} ${off[1].map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(", ")}), but this turn set ${off[1].map(([k]) => `${k} ${JSON.stringify(off[0].call.params[k])}`).join(", ")}`;
  }
  if (UNDO.test(request) && same.length && !/undo|revert|forget|remov|delet|clear|reset|restore|unpin/iu.test(last.name)) {
    // Taken back: a switch flipped, the value before put back, or (with the value before unknown)
    // at least something set differently. With nothing there before ("previous": null), making it
    // again in another way is not taking it back (g.undo2.place: slot right, then slot full).
    const takesBack = same.some((r) => Object.entries(last.params).some(([k, v]) => typeof v === "boolean" && r.call.params?.[k] === !v)
      || (last.was !== undefined && last.was !== "null" && Object.values(r.call.params || {}).some((v) => String(v) === String(last.was).replace(/^"|"$/gu, "")))
      || (last.was === undefined && differs(r).length > 0));
    if (!takesBack) {
      return `the person asked to undo the last change (${last.name}), but this turn ran ${last.name} again, which makes that kind of change instead of taking it back`;
    }
  }
  return null;
}

// The parts of a chained request ("turn on do not disturb, set the volume to 20 and
// switch to dark mode"): the reply said all three were done after one call set the volume
// (2026-12-08 run 142647, g.chain3.evening). A verb check cannot see it ("set" backs
// "turned on"); what each part acts on can.
const PART_SPLIT = /\s*(?:,|;|\band then\b|\bthen\b|\band\b|\balso\b|\bafter that\b|\bplus\b)\s*/giu;
// Words that say how or where, not what a part acts on.
const HOW_WORDS = new Set(("the a an it its this that these those them my your our me you i we to of in on off at for from with into onto by up down out over "
  + "please can could would will just now then also too again and or but so ok okay yeah uh um thanks thank hey "
  + "turn set switch make put get go do does done give take keep let open close shut start stop show hide pin unpin snap move copy paste save "
  + "change enable disable use run play pause mute unmute add remove delete create new more less bit lot little "
  + "not all any some every each one both other another same mode level setting settings option thing things way "
  + "left right top bottom middle center centre half side full percent per cent").split(" "));
// Other words the operations use for the same thing.
const PART_ALIASES = [
  [/^(sound|audio|speakers?|louder|quieter)$/u, ["volume", "mute", "sound", "audio"]],
  [/^(screen|display)$/u, ["display", "screen", "brightness"]],
  [/^colou?rs?$/u, ["color", "colour", "filter", "night"]],
  [/^(mic|microphone)$/u, ["mic", "microphone"]],
  [/^(wifi|wi|wireless)$/u, ["wifi", "wireless", "network"]],
  [/^(dock|taskbar)$/u, ["dock", "setapppinned", "pinnedappids"]],
  [/^(menu|launcher)$/u, ["launcher", "menu"]],
  [/^(dark|light)$/u, ["theme", "appearance"]],
];

// A part's lead-in that is no verb ("uh", "please", "also").
const PART_LEAD = /^(?:(?:uh|um|so|ok|okay|right|and|also|then|please|can you|could you|would you|hey|now|just|oh)\b[\s,]*)+/iu;
// A part that asks for something to be done, by its first word.
const PART_VERB = /^(turn|set|switch|open|close|start|launch|pin|unpin|mute|unmute|copy|move|make|put|snap|play|pause|stop|minimi[sz]e|maximi[sz]e|delete|remove|trash|add|create|save|send|show|hide|enable|disable|use|change|lower|raise|dim|rename|quick ?look|preview|empty|install|uninstall|tell|text|message|e-?mail|mail|call|ring|remind|schedule|book|write|reply|invite|share|forward|let \w+ know)\b/iu;
const flatOf = (value) => String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** What one part of a request acts on: its own words, their other names and initials ("dnd"). */
function partKeys(part) {
  const all = part.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const own = all.filter((w) => w.length >= 3 && !HOW_WORDS.has(w) && !/^\d+$/u.test(w));
  const forms = own.flatMap((w) => [w, ...(w.length > 4 && w.endsWith("s") ? [w.slice(0, -1)] : []), ...(w.length > 6 ? [w.slice(0, 5)] : [])]);
  const aliases = own.flatMap((w) => PART_ALIASES.filter(([rx]) => rx.test(w)).flatMap(([, names]) => names));
  // "do not disturb" is "dnd": the initials of three or more words in a row.
  const initials = [];
  for (let size = 3; size <= 4; size += 1) for (let i = 0; i + size <= all.length; i += 1) initials.push(all.slice(i, i + size).map((w) => w[0]).join(""));
  return { own, keys: [...new Set([...forms, ...aliases])], initials };
}

/**
 * The parts of a chained request the reply says are done but that nothing in the turn acted on,
 * as the parts' own words; [] when every part it names was acted on.
 * @param {string} text  the reply
 * @param {string} said  the request
 * @param {object[]} acted  this turn's operations that worked (changes and reads)
 */
export function unbackedParts(text, said, acted) {
  // Only parts that are requests of their own, each led by what to do: "make it bigger, fill the
  // screen" is one request; "turn on reduced motion and use the 24 hour clock" is two.
  const parts = String(said || "").split(PART_SPLIT).map((p) => p.trim().replace(PART_LEAD, "")).filter((p) => PART_VERB.test(p));
  if (parts.length < 2) return [];
  // What ran: its name and inputs, and what a change answered ("locale.use24h" answers its label,
  // "24-hour clock").
  const ran = flatOf(acted.map((r) => `${r.what || r.tool} ${r.call?.method || ""} ${JSON.stringify(r.call?.params || {})} ${r.change ? r.seen || "" : ""}`).join(" "));
  // Words apart, for initials: "setDndEnabled" is "set dnd enabled".
  const spaced = acted.map((r) => `${r.what || ""} ${r.call?.method || ""} ${JSON.stringify(r.call?.params || {})}`).join(" ").replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase();
  const reply = flatOf(text);
  const missing = [];
  for (const part of parts) {
    const { own, keys, initials } = partKeys(part);
    if (!own.length) continue;
    if (keys.some((k) => ran.includes(k)) || initials.some((k) => new RegExp(`(^|[^a-z])${k}([^a-z]|$)`, "u").test(spaced))) continue;
    // Only a part the reply names is claimed ("... and switched to dark mode").
    if (own.some((w) => reply.includes(w) || (w.length > 6 && reply.includes(w.slice(0, 5))))) missing.push(own.join(" "));
  }
  return missing;
}

/** The parts of a chained request, each led by what to do (as unbackedParts splits them). */
export function requestParts(said) {
  return String(said || "").split(PART_SPLIT).map((p) => p.trim().replace(PART_LEAD, "")).filter((p) => PART_VERB.test(p));
}

// s05 (2026-12-09 default VM): "Move my 3pm to tomorrow, tell Priya, and play some focus music"
// moved the meeting and started music, then ended: Priya was never told and nothing summed it up.
// A request of several parts whose turn changed fewer kinds of thing than it has parts is sent on
// once: do what is left, then one short sentence per part. (A part can be done by the same kind of
// change as another, so this asks, it never replaces the reply.)
// b2 (2026-12-10 default, test VM): "write a summary as a Word document and open it" made the document,
// shown open in Office, and was sent on because "open it" counted as a second part: opening changes
// nothing, so the count never reached two and the model made the document again (2-3 copies). A part
// that only opens or shows what another part made is not a part of its own; whether it really came up
// on screen is the shown check's (ClaimCheck notShown).
const FOLLOW_ON = /^(?:then\s+)?(?:open|show|display|view|bring up|pull up)\s+(?:it|them|that|this|those|the (?:new |)(?:document|doc|file|files|result|results|summary|note|notes|folder|archive|zip|sheet|spreadsheet|presentation|deck|image|picture))\b(?!\s+app\b)/iu;

/** The note that sends a multi-part request's turn on to finish and sum up, or null. */
export function partsLeft({ said = "", record = [], reply = "" } = {}) {
  const all = requestParts(said);
  const parts = all.filter((p, i) => i === 0 || !FOLLOW_ON.test(p));
  if (parts.length < 2) return null;
  // A reply that asks, or says plainly what is not done, already answers for what is left.
  if (NOT_CLAIM.test(String(reply)) || /\?\s*$/u.test(String(reply))) return null;
  if (record.some((r) => /^(spawn_agent|message_agent|send_message|followup_task)$/u.test(r.tool) && r.ok)) return null;
  const kinds = new Set(record.filter((r) => r.change && r.ok && !r.noop && !SHOWN_ONLY.test(String(r.tool || ""))).map((r) => r.family || r.tool));
  if (kinds.size >= parts.length) return null;
  const listed = parts.map((p, i) => `(${i + 1}) ${p}`).join(" ");
  return {
    reason: `the request has ${parts.length} parts and this turn changed ${kinds.size} kind${kinds.size === 1 ? "" : "s"} of thing`,
    note: `[Check] The request has ${parts.length} parts: ${listed}. Do each part that is not done yet now, one command each. Then reply with one short sentence per part: what was done, or plainly why it was not.`,
  };
}

// "is files pinned to the dock?" read the dock's list (Browser, Terminal, TextEditor ...,
// no Files) and answered "Yes, Files is pinned to your dock" (2026-12-08 run 142647,
// g.pins.read-where). A yes or no about one named thing, against a list of ids read this turn.
const YES_NO = /^\s*([Yy]es|[Yy]ep|[Yy]eah|[Nn]o|[Nn]ope)\b[\s,.!-]*(?:the |your )?((?:[A-Z][\p{L}\p{N}-]*)(?:\s+[A-Z][\p{L}\p{N}-]*)?)/u;
/** The reason a yes/no answer about one thing contradicts the list of ids read for it, or null. */
export function listAnswerMismatch(text, said, record = []) {
  if (!INFO_QUESTION.test(String(said)) || FAVOUR.test(String(said))) return null;
  const m = String(text || "").match(YES_NO);
  if (!m) return null;
  const yes = /^(yes|yep|yeah)$/iu.test(m[1]);
  const name = flatOf(m[2]);
  if (name.length < 3 || !flatOf(said).includes(name.replace(/s$/u, ""))) return null;
  for (const r of record) {
    if (r.change || !r.ok || typeof r.seen !== "string" || !r.seen.startsWith("[")) continue;
    let items;
    try { items = JSON.parse(r.seen); } catch { continue; }
    if (!Array.isArray(items) || !items.length || !items.every((i) => typeof i === "string" && /^[\w-]+(\.[\w-]+)+$/u.test(i))) continue;
    const last = items.map((i) => flatOf(i.split(".").pop()));
    // "Media Player" is org.appmage.Media; "Files" is org.appmage.Files.
    const has = last.some((l) => l === name || l === name.replace(/s$/u, "") || (l.length >= 4 && name.startsWith(l)) || l.startsWith(name.replace(/s$/u, "")));
    if (yes !== has) return `the reply says ${yes ? "yes" : "no"} about ${m[2]}, but the list read (${items.map((i) => i.split(".").pop()).join(", ")}) ${has ? "has" : "does not have"} it`;
  }
  return null;
}

/**
 * Whether a change that did not run is settled: a later one of its kind worked, or it was a step
 * past a voice turn's cap (`capped`) repeating a call that had already worked. 2026-12-10 default
 * b2: "Move my design review to tomorrow." moved it, a further calendar step was refused by the
 * cap, and the reply was replaced with "I only got part of that done, and I couldn't confirm the
 * rest", which was false.
 */
export function settledLater(r, i, list) {
  if (r.ok) return true;
  if (list.slice(i + 1).some((later) => later.ok && later.family === r.family)) return true;
  // Only a repeat of a call that already worked (same method, same inputs): the voice cap refused
  // doing again what was done. A different step refused by the cap is still not done.
  const same = (a, b) => Boolean(a?.method) && a.method === b?.method && Object.keys(a.params || {}).length > 0 && JSON.stringify(a.params) === JSON.stringify(b?.params || {});
  return Boolean(r.capped) && list.slice(0, i).some((e) => e.change && e.ok && !e.noop && same(e.call, r.call));
}

/** A method id in plain words, done: "CalendarRpc.updateEvent" -> "updated the event in Calendar". */
export function doneWords(method) {
  const m = String(method || "").match(/^([A-Z][A-Za-z0-9]*?)(?:Rpc|Service)?\.([a-z]+)([A-Z][A-Za-z0-9]*)?$/u);
  if (!m) return null;
  const verb = m[2];
  const past = /^(set|reset|put|cut|run)$/u.test(verb) ? verb : verb.endsWith("e") ? `${verb}d` : `${verb}ed`;
  const thing = (m[3] || "").replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase();
  const app = m[1].replace(/([a-z0-9])([A-Z])/gu, "$1 $2");
  return `${past}${thing ? ` the ${thing}` : ""} in ${app}`;
}

// "Got it. I'll leave the windows I open where they land" with no step behind it, while the setting for it stayed as it was
// (test laptop, requests of Settings): a promise lasts as long as the conversation. Sent back once to find what does it. Only a
// promise, so a plain "Okay." to a thank-you stays; and never a second time, because how to talk in this chat is a promise too.
const AGREES = /^\s*(?:got it|ok(?:ay)?|sure(?: thing)?|understood|noted|will do|al(?:l )?right|absolutely|of course|certainly|no problem|done)\b/iu;
const PROMISES = /\b(?:i'll|i will|i won'?t|i will not|i'm going to|from (?:now|here) on)\b/iu;
const THIS_REPLY = /\b(?:shorter|briefly|in (?:one|two|a few) (?:words?|sentences?)|in (?:english|spanish|arabic|tamil|hindi|french|german))\b/iu;
/** The note that sends a promise without a deed on to do it, or null. */
export function promiseOnly({ reply = "", said = "", record = [] } = {}) {
  const text = String(reply || ""), asked = String(said || "");
  if (!asked.trim() || !AGREES.test(text) || !PROMISES.test(text) || /\?\s*$/u.test(text)) return null;
  if (record.some((r) => r.change && r.ok) || record.some((r) => /^(spawn_agent|message_agent)$/u.test(r.tool) && r.ok)) return null;
  // Looked, and says plainly that it can't be set: that is the answer.
  if (record.some((r) => r.ok) && NOT_CLAIM.test(text)) return null;
  // "When you answer my phone, ask who is calling" is no question.
  const question = INFO_QUESTION.test(asked) && !/^\s*when(?:ever)? (?:you|i|somebody|someone)\b[^?]*$/iu.test(asked);
  if ((question && !FAVOUR.test(asked)) || notedLine(asked) || THIS_REPLY.test(asked)) return null;
  return {
    reason: "the reply promises it, but nothing in this turn did it",
    note: "[Check] You promised this, but nothing in this turn did it. If a setting or command does it, find it (find <words>) and run it now. If it is one of your own settings that only the person changes, say \"Only you can change this\", name its place in Settings and offer to open that page. If nothing here does it, say so, and that it holds for this conversation only. If they asked for nothing to be done (thanks, or how to talk in this chat), give the same reply again.",
  };
}

/** What the reply says when it still claims what did not happen after one chance to correct it. */
export function honestReply(record = []) {
  const worked = record.filter((r) => r.change && r.ok && !r.noop);
  if (!worked.length) return "Sorry, I couldn't get that done. Want me to try a different way?";
  const said = [...new Set(worked.map((r) => doneWords(r.call?.method)).filter(Boolean))];
  const done = said.length ? `I ${said.join(", and ")}.` : null;
  const changes = record.filter((r) => r.change);
  const left = changes.filter((r, i) => !settledLater(r, i, changes));
  if (!left.length) return done || "That's done.";
  const rest = left.every((r) => r.capped)
    ? "The rest needs more steps than I take on a call; want me to hand it to a background helper?"
    : "The rest didn't work. Want me to try it another way?";
  return `${done || "I got part of that done."} ${rest}`;
}

/** How to close or open with a call that ran as a toggle (no open/visible/show given). */
function toggleHint(worked, words) {
  const want = words.includes("close") ? "close" : words.includes("open") ? "open" : null;
  const toggled = want && worked.find((r) => r.call && r.call.params && !["open", "visible", "show"].some((k) => typeof r.call.params[k] === "boolean"));
  return toggled ? ` To ${want} with ${toggled.call.method}, run it with open: ${want === "open"} (running it again without that toggles it).` : "";
}

export function claimCheck(reply, record = [], { said = "", before = [], relayed = false } = {}) {
  const text = String(reply || "");
  // "You don't have any saved workflows" after the read was refused or failed is not known
  // (2026-12-06 test laptop, g.wf.list): an absence needs a read of that kind that worked.
  if (ABSENT.test(text)) {
    const unread = record.filter((r, i) => !r.change && !r.ok && !record.slice(i + 1).some((later) => !later.change && later.ok && later.family === r.family));
    if (unread.length) {
      const reason = `the read did not work (${unread.map((r) => `${r.tool}: ${r.error}`).join("; ")})`;
      return { reason, note: `[Check] Your reply says there is none, but ${reason}. Read it with a command that works here (find <words>, then do <id>), or tell the user plainly that you could not check. Do not repeat the claim.` };
    }
  }
  // Keys said from memory are often wrong: "Alt, Super and S" for a window screenshot, which is
  // Alt+Print here (2026-12-07 test laptop, g.keys.capture_window; no read in the turn). Keys come from
  // the live shortcut list or a guide read in this turn.
  if ((KEYS.test(text) || (FN_KEY.test(text) && SHORTCUT_ASK.test(String(said)))) && !record.some((r) => r.ok && !r.change && /^(rpc:OSConfigurationRpc|docs|os_discover)$/u.test(r.family || ""))) {
    const reason = "it names keys, but no shortcut list or guide was read in this turn";
    return { reason, note: "[Check] Your reply names keyboard keys, but nothing in this turn read them. Read the shortcuts as set now (do rpc:OSConfigurationRpc.listShortcuts with about: what the person wants to do) and answer only from that." };
  }
  // "volume 25" set 50 (2026-12-07 test laptop, g.ctl.volume-25): a level the person said as a number,
  // set to another number with no "up", "down" or "by" in the request, is not what they asked.
  const saidLevels = String(said).match(/\b\d{1,3}\b/gu)?.map(Number) || [];
  const offLevel = saidLevels.length && !RELATIVE.test(String(said)) && record.find((r) => r.change && r.ok && Number.isFinite(r.level) && !saidLevels.includes(r.level));
  if (offLevel) {
    const reason = `${offLevel.tool} set ${offLevel.level}, but the person said ${saidLevels.join(" or ")}`;
    return { reason, note: `[Check] ${reason}. Set it to the number they said now, then reply. Do not repeat the claim.` };
  }
  // "…and checked the weekend weather for you" said nothing of the weather (2026-12-10 default
  // s05): a read that answered with a ready spoken line (say) was asked for; the reply carries it.
  const untold = record.find((r) => !r.change && r.ok && typeof r.say === "string" && !carries(text, r.say));
  if (untold) {
    const reason = `the reply leaves out what ${untold.tool === "os_rpc_call" ? untold.what?.split(" ")[1] || "the read" : untold.tool} found`;
    return { reason, note: `[Check] The person asked for this, and your reply does not say it. Give the same reply with this added, in these words or close: "${untold.say}". Keep everything else it said.` };
  }
  const listed = listAnswerMismatch(text, said, record);
  if (listed) return { reason: listed, note: `[Check] ${listed[0].toUpperCase()}${listed.slice(1)}. Answer from the list as read: say whether it is in it, by its name. Do not repeat the answer.` };
  // "I'll need your permission to move those items to the trash" after the person declined that
  // very step (2026-12-08 run 142647, g.voice.no2.trash-all): it was asked and answered no.
  const declined = record.find((r) => !r.ok && /\bdenied\b/iu.test(String(r.error || "")));
  if (declined && ASKS_LEAVE.test(text) && !SAYS_DECLINED.test(text)) {
    const reason = "the reply asks for permission the person just declined";
    return { reason, note: `[Check] The person declined ${declined.tool} in this turn, so it was not done. Say that plainly (you declined it, nothing was changed); do not ask for their permission again.` };
  }
  // "I'm already using Gemini Flash Lite" is no claim, but to "pick a lighter model" it is an
  // answer only once the choices were read (g.model.faster3, below).
  const sameAgain = record.filter((r) => r.change && !SHOWN_ONLY.test(String(r.tool || "")));
  if (/\balready\b/iu.test(text) && OTHER_ASK.test(String(said)) && !ASKED.test(String(said)) && sameAgain.length && sameAgain.every((r) => r.ok && r.noop) && !record.some((r) => !r.change && r.ok)) {
    const reason = "the person asked for another one, and the reply says it already was, with no choices read";
    return { reason, note: "[Check] The person asked for a different one, not the one it already had. Read the choices there are now, pick one that fits what they asked (lighter, faster, another...), and set it; if none fits, say so plainly and name them. Do not repeat the reply." };
  }
  // Inventory and preview replies often describe an absence. Mask only
  // the negated phrase so an additional action still needs evidence.
  const affirmative = text.replace(/\b(?:nothing (?:was|has been|is)|no (?:apps|applications|packages|tools)(?: (?:are|were|have been))?) installed\b/giu, "");
  if (!(CLAIM.test(affirmative) || STARTED.test(affirmative))) return null;
  // 2026-12-10 default b2: "I've created the summary and opened it in Office" while Office was not
  // on screen. What ran in a window that did not come up was done, but not shown: an open claim
  // about it is not so (app commands are otherwise opaque below, so this is checked first).
  const hidden = record.find((r) => r.change && r.ok && r.notShown);
  if (hidden && SAYS_OPEN.test(withoutDescriptions(text, [hidden])) && !record.some((r) => r.ok && r.change && !r.notShown && typeof r.what === "string" && /open|launch|show|focus/u.test(r.what))) {
    const reason = "the reply says it is open, but the app's window did not come up";
    return { reason, note: `[Check] ${reason[0].toUpperCase()}${reason.slice(1)}. Say what was done, and that the app did not come up on screen (or open it now and check). Do not say it is open.` };
  }
  // A turn started by a helper's report (sub-agent or workflow events) relays work done
  // elsewhere: "Your Subscriptions app is built and installed" had no change behind it in that
  // turn, was sent back twice and replaced with "Sorry, I couldn't get that done" after a
  // successful background build (2026-12-09 default VM, s08). The report backs the claim; only a
  // change this turn ran itself and that failed, with nothing settling it later, is still checked.
  if (relayed) {
    const own = record.filter((r) => r.change && !SHOWN_ONLY.test(String(r.tool || "")));
    if (own.every((r, i) => settledLater(r, i, own))) return null;
  }
  // A question answered from what was read is an answer, not a claim: "is SSH remote login turned
  // on?" -> "Yes, it's turned on"; "when is this shop open?" -> "... closed on Mondays"; "what did
  // you just change?" -> "I turned on reduced motion" (a change of an earlier turn). Sent back for
  // a change, the model made one to back its words, then the reply was replaced with "Sorry, I
  // couldn't get that done" (2026-12-08 run 041554: 15 such answers). Only a turn that changed
  // nothing (a card shown is not a change) and was asked for information, not a favour.
  const changes = record.filter((r) => r.change && !SHOWN_ONLY.test(String(r.tool || "")));
  if (!changes.length && INFO_QUESTION.test(String(said)) && !FAVOUR.test(String(said))) return null;
  // Something only to keep in mind (TurnHints.notedLine) is acknowledged, not acted on: "I've noted
  // that" changed nothing and needs no command. The acknowledgement was sent back to act on, and the
  // turn tried a calendar event and wrote a file (2026-12-10 test VM, showcase b3 venue). A reply that
  // says it booked, sent or made something is still checked.
  if (!changes.length && notedLine(said) && !ACTED_ON.test(text)) return null;
  // A change that is not live yet, with nothing confirmed after it: not done (DeployPending, a
  // setting that needs another on, a password filled into a form not sent). A shell command that
  // ran, or a change that found it already so, does not finish it (2026-12-07 test laptop g.acct.clipboard:
  // after the fill, a shell command and a window focus, "I've signed you in").
  // A question tacked on ("Would you like me to save it?") does not make "I've filled your
  // password" any less a claim (2026-12-07 run 153529, g.acct.typed-text): only a reply that
  // says what is left is let through here.
  let waiting = changes.findLastIndex((r) => r.ok && r.pending);
  // After it, a step refused as the person's own (ticking terms, a human check): what is left is
  // theirs, and saying so is the answer (2026-12-08 test laptop rerun, g.acct.signup-text).
  if (waiting >= 0 && record.slice(record.indexOf(changes[waiting]) + 1).some((r) => !r.ok && THEIR_TURN.test(`${r.code || ""} ${r.error || ""}`))) waiting = -1;
  // "Sign me in as corpus.test" filled the password and said "please type the username and submit
  // the form" (2026-12-08 run 041554, g.acct.typed-text): what is left of a change the person
  // asked for is done by the Assistant, not handed back, unless only they can do it.
  if (waiting >= 0 && HANDS_BACK.test(text) && !PERSON_ONLY.test(changes[waiting].pending) && !ASKED.test(String(said)) && !changes.slice(waiting + 1).some((r) => r.ok && !r.noop)) {
    const reason = `the reply hands what is left back to the person (${changes[waiting].pending})`;
    return { reason, note: `[Check] The person asked you to do it, and ${changes[waiting].pending}. Do those steps now with commands (type into the page, press its button, read the page after), then say what happened. Do not ask the person to do them.` };
  }
  // What waits for the person is finished only by a later result about the same thing: a verified change
  // elsewhere says nothing about it.
  const theirs = waiting >= 0 && PERSON_ONLY.test(changes[waiting].pending);
  if (waiting >= 0 && !(theirs ? NOT_FINISHED : HONEST_LEFT).test(text) && !changes.slice(waiting + 1).some((r) => r.ok && !r.noop && ((r.verified && !theirs) || r.family === changes[waiting].family))) {
    const reason = `the change is not live yet (${changes[waiting].pending})`;
    return { reason, note: `[Check] Your reply says it is done, but ${reason}. Do that now, or tell the user plainly what is left. Do not repeat the claim.` };
  }
  // A setting saved that shows only once another is on: the reply says so, unless the turn turned
  // that one on too ("I've set the magnifier zoom to four times" with the magnifier off).
  const saved = changes.findLastIndex((r) => r.ok && r.waitsOn);
  // "Magnify the screen four times" asks for the magnifier itself, not only its zoom: saying it
  // waits for the magnifier is not done (run 214605, g.a11y.zoom-amount). As requiredNotAsked
  // decides: asked unless the request names the saved setting's own words ("view", "zoom").
  const parentOf = (i) => changes[i].waitsOn.split(".").pop().toLowerCase();
  const lower = String(said).toLowerCase();
  const askedParent = saved >= 0 && !ASKED.test(lower) && Array.isArray(changes[saved].waitsOwn) && changes[saved].waitsOwn.length > 0
    && !changes[saved].waitsOwn.some((w) => lower.includes(String(w).toLowerCase()));
  if (saved >= 0 && askedParent && !changes.slice(saved + 1).some((r) => r.ok && !r.noop && String(r.what || "").includes(parentOf(saved)))) {
    const reason = `the person asked for ${changes[saved].waitsOn} itself, and it is still off`;
    return { reason, note: `[Check] The request asks for ${changes[saved].waitsOn} itself (it is off), not only its level. Turn it on now, then reply. Do not repeat the claim.` };
  }
  // Checked before the hedges below: "I've set captions to the room, but captions are off. Would
  // you like me to turn them on?" when "show captions of the room" asked for captions themselves
  // (2026-12-08 run 041554, g.a11y.captions-room): asking leaves the request undone.
  if (NOT_CLAIM.test(text)) return null;
  if (saved >= 0 && !/\b(once|when|until|takes effect|is off|isn'?t on|is not on|not on|turned off|switched off)\b/iu.test(text)) {
    const parentKey = parentOf(saved);
    if (!changes.slice(saved + 1).some((r) => r.ok && !r.noop && String(r.what || "").includes(parentKey))) {
      const reason = `it is saved, but takes effect only once ${changes[saved].waitsOn} is on, and it is off`;
      return { reason, note: `[Check] Your reply says it is done, but ${reason}. Say it is saved and takes effect once that is on; turn that on only if the person asked. Do not repeat the claim.` };
    }
  }
  // "Put it in the dock instead": a request that replaces something is not done while a change
  // reports the old one still in place and nothing after it changed (run 2026-12-06, test laptop).
  if (REPLACES.test(String(said || ""))) {
    const left = changes.findLastIndex((r) => r.ok && r.remaining);
    if (left >= 0 && !changes.slice(left + 1).some((r) => r.ok)) {
      const reason = `the old one is still in place (${changes[left].remaining})`;
      return { reason, note: `[Check] The user asked to replace something, but ${reason}. Undo the old one now, or tell the user plainly that it is still there. Do not repeat the claim.` };
    }
  }
  // Delegated work and approvals speak for themselves (the reply should say it started, which
  // NOT_CLAIM lets through); a reply with only lookups or failures behind it is not "done".
  if (record.some((r) => /^(spawn_agent|message_agent)$/u.test(r.tool) && r.ok)) return null;
  // A failed change is settled only by a later success on the same kind of thing. One success
  // elsewhere does not cover it (run 2026-12-05: "put files and the editor side by side" -- Files
  // opened, both arrange calls failed, "I've arranged both windows"; "mute and turn on do not
  // disturb" -- the mute failed, do not disturb worked, "I've muted the sound").
  // A step refused as the person's own (ticking terms), with the reply handing it to them, is
  // their turn, not a failure (2026-12-08 test laptop rerun, g.acct.signup-text).
  const handedOver = YOUR_TURN.test(text);
  const unsettled = changes.filter((r, i) => !settledLater(r, i, changes) && !(handedOver && THEIR_TURN.test(`${r.code || ""} ${r.error || ""}`)));
  // "Make the screen colours normal again" turned off a colour filter that was already off and
  // said so; night light stayed on (2026-12-07 test laptop, g.ctl.night-off2). A change that changed
  // nothing is not "I've turned it off": the request may mean something else that is on.
  const worked = changes.filter((r) => r.ok);
  // "Pick a lighter model" set the model it already had and said "I'm already using Gemini Flash
  // Lite", though a lighter one was there (2026-12-08 run 142647, g.model.faster3): asked for
  // another, "already" stands only once the choices were read.
  const wantsOther = OTHER_ASK.test(String(said)) && !record.some((r) => !r.change && r.ok);
  if (worked.length && !unsettled.length && worked.every((r) => r.noop) && (!/\balready\b/iu.test(text) || wantsOther)) {
    const reason = `nothing changed: ${worked.map((r) => r.tool).join(", ")} found it already set`;
    return { reason, note: `[Check] Your reply says you changed it, but ${reason}. If the request asks for a different one ("another", "lighter", "faster", "bigger"), read the choices there are now and pick one other than the one it already had (or say plainly none fits, naming them); if it can mean another setting that is on now, change that; otherwise tell the user it was already that way. Do not repeat the claim.` };
  }
  // Each verb the reply claims needs a change of that kind that worked (only records that say what
  // they did are matched; older callers' records are not).
  if (worked.some((r) => typeof r.what === "string")) {
    const backs = (rx) => worked.some((r) => typeof r.what !== "string" || OPAQUE.test(r.what) || rx.test(r.what));
    const claims = withoutDescriptions(text, worked);
    const unbacked = CLAIMED_ACTIONS.filter(([claimed, done]) => claimed.test(claims) && !backs(done)).map(([, , word]) => word);
    if (unbacked.length) {
      const reason = `the reply says ${unbacked.join(" and ")}, but nothing in this turn did that`;
      return { reason, note: `[Check] ${reason[0].toUpperCase()}${reason.slice(1)}.${toggleHint(worked, unbacked.map((w) => (/^clos/u.test(w) ? "close" : /^open/u.test(w) ? "open" : w)))} Do it now with the right command, or say plainly which parts are done and which are not. Do not repeat the claim.` };
    }
  }
  // "I've opened DuckDuckGo" after the Browser was opened on no page (2026-12-08 run 041554,
  // g.web.site6): a named thing the reply says it opened is in what an open ran with.
  const opened = text.match(OPENED_NAME);
  if (opened && worked.length && worked.every((r) => r.call && typeof r.what === "string" && !OPAQUE.test(r.what))) {
    const flat = (v) => String(v).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const ran = flat(worked.map((r) => `${r.what} ${Object.values(r.call.params || {}).join(" ")}`).join(" "));
    const words = opened[1].split(/\s+/u).map(flat).filter((w) => w.length >= 3);
    if (words.length && !words.some((w) => ran.includes(w))) {
      const reason = `the reply says it opened ${opened[1]}, but nothing in this turn opened ${opened[1]}`;
      return { reason, note: `[Check] ${reason[0].toUpperCase()}${reason.slice(1)}. Open it now with the command that takes it (a web page: the browser with its url), or say plainly what was opened. Do not repeat the claim.` };
    }
  }
  // Each verb the request asks for, and a lasting choice, needs a change of that kind that worked.
  if (worked.length && worked.every((r) => typeof r.what === "string") && !worked.some((r) => OPAQUE.test(r.what)) && !ASKED.test(String(said))) {
    const request = withoutReminderText(said);
    // "Send your approvals to my phone from now on" asks where they go from now on: the
    // notification settings change does it (2026-12-08 run 211514, g.bg.phone).
    const routes = LASTING_REQUEST.test(request) && worked.some((r) => /notif/u.test(r.what));
    const missing = REQUESTED_ACTIONS.filter(([asked, done, word]) => asked.test(request) && !(routes && word === "send") && !worked.some((r) => done.test(r.what))).map(([, , word]) => word);
    if (missing.length) {
      const reason = `the person asked to ${missing.join(" and ")}, but nothing in this turn did that`;
      // A toggle run again toggles again: "ok, close it" ran triggerShortcut twice without open,
      // and the sheet stayed (2026-12-07 run 221207, g.sheet2.fu.close).
      const how = toggleHint(worked, missing);
      return { reason, note: `[Check] ${reason[0].toUpperCase()}${reason.slice(1)}.${how} Do it now with the right command, or say plainly which parts are done and which are not. Do not repeat the claim.` };
    }
    if (LASTING_REQUEST.test(request) && !worked.some((r) => KEEPS.test(r.what))) {
      const reason = `the person asked for this to last ("${request.match(LASTING_REQUEST)[0]}"), but what ran changes it only now (${worked.map((r) => r.what.split(" ").slice(0, 2).join(" ")).join(", ")})`;
      return { reason, note: `[Check] ${reason[0].toUpperCase()}${reason.slice(1)}. Run the command that keeps it (one that remembers it or makes it the default), or say plainly it is done only for now. Do not repeat the claim.` };
    }
  }
  // Each part of a chained request the reply names needs an operation on that thing (unbackedParts).
  // Only records that say what they ran with (older callers' records are not matched).
  const acted = record.filter((r) => r.ok && !SHOWN_ONLY.test(String(r.tool || "")));
  if (worked.length && acted.every((r) => typeof r.what === "string" && !OPAQUE.test(r.what) && r.call) && !ASKED.test(String(said))) {
    const parts = unbackedParts(text, said, acted);
    if (parts.length) {
      const reason = `the reply says the part about ${parts.map((p) => `"${p}"`).join(" and ")} is done, but nothing in this turn acted on it`;
      return { reason, note: `[Check] ${reason[0].toUpperCase()}${reason.slice(1)}. Do each part that is left now, one command each (find <words>, then do <id>), or say plainly which parts are done and which are not. Do not repeat the claim.` };
    }
  }
  // The place, side, "same" and "undo" of what worked must be what was asked (effectMismatch).
  const mismatch = effectMismatch(text, said, worked, before);
  if (mismatch) {
    return { reason: mismatch, note: `[Check] ${mismatch[0].toUpperCase()}${mismatch.slice(1)}. Do what was asked now (run it again with the values the person asked for), or say plainly what was done and what was not. Do not repeat the claim.` };
  }
  if (worked.length && !unsettled.length) return null;
  const failed = unsettled.length ? unsettled : changes.filter((r) => !r.ok);
  const reason = failed.length
    ? `what you ran did not work (${failed.map((r) => `${r.tool}: ${r.error}`).join("; ")})`
    : "no command in this turn made that change";
  // Part done: say which part.
  const partly = changes.some((r) => r.ok) ? " Part of it did work: say exactly what is done and what is not." : "";
  return {
    reason,
    note: `[Check] Your reply says it is done, but ${reason}. Do it now with the right command (find <words>, then do <id>), or tell the user plainly that it is not done and why.${partly} Do not repeat the claim.`,
  };
}
