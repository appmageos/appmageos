// What each kind of agent may do. Every agent has the one `os` tool, so the tool list
// never changes and the provider's prompt cache holds; grants decide which commands help lists
// and which ones run ("!pattern" takes commands back out).
import { OS_TOOL } from "./DirectTools.js";

/** Voice: quick, safe things done now; anything longer goes to a background agent. */
export const VOICE_GRANTS = Object.freeze([
  "voice *", "calendar *", "contacts *", "chat list", "chat messages", "chat search", "media *", "record *", "wallpaper change", "controls *",
  "web *", "memory *", "docs *", "ui arrange", "files read", "files list", "files find", "files named",
  // Run 27: without these, "make a file that says..." went to the raw write RPC with a
  // guessed path. They still ask for approval (destructive), like any change on a call.
  "files write", "files edit",
  // Round 3: folders, moves, copies and renames (never replace anything) run on a call too.
  "files mkdir", "files move", "files copy", "files rename",
  // The catalogue (find, caps, do) replaces app search/plan/run and contract lookups.
  "find", "caps", "do",
  "agent spawn", "agent subagents list", "agent subagents message", "agent subagents stop",
  // "which accounts do I have" (labels only) and "show me my password" (Wallet shows it
  // to the person behind its own approval; the model never sees it) answer on a call. Generating
  // stays with a helper. A fill needs the person’s tab and uses the same gate as text. Unlisted (~): the voice prompt's budget
  // has no room; the per-message hints offer them when asked.
  "~secrets list", "~secrets show", "~secrets fill",
  // 2026-12-09 default (s04b): "start a ten minute timer" on a call answered "there's no clock
  // app" -- timers and reminders (scheduled wake-ups) were not runnable on a call. Unlisted: the
  // hints offer them when asked.
  "~agent triggers create", "~agent triggers list", "~agent triggers cancel",
  // On a call Spark moves with voice spark (VOICE_GUIDE); the avatar namespace did the same and
  // cost the prompt a line (2026-12-16). Still runnable; the hints offer it when asked.
  "~avatar *",
]);

const NOT_ON_A_CALL = ["!voice *", "!call *"];

export const PROFILES = Object.freeze({
  voice: { id: "voice", tools: [OS_TOOL], grants: VOICE_GRANTS, notGrantedHint: "Not available on a call. If \"instead\" lists an entry, do that now. Otherwise do not look for another way: hand it over now with os({\"cmd\":\"agent spawn\",\"args\":{\"task\":\"<the user's request, complete>\"}}), say so in one sentence, and keep talking." },
  text: { id: "text", tools: [OS_TOOL], grants: ["*", "!agent report", ...NOT_ON_A_CALL] },
  background: { id: "background", tools: [OS_TOOL], grants: ["*", ...NOT_ON_A_CALL] },
  // Phone calls talk to someone else: no memory, files or shell; only the call itself.
  phone: { id: "phone", tools: [OS_TOOL], grants: ["call *"], notGrantedHint: "Only this call's own commands are available on a phone call." },
});

/** Picks the profile from the conversation. Phone threads are voip-*, sub-agents are children. */
export function profileFor(scope = {}, { isChild = () => false } = {}) {
  const threadId = String(scope.threadId || "");
  if (threadId.startsWith("voip-")) return PROFILES.phone;
  if (scope.voiceMode) return PROFILES.voice;
  if (isChild(threadId)) return PROFILES.background;
  return PROFILES.text;
}
