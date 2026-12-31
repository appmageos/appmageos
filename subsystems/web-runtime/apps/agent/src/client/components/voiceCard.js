// voiceCard -- what the Assistant's voice shows at this moment (design §2): the state, the
// caption, an approval, what the Assistant put on screen. Pure, so it is tested without a DOM;
// AssistantIsland draws it in the pill that grows out of the orb (AssistantVoiceOverlay).

/** The Voice conversation: where every voice call talks (the wake word, the avatar, the shortcut). */
export const VOICE_THREAD_ID = "avatar-live";

/** The full window's size; app.json launch.width/height say the same (a test keeps them equal). */
export const NORMAL_SIZE = Object.freeze({ width: 720, height: 680 });

const INLINE_BLOCKED_TOOLS = new Set(["secret_type", "secret_env", "run_privileged"]);

function lastSentence(text) {
  const clean = String(text || "").replace(/\s+/gu, " ").trim();
  if (!clean) return "";
  const parts = clean.match(/[^.!?。！？]+[.!?。！？]*/gu) || [clean];
  const last = parts.map((p) => p.trim()).filter(Boolean).at(-1) || clean;
  return last.length > 160 ? `…${last.slice(-159)}` : last;
}

function shorten(text) {
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

function lastLine(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "voice_session") {
      const ex = (m.exchanges || []).filter((e) => e?.content);
      const e = ex.at(-1);
      if (e) return { kind: e.role === "user" ? "user" : "assistant", text: String(e.content).replace(/\s+/gu, " ").trim(), interim: Boolean(e.isInterim) };
      // A session that just started (wake word, avatar) has nothing said yet: the card starts
      // blank rather than showing an earlier session's last line.
      if (m.sessionActive) break;
      continue;
    }
    if (m?.role === "assistant" && m.content) return { kind: "assistant", text: String(m.content).replace(/\s+/gu, " ").trim(), interim: false };
    // A delivered steer is drawn inside the reply and is listed after it; the reply
    // is the latest line, not the correction.
    if (m?.role === "user" && m.steered) continue;
    if (m?.role === "user" && m.content) return { kind: "user", text: String(m.content).trim().slice(0, 160), interim: false };
  }
  return { kind: null, text: "", interim: false };
}

/**
 * The reply as it is spoken, split for the caption: words already said, the word
 * being said, and the rest. `charIndex` comes from the server (SpokenWordsTracker); it points
 * into `text`. A position inside a word highlights that word; between words, the next one.
 */
export function spokenCaption(text, charIndex) {
  const clean = String(text || "");
  if (!clean.trim()) return null;
  const at = Math.max(0, Math.min(clean.length, Number(charIndex) || 0));
  if (at >= clean.length) return { said: clean, word: "", rest: "", done: true };
  let start = at;
  // Between words: the next word is the one coming.
  while (start < clean.length && /\s/u.test(clean[start])) start++;
  while (start > 0 && !/\s/u.test(clean[start - 1])) start--;
  let end = start;
  while (end < clean.length && !/\s/u.test(clean[end])) end++;
  return { said: clean.slice(0, start), word: clean.slice(start, end), rest: clean.slice(end), done: false };
}

// The card is for everyday eyes (2026-12-10 showcase frames: "Method: CalendarRpc.updateEvent" under
// the plain description). Lines naming a method, tool, command or raw input stay in the full window.
const TECHNICAL_LINE = /^(method|tool|command|cmd|params?|parameters|arguments?|args|input|id|rpc)\s*:|\b[A-Z]\w*(?:Rpc|Service)\.\w+|\b(?:rpc|app|setting|cmd):[\w.-]+|[{}[\]]|^\s*"\w+"\s*:/iu;

/** The plain lines of an approval's input, in full (the pill scrolls), or "" (internals are left to the full
 * window). Lines inside a JSON block (an argument list: "Priya", in s05's message step) are raw arguments too,
 * not only its first line. */
