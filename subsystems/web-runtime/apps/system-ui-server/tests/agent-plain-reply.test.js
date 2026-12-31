// Plain replies (2026-12-09): typed replies to everyday requests named commands,
// raw fields and internal limits ("Note that `wallpaper change` picks the next wallpaper...",
// "its status is `READY`"), and "put a weather widget on my desktop" said "I've placed it" when
// one was already there. Replies say what changed in plain words; technical work keeps detail.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAgentPrompt, TEXT_GUIDE, VOICE_GUIDE } from "../src/server/ai/prompts/AgentPrompts.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { claimCheck, recordOf, familyOf } from "../src/server/ai/tools/ClaimCheck.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { PROFILES } from "../src/server/ai/tools/AgentProfiles.js";

const plainModule = await import("../src/server/ai/tools/PlainReply.js").catch(() => ({}));
const plainReply = (...a) => { assert.equal(typeof plainModule.plainReply, "function", "PlainReply.plainReply exists"); return plainModule.plainReply(...a); };
const technicalContext = (...a) => { assert.equal(typeof plainModule.technicalContext, "function", "PlainReply.technicalContext exists"); return plainModule.technicalContext(...a); };
const COMMANDS = ["wallpaper change", "files read", "calendar today"];

test("the typed prompt asks for plain outcomes, keeps detail for technical work and explains the modes", () => {
  const commands = createCommandRegistry({});
  const text = buildAgentPrompt({ profile: PROFILES.text, commands });
  assert.match(text, /## How you reply/u);
  assert.match(text, /what changed and what it means for the person/u);
  assert.match(text, /Leave out commands, method or setting ids, field names/u);
  assert.match(text, /Already as asked: say so warmly/u);
  assert.match(text, /only when the person asks for it or works in a technical place: code in Projects, the terminal/u);
  assert.match(text, /everyday things the person.s profile allows .* just happen; for anything else, Assisted asks them first, and Auto has a second AI check/u);
  assert.match(TEXT_GUIDE, /"Open" or "show me" an app, a file, a person or a place/u);
  // The voice and background prompts keep their own size and style.
  assert.doesNotMatch(buildAgentPrompt({ profile: PROFILES.voice, commands }), /## How you reply/u);
  assert.doesNotMatch(buildAgentPrompt({ profile: PROFILES.background, commands }), /## How you reply/u);
  assert.doesNotMatch(VOICE_GUIDE, /## How you reply/u);
});

test("sentences naming commands, ids or raw fields are dropped; the outcome stays", () => {
  const owner = plainReply("I've changed your wallpaper to a new picture. Note that `wallpaper change` picks the next wallpaper from your sources.", { commands: COMMANDS });
  assert.equal(owner.text, "I've changed your wallpaper to a new picture.");
  assert.equal(owner.rewrite, false);
  const ready = plainReply("The Experience Center is open. The session for the solar system experience is running and its status is `READY`.", { commands: COMMANDS });
  assert.equal(ready.text, "The Experience Center is open.");
  const ids = plainReply("Your accent colour is green now. I used setting:appearance.accent via OSConfigurationRpc.setSetting.");
  assert.equal(ids.text, "Your accent colour is green now.");
  const field = plainReply("The widget is on your desktop. The result said alreadyPlaced: true.");
  assert.equal(field.text, "The widget is on your desktop.");
});

test("plain names and the person's own file places stay; code marks around them go", () => {
  assert.equal(plainReply("Your wallpaper is now `Calm Night`.").text, "Your wallpaper is now Calm Night.");
  assert.equal(plainReply("I saved the screenshot to `~/Pictures/Screenshot.png`.").text, "I saved the screenshot to ~/Pictures/Screenshot.png.");
  const hidden = plainReply("Done, dark mode is on. I edited `~/.config/appmage/appearance.json` for it.");
  assert.equal(hidden.text, "Done, dark mode is on.");
  // Fenced code is something the person asked for: untouched.
  const fenced = "Here it is:\n```\nos-cfg rpc call X.y\n```";
  assert.equal(plainReply(fenced).text, fenced);
  assert.equal(plainReply("Done, the volume is at 30 now.").text, "Done, the volume is at 30 now.");
});

test("a reply with nothing plain left is written again", () => {
  const out = plainReply("I ran `wallpaper change`.", { commands: COMMANDS });
  assert.equal(out.rewrite, true);
});

test("technical work keeps its detail: asked for, a developer window in front, or the conversation so far", () => {
  assert.equal(technicalContext({ said: "Change my wallpaper to something calm and dark" }), false);
  assert.equal(technicalContext({ said: "Make my accent colour green", front: "org.appmage.Settings" }), false);
  assert.equal(technicalContext({ said: "which command did you run for that?" }), true);
  assert.equal(technicalContext({ said: "write a python script that renames my photos" }), true);
  assert.equal(technicalContext({ said: "fix the failing test", front: "org.appmage.Terminal" }), true);
  assert.equal(technicalContext({ said: "and the next one", history: [{ role: "user", content: "debug the build error in my repo" }] }), true);
  assert.equal(technicalContext({ said: "open files", coding: true }), true);
});

test("a change that found it already there is no change: the reply may not say it placed it", () => {
  const envelope = { ok: true, method: "UserExtensionRpc.placeDesktopWidget", dispatched: true, verified: false,
    result: { ok: true, verified: true, widget: "Clock & Weather", type: "clock", observed: { onDesktop: 1, alreadyPlaced: true } } };
  const record = [recordOf("os_rpc_call", "local-write", envelope, familyOf("os_rpc_call", { method: envelope.method }))];
  assert.equal(record[0].noop, true);
  const check = claimCheck("I've placed the Clock & Weather widget on your desktop.", record, { said: "Put a weather widget on my desktop" });
  assert.ok(check, "the claim is sent back");
  assert.match(check.note, /already/u);
  assert.equal(claimCheck("You already have the Clock & Weather widget on your desktop.", record, { said: "Put a weather widget on my desktop" }), null);
});

// --- the loop ---------------------------------------------------------------------------------
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
function loopWith(replies) {
  const calls = [];
  const inference = { chat: async (_p, _m, messages) => { calls.push(messages.at(-1)?.content); return { message: replies[Math.min(calls.length - 1, replies.length - 1)] }; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, quiet);
  loop.toolRegistry.sandbox = false;
  loop.policyByThread.set("t1", { mode: "assisted", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  return { loop, calls };
}
const start = (loop, said, extra = {}) => loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "plain-reply-")), ...extra }, said);
const say = (content) => ({ role: "assistant", content });

test("an everyday typed turn's reply goes out plain; a technical one is untouched", async () => {
  const technical = "The Experience Center is open. Its session status is `READY`.";
  const plain = loopWith([say(technical)]);
  const outcome = await start(plain.loop, "Open the Experience Center", { plainReplies: true });
  assert.equal(outcome.message.content, "The Experience Center is open.");
  const dev = loopWith([say(technical)]);
  assert.equal((await start(dev.loop, "Open the Experience Center")).message.content, technical);
});

test("an everyday reply made only of internals is written again once", async () => {
  const { loop, calls } = loopWith([say("Ran `do rpc:WallpaperRpc.changeDesktopWallpaper`."), say("Your wallpaper has changed to a new picture.")]);
  const outcome = await start(loop, "Change my wallpaper", { plainReplies: true });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /plain sentences/u);
  assert.equal(outcome.message.content, "Your wallpaper has changed to a new picture.");
});

// 2026-12-10 showcase s05b: "Zip last month's invoices" (Auto) answered only "The two December
// invoices were left out, and the original PDFs are untouched." The lead sentence named the zip in
// code marks, was dropped as technical, and the caveat went out alone.
test("regression s05b: the result leads; a file the person has or got is named, not dropped", async () => {
  const { plainReply } = await import("../src/server/ai/tools/PlainReply.js");
  const reply = "I zipped 14 of last month's invoices into `invoices-2026-11.zip` in your Invoices folder. The two December invoices were left out, and the original PDFs are untouched.";
  const out = plainReply(reply);
  assert.equal(out.rewrite, false);
  assert.match(out.text, /^I zipped 14 of last month's invoices into invoices-2026-11\.zip/);
  assert.match(out.text, /December invoices were left out/);
});

test("a dropped lead sentence is written again, result first, never replaced by its caveat", async () => {
  const { plainReply, PLAIN_REWRITE_NOTE } = await import("../src/server/ai/tools/PlainReply.js");
  const out = plainReply("I ran `FileManagerRpc.compressPaths` on 14 invoices. The two December ones were left out.");
  assert.equal(out.rewrite, true);
  assert.match(PLAIN_REWRITE_NOTE, /first what was done/);
});

// 2026-12-10 default, CLAUDE-provider background A/B: a launch-notes summary was flagged by the
// claim check; the model answered the check ("My reply did not claim any change was made...") and
// that note replaced the summary, so the parent got no summary at all.
test("the reply to a check stays the answer: a short note in place of a long answer is asked again", async () => {
  const body = " Launch day is 16 March. Reviewers got samples on 12 January. Pre-orders open 9 February. The event hosts about 60 guests at the studio, doors at 7 PM. Budget is 18 lakh: ads 9 lakh, samples 2 lakh, event 4 lakh, reserve 3 lakh. Risks: component shortages, mixed reviews, low turnout. Open items: the main message, the component reservations and the RSVP check.";
  const flagged = `I moved the notes into Archive. Here is the summary.${body.repeat(2)}`;
  const rebuttal = "My reply did not claim any change was made. The task was read-only.";
  const full = `Here is the summary of the launch notes.${body}`;
  const { loop, calls } = loopWith([say(flagged), say(rebuttal), say(full)]);
  const outcome = await start(loop, "summarise the launch notes");
  assert.equal(calls.length, 3);
  assert.match(calls[1], /replaces your last one/u);
  assert.match(calls[2], /answers the check, not the person/u);
  assert.equal(outcome.message.content, full);
  // A short correction to a short answer goes out as it is (no extra call).
  const short = loopWith([say("I moved the notes into Archive."), say("I couldn't move the notes; nothing was changed.")]);
  assert.equal((await start(short.loop, "move the notes into Archive")).message.content, "I couldn't move the notes; nothing was changed.");
  assert.equal(short.calls.length, 2);
});
