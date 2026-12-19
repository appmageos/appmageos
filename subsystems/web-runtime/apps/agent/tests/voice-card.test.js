// What the Assistant's voice pill (grown out of the panel orb) shows follows the voice
// state, the conversation's last lines and the pending approval.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.location = globalThis.location || { pathname: "/agent", search: "", hash: "" };
globalThis.window = globalThis.window || globalThis;

const { voiceCardView, NORMAL_SIZE, VOICE_THREAD_ID } = await import("../src/client/components/voiceCard.js");

const session = (exchanges) => ({ role: "voice_session", exchanges });

test("listening shows the live words; speaking shows the reply's last sentence", () => {
  let v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", messages: [session([{ role: "user", content: "turn the volume down a b", isInterim: true }])] });
  assert.equal(v.state, "listening");
  assert.equal(v.caption, "turn the volume down a b");
  assert.equal(v.captionKind, "user");
  v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "speaking", messages: [session([{ role: "user", content: "volume" }, { role: "assistant", content: "Done. Volume is at 30%. Want me to pause the video too?" }])] });
  assert.equal(v.state, "speaking");
  assert.equal(v.caption, "Want me to pause the video too?");
  assert.equal(v.primary, "interrupt");
  assert.equal(v.wide, false);
});

test("root work asked during a call reads as its plain words, without the script", () => {
  const { approval } = voiceCardView({ voiceModeEnabled: true, messages: [], pendingApproval: { id: "a", toolName: "run_privileged", description: "Installs the printing service.", formattedInput: "set -e\npacman -S cups" } });
  assert.deepEqual([approval.title, approval.detail, approval.inline], ["Installs the printing service.", "", false]);
});

test("root work whose description nobody could check is not answered on the pill", () => {
  const { approval } = voiceCardView({ voiceModeEnabled: true, messages: [], pendingApproval: { id: "a", toolName: "run_shell_command", description: "x", descriptionUnchecked: true } });
  assert.deepEqual([approval.unchecked, approval.inline], [true, false]);
});

test("connecting and model download are their own states; voice off is idle with the last reply", () => {
  assert.equal(voiceCardView({ voiceModeEnabled: true, voiceStatus: "connecting", messages: [] }).state, "connecting");
  assert.equal(voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", voiceModelStatus: { phase: "download", percent: 40 }, messages: [] }).state, "preparing");
  const v = voiceCardView({ voiceModeEnabled: false, voiceStatus: "idle", messages: [{ role: "assistant", content: "All set." }] });
  assert.equal(v.state, "idle");
  assert.equal(v.caption, "All set.");
  assert.equal(v.primary, "talk");
});

test("muted while listening says so", () => {
  const v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", voiceMuted: true, messages: [] });
  assert.equal(v.state, "muted");
});

test("a pending approval widens the pill; a password one sends you to the full window", () => {
  const approval = { id: "a1", toolName: "run_shell_command", description: "Delete 14 old installers", formattedInput: "rm ~/Downloads/*.AppImage\nUntil this task is done" };
  let v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", messages: [], pendingApproval: approval });
  assert.equal(v.state, "approval");
  assert.equal(v.wide, true);
  assert.equal(v.approval.title, "Delete 14 old installers");
  assert.equal(v.approval.detail, "rm ~/Downloads/*.AppImage\nUntil this task is done");
  assert.equal(v.approval.inline, true);
  const long = Array.from({ length: 30 }, (_, i) => `rm ~/Downloads/installer-${i}.AppImage`).join("\n");
  v = voiceCardView({ voiceModeEnabled: true, messages: [], pendingApproval: { ...approval, description: "D".repeat(300), formattedInput: long } });
  assert.equal(v.approval.detail, long, "the whole command, not a cut-off preview (the pill scrolls)");
  assert.equal(v.approval.title.length, 300);
  v = voiceCardView({ voiceModeEnabled: false, messages: [], pendingApproval: { ...approval, elevation: "agent.run-privileged" } });
  assert.equal(v.approval.inline, false, "administrator rights: the full window (system password dialog)");
  v = voiceCardView({ messages: [], pendingApproval: { toolName: "secret_type", description: "Type the password", args: {} } });
  assert.equal(v.approval.inline, false, "a credential card is never handled in mini");
});

test("something shown widens the pill; an approval takes its place until answered", () => {
  const shown = { id: "s1", kind: "list", title: "Options", items: ["A", "B"] };
  let v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "speaking", messages: [], shown });
  assert.equal(v.shown, shown);
  assert.equal(v.wide, true);
  v = voiceCardView({ voiceModeEnabled: true, messages: [], shown, pendingApproval: { toolName: "write_file", description: "Save it" } });
  assert.equal(v.shown, null);
  assert.equal(v.wide, true);
});