export function plainApprovalDetail(formattedInput) {
  let depth = 0;
  const plain = [];
  for (const raw of String(formattedInput || "").split("\n")) {
    const line = raw.trim();
    const inside = depth > 0;
    depth = Math.max(0, depth + (line.match(/[{[]/gu) || []).length - (line.match(/[}\]]/gu) || []).length);
    if (!line || inside || TECHNICAL_LINE.test(line)) continue;
    plain.push(line);
  }
  return plain.join("\n");
}

/** The card for this moment. */
export function voiceCardView({ voiceModeEnabled = false, voiceStatus = "idle", voiceMuted = false, soundOff = false, voiceModelStatus = null, voiceStep = null, backgroundAgents = 0, typing = false, messages = [], pendingApproval = null, subAgentApprovals = [], shown = null, spoken = null } = {}) {
  // A sub-agent of this conversation asks through the same card (it has no window of its own
  // on a call); the conversation's own approval comes first.
  const subAgentAsks = !pendingApproval && subAgentApprovals.length > 0;
  if (subAgentAsks) pendingApproval = subAgentApprovals[0];
  let state;
  if (pendingApproval) state = "approval";
  else if (!voiceModeEnabled) state = "idle";
  else if (voiceModelStatus) state = "preparing";
  else if (voiceStatus === "connecting") state = "connecting";
  else if (voiceStatus === "thinking" || voiceStatus === "processing") state = "thinking";
  else if (voiceStatus === "speaking") state = "speaking";
  else state = voiceMuted ? "muted" : "listening";
  // A step running (a search, a file, an app) is "working", shown with its name;
  // the model writing its reply is "thinking".
  if (state === "thinking" && voiceStep) state = "working";
  const line = lastLine(messages);
  let approval = null;
  if (pendingApproval) {
    // A root command is told in plain words (its description); the script is in the full window.
    const detail = pendingApproval.toolName === "run_privileged" ? "" : plainApprovalDetail(pendingApproval.formattedInput);
    approval = {
      id: pendingApproval.approvalId || pendingApproval.id || null,
      // In full: the pill grows, then scrolls inside, with Approve / Deny always in view.
      title: String(pendingApproval.description || pendingApproval.toolName || ""),
      detail,
      // Nobody could check the words: say so here, the script is in the full window.
      unchecked: Boolean(pendingApproval.descriptionUnchecked),
      onceOnly: Boolean(pendingApproval.onceOnly),
      folderYes: Boolean(pendingApproval.folderYes),
      inline: !pendingApproval.elevation && !pendingApproval.descriptionUnchecked && !pendingApproval.filesChanged && !pendingApproval.cut && !pendingApproval.windowOnly && !INLINE_BLOCKED_TOOLS.has(pendingApproval.toolName),
      subAgent: subAgentAsks,
      // Still waiting from a request before this call (it is never silently dropped; a new request withdraws it).
      earlier: Boolean(pendingApproval.earlier),
    };
  }
  return {
    state,
    // While it speaks, the sentence being said; otherwise the whole last line, shortened.
    caption: line.kind === "assistant" && state === "speaking" ? lastSentence(line.text) : shorten(line.text),
    captionKind: line.kind,
    // The whole reply with the spoken word marked, while it is the latest line.
    spokenWords: line.kind === "assistant" && spoken?.text ? spokenCaption(spoken.text, spoken.charIndex) : null,
    interim: line.interim,
    typing: Boolean(typing),
    step: state === "working" ? voiceStep : null, // The label under the orb
    // The mic stays open while it works: what the user says joins the running turn.
    // With the computer's sound off its answers are only read, which comes first.
    hint: voiceModeEnabled && soundOff ? "Sound is off" : state === "thinking" || state === "working" ? "You can still talk to add or change something" : null,
    soundOff: Boolean(voiceModeEnabled && soundOff),
    background: Math.max(0, Number(backgroundAgents) || 0),
    primary: state === "speaking" ? "interrupt" : (voiceModeEnabled ? "mute" : "talk"),
    approval,
    // The approval comes first; what the Assistant showed waits under it.
    shown: approval ? null : shown,
    // The pill widens for an approval or shown content (and while typing, AssistantIsland).
    wide: Boolean(approval || shown || typing),
    percent: voiceModelStatus?.percent ?? null,
  };
}
