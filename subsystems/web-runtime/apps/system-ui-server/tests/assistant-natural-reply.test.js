// ASSIST-natural (2026-12-10 owner, showcase s04): every voice reply read "One moment. The desktop
// now looks like Windows, in the Slate look. It's verified." or "That's confirmed on the system."
// Replies talk like a person: what changed in plain words, a word or a few when that is enough, no
// filler line before the answer, and no talk of checking unless it failed or the person asked.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { naturalReply } from "../src/server/ai/tools/PlainReply.js";
import { stepLabel } from "../src/server/core/voice/stepLabels.js";
import { buildAgentPrompt, VOICE_GUIDE, REPLY_STYLE, OS_GUIDE } from "../src/server/ai/prompts/AgentPrompts.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const STYLE = { cmd: "do rpc:OSConfigurationRpc.setDesktopStyle", args: { style: "windows" } };
/** The phrasing a final reply after a successful action must not carry. */
const STOCK = /it'?s verified|confirmed on the system|^\s*one moment/iu;

/** A turn: optional words, the style switch (its result), then the model's final reply. */
function loopWith({ voiceMode = false, before = "", reply, result }) {
  const streams = [
    [...(before ? [{ type: "text_delta", content: before }] : []),
      { type: "tool_call_start", index: 0, callId: "c1", toolName: "os" }, { type: "tool_call_delta", index: 0, argumentChunk: JSON.stringify(STYLE) }],
    [{ type: "text_delta", content: reply.slice(0, 20) }, { type: "text_delta", content: reply.slice(20) }],
  ];
  let n = 0;
  const inference = {
    async *streamChat() {
      for (const event of streams[Math.min(n++, streams.length - 1)]) yield event;
      yield { type: "done", reason: "stop" };
    },
    chat: async () => { throw new Error("streamed turns only"); },
  };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.toolRegistry.sandbox = false;
  loop.oneCallFinishEnabled = false;
  loop.policyByThread.set("t1", { mode: "auto", profile: DEFAULT });
  loop._rpcRisk = new Map([["OSConfigurationRpc.setDesktopStyle", { risk: "read" }]]);
  loop.toolRegistry._osRpcCall = async () => result;
  const deltas = [];
  const turn = (text) => loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode, onTextDelta: (d) => deltas.push(d),
    homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "natural-reply-")) }, text);
  return { turn, deltas };
}

const SWITCHED = { ok: true, verified: true, changed: true, observed: { style: "slate", name: "Slate", looksLike: "windows" } };

test("after a successful change the reply drops the filler line and the talk of checking", async () => {
  const { turn, deltas } = loopWith({ voiceMode: true, reply: "One moment. The desktop now looks like Windows, in the Slate look. It's verified.", result: SWITCHED });
  const outcome = await turn("make it look like windows");
  assert.equal(outcome.message.content, "The desktop now looks like Windows, in the Slate look.");
  assert.doesNotMatch(outcome.message.content, STOCK);
  assert.equal(deltas.join(""), "The desktop now looks like Windows, in the Slate look.", "only the answer is said");
});

test("a voice filler line before the step is not said", async () => {
  const { turn, deltas } = loopWith({ voiceMode: true, before: "One moment.", reply: "Windows it is.", result: SWITCHED });
  await turn("make it look like windows");
  assert.equal(deltas.join(""), "Windows it is.");
});

test("a typed reply that is only check talk becomes one word", () => {
  assert.equal(naturalReply("That's confirmed on the system.", { said: "switch to windows", changed: true }).text, "Done.");
  assert.equal(naturalReply("Done, it's moved to 3 pm, and it's verified.", { said: "move my dentist to 3", changed: true }).text, "Done, it's moved to 3 pm.");
  assert.equal(naturalReply("The accent is blue now (verified).", { changed: true }).text, "The accent is blue now.");
});

test("a failure is still said, and checking is kept when the person asked about it", async () => {
  const failed = "I couldn't verify the change: the desktop still has the Ubuntu look. Try installing Slate from App Center.";
  assert.equal(naturalReply(failed, { said: "make it look like windows", changed: false }).text, failed);
  assert.equal(naturalReply("Yes, it's verified.", { said: "did you verify it?", changed: true }).text, "Yes, it's verified.");
  const { turn } = loopWith({ reply: failed, result: { ok: false, code: "NOT_INSTALLED", error: "Slate is in App Center but not installed." } });
  assert.equal((await turn("make it look like windows")).message.content, failed);
});

test("no spoken filler before a local step; a network wait still gets a line", () => {
  assert.equal(stepLabel({ toolName: "os", args: STYLE }).preamble, null);
  assert.equal(stepLabel({ toolName: "os", args: { cmd: "calendar move dentist --to 15:00" } }).preamble, null);
  assert.equal(stepLabel({ toolName: "os", args: { cmd: "settings set appearance.accent blue" } }).preamble, null);
  assert.equal(stepLabel({ toolName: "os", args: { cmd: "web search weather in paris" } }).preamble, "Let me look that up.");
  assert.equal(stepLabel({ toolName: "os", args: { cmd: "do rpc:CalendarRpc.listEvents" } }).label, "Checking your calendar");
});

test("the prompts ask for natural, short replies in text and voice", () => {
  for (const guide of [VOICE_GUIDE, REPLY_STYLE]) {
    assert.match(guide, /"Done\."/u);
    assert.match(guide, /no talk of checking/u);
    assert.match(guide, /did not work is always said/u);
  }
  assert.match(VOICE_GUIDE, /one sentence, two at most/u);
  assert.match(OS_GUIDE, /never tell the person it was verified or confirmed/u);
  const commands = { quickReference: () => "", exampleCall: () => null };
  const voice = buildAgentPrompt({ profile: { id: "voice", grants: [] }, commands });
  assert.doesNotMatch(voice, /It's verified|confirmed on the system/u);
});

// 2026-12-10 s05b, Haiku: "I zipped last month's (November 2026) invoices (10 files) into
// November-2026-invoices.zip in your Invoices folder. The December invoices aren't included. I
// haven't opened the archive to check its contents." What it did not look at is not news.
test("after a change, talk of what was not opened or checked is dropped; a failure is kept", () => {
  const zipped = "I zipped last month's invoices (10 files) into November-2026-invoices.zip in your Invoices folder.";
  assert.equal(naturalReply(`${zipped} I haven't opened the archive to check its contents.`, { said: "zip last month's invoices", changed: true }).text, zipped);
  assert.equal(naturalReply("The folder is zipped, but I haven't checked what's inside.", { changed: true }).text, "The folder is zipped.");
  const failed = "I couldn't open the archive: it is damaged.";
  assert.equal(naturalReply(failed, { changed: true }).text, failed);
  const nothing = "I didn't check the archive because it isn't there.";
  assert.equal(naturalReply(nothing, { changed: false }).text, nothing, "without a change that worked it is the answer");
  assert.match(REPLY_STYLE, /What you did not do, check or open is said only when the person would expect it or it matters/u);
  assert.match(VOICE_GUIDE, /What you did not do, check or open/u);
});