test("typing opens the type box under the caption and widens the pill", () => {
  const v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", typing: true, messages: [{ role: "assistant", content: "Paused. Anything else?" }] });
  assert.equal(v.typing, true);
  assert.equal(v.caption, "Paused. Anything else?");
  assert.equal(v.wide, true);
});

test("after a steered turn the caption is the reply, not the correction listed after it", () => {
  const v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", messages: [
    { role: "user", content: "List Pictures" },
    { role: "assistant", content: "Your Music folder has one file." },
    { role: "user", content: "Actually, use Music.", steered: true },
  ] });
  assert.equal(v.caption, "Your Music folder has one file.");
  assert.equal(v.captionKind, "assistant");
});

// Spoken-word captions.
import { spokenCaption } from "../src/client/components/voiceCard.js";

test("spokenCaption marks the word being said", () => {
  const text = "Your largest download is the Arch ISO.";
  assert.deepEqual(spokenCaption(text, 0), { said: "", word: "Your", rest: " largest download is the Arch ISO.", done: false });
  assert.deepEqual(spokenCaption(text, 7), { said: "Your ", word: "largest", rest: " download is the Arch ISO.", done: false });
  // Between words: the next word.
  assert.equal(spokenCaption(text, 4).word, "largest");
  assert.deepEqual(spokenCaption(text, text.length), { said: text, word: "", rest: "", done: true });
  assert.equal(spokenCaption("", 3), null);
});

test("the card shows the whole spoken reply, not the last sentence, while it is the latest line", () => {
  const spoken = { text: "First sentence here. Second one follows.", charIndex: 3 };
  const messages = [{ role: "assistant", content: "First sentence here. Second one follows." }];
  const v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "speaking", messages, spoken });
  assert.equal(v.spokenWords.word, "First");
  assert.equal(v.spokenWords.said + v.spokenWords.word + v.spokenWords.rest, spoken.text);
  // Once the user talks, their line is the caption again.
  const after = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", spoken,
    messages: [...messages, { role: "user", content: "thanks" }] });
  assert.equal(after.spokenWords, null);
});

test("a fresh wake starts with a blank caption, not the previous session's last line", () => {
  const before = [
    { role: "user", content: "record my voice for five seconds" },
    { role: "voice_session", sessionActive: false, exchanges: [{ role: "assistant", content: "The five-second voice recording task was interrupted when the Assistant restarted." }] },
  ];
  const fresh = { role: "voice_session", sessionActive: true, exchanges: [] };
  let v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", messages: [...before, fresh] });
  assert.equal(v.caption, "");
  assert.equal(v.captionKind, null);
  // Once the user speaks, their words show.
  fresh.exchanges.push({ role: "user", content: "what's the time", isInterim: true });
  v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", messages: [...before, fresh] });
  assert.equal(v.caption, "what's the time");
  // An ended session with nothing said still falls back to the last real line.
  v = voiceCardView({ voiceModeEnabled: false, messages: [...before, { role: "voice_session", sessionActive: false, exchanges: [] }] });
  assert.match(v.caption, /interrupted/u);
});

