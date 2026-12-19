// 2026-12-11 default s05 (both tries): "Remind me tomorrow at nine to send the deck." The Assistant used
// `calendar remind`, which runs as CalendarRpc.createEvent with a desktop reminder. Auto mode's reviewer was shown only
// that operation and blocked it twice: "this creates a calendar event via createEvent; the matching tool is calendar
// remind". The reminder was never set. The reviewer is now told the os command an action runs as.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AutoModeReviewer, REVIEWER_INSTRUCTIONS } from "../src/server/ai/permissions/AutoModeReviewer.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const SAID = "Remind me tomorrow at nine to send the deck.";

test("an os command's operation goes to the reviewer with the command it runs as", async () => {
  const replies = [
    { role: "assistant", content: null, tool_calls: [{ id: "a", function: { name: "os", arguments: JSON.stringify({ cmd: "calendar remind", args: { text: "Send the deck", start: "2026-12-12T09:00" } }) } }] },
    { role: "assistant", content: "Done: I'll remind you tomorrow at nine to send the deck." },
  ];
  let n = 0;
  const inference = { chat: async () => ({ message: replies[Math.min(n++, replies.length - 1)] }) };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, quiet);
  loop.toolRegistry.sandbox = false;
  loop.oneCallFinishEnabled = false;
  loop.policyByThread.set("t1", { mode: "auto", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  const reviewed = [];
  loop.reviewer = { review: async (input) => { reviewed.push(input); return { decision: "allow", reason: "fits the request" }; } };
  loop._readBack = async (_id, _thread, result) => result;
  loop._rpcRisk = new Map([["CalendarRpc.createEvent", { risk: "local-write" }]]);
  const ran = [];
  loop.toolRegistry.discovery = { readShard: async () => ({ methods: [{ id: "CalendarRpc.createEvent", risk: "local-write" }] }) };
  loop.toolRegistry.appServer = {
    invokeRpc: async (method, params) => { ran.push({ method, params }); return { id: "ev1", title: params.title, startAtUtc: params.startAtUtc }; },
    getRpcSchema: async () => z.object({}).passthrough(),
  };
  await loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-cmd-")) }, SAID);
  const create = reviewed.find((r) => /createEvent/u.test(JSON.stringify(r.args)));
  assert.ok(create, `the createEvent went to the reviewer (${JSON.stringify(reviewed.map((r) => r.toolName))})`);
  assert.equal(create.command, "calendar remind");
  assert.equal(ran.filter((r) => r.method === "CalendarRpc.createEvent").length, 1);
});

test("the reviewer's transcript names the os command, and its instructions say to judge that command", () => {
  const text = AutoModeReviewer.transcript([{ role: "user", content: SAID }], { toolName: "os_rpc_call", args: { method: "CalendarRpc.createEvent" }, command: "calendar remind", risk: "local-write" });
  assert.match(text.split("PROPOSED ACTION:")[1], /OS COMMAND: calendar remind/u);
  assert.match(REVIEWER_INSTRUCTIONS, /OS COMMAND/u);
  assert.doesNotMatch(AutoModeReviewer.transcript([], { toolName: "os_rpc_call", args: {} }), /OS COMMAND/u, "no command, no line");
});