test("a sub-agent's approval shows on the voice card, so a call can answer it", () => {
  const request = { id: "ap-1", rootThreadId: "avatar-live", subAgentId: "sa-1", toolName: "request_permissions", description: "Append the budget summary in Office and save it" };
  let v = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", subAgentApprovals: [request] });
  assert.equal(v.state, "approval");
  assert.equal(v.approval.id, "ap-1");
  assert.equal(v.approval.subAgent, true);
  assert.equal(v.approval.inline, true);
  assert.match(v.approval.title, /budget summary/u);
  // The conversation's own approval comes first.
  v = voiceCardView({ voiceModeEnabled: true, pendingApproval: { approvalId: "own", toolName: "write_file" }, subAgentApprovals: [request] });
  assert.equal(v.approval.id, "own");
  assert.equal(v.approval.subAgent, false);
  // One that needs the system password opens the full window instead.
  v = voiceCardView({ voiceModeEnabled: true, subAgentApprovals: [{ ...request, elevation: "root" }] });
  assert.equal(v.approval.inline, false);
});

test("A running step is 'working' with its name; the mic hint and background count show", () => {
  const base = { voiceModeEnabled: true, voiceStatus: "thinking" };
  const thinking = voiceCardView(base);
  assert.equal(thinking.state, "thinking");
  assert.match(thinking.hint, /still talk/);
  const working = voiceCardView({ ...base, voiceStep: "Searching the web", backgroundAgents: 2 });
  assert.equal(working.state, "working");
  assert.equal(working.step, "Searching the web");
  assert.equal(working.background, 2);
  const listening = voiceCardView({ voiceModeEnabled: true, voiceStatus: "listening", voiceStep: "Searching the web", backgroundAgents: 1 });
  assert.equal(listening.state, "listening");
  assert.equal(listening.step, null);
  assert.equal(listening.hint, null);
  assert.equal(listening.background, 1, "background agents show in every state");
});

// The Assistant has no mini window: its compact surface is the voice overlay it contributes to the
// desktop's system overlay. Its window declares only the full size.
test("the manifest declares only the full window and contributes the voice overlay", async () => {
  const { readFile } = await import("node:fs/promises");
  const manifest = JSON.parse(await readFile(new URL("../app.json", import.meta.url), "utf8"));
  const launch = manifest.launch;
  assert.equal(launch.mini, undefined, "no launch.mini");
  assert.deepEqual(Object.keys(launch.window?.modes || {}), ["normal"], "no mini mode");
  assert.deepEqual({ width: launch.width, height: launch.height }, { ...NORMAL_SIZE });
  assert.ok(manifest.contributions.some((c) => c.kind === "component" && c.host === "shell:system_overlay" && c.entry.export === "AssistantVoiceOverlay"));
  assert.equal(VOICE_THREAD_ID, "avatar-live");
});

// The voice surface's own Close is the only way to close it with voice off; no rule may hide it.
test("the pill's Close and Open stay visible with voice off", async () => {
  const { ISLAND_STYLES } = await import("../src/client/components/AssistantIsland.js");
  const rules = ISLAND_STYLES.replace(/\/\*[\s\S]*?\*\//g, "").split("}").map((r) => r.trim());
  const hiding = rules.filter((r) => /\.aga-vc-(end|expand)\b[^{]*\{[^]*display:\s*none/.test(r));
  assert.deepEqual(hiding, [], "no rule hides the pill's Close or Open");
  assert.match(ISLAND_STYLES, /\.aiv-pill\[data-pinned="true"\] \.aga-vc-controls/, "with voice off the controls are pinned out");
});

// 2026-12-10 showcase frames: the voice card's approval showed "Method: CalendarRpc.updateEvent"
// under its plain description. Internals stay in the full window.
test("regression: the voice card's approval never shows a method or raw input", () => {
  const approval = { id: "a2", toolName: "os_rpc_call", description: "Move Team sync to tomorrow at 3 PM", formattedInput: "Method: CalendarRpc.updateEvent\n{\"eventId\":\"e42\"}" };
  const v = voiceCardView({ voiceModeEnabled: true, pendingApproval: approval });
  assert.equal(v.approval.title, "Move Team sync to tomorrow at 3 PM");
  assert.equal(v.approval.detail, "");
  const plain = voiceCardView({ voiceModeEnabled: true, pendingApproval: { ...approval, formattedInput: "Method: CalendarRpc.updateEvent\nTeam sync, Thursday 3 PM" } });
  assert.equal(plain.approval.detail, "Team sync, Thursday 3 PM", "a plain line after it is kept");
});
