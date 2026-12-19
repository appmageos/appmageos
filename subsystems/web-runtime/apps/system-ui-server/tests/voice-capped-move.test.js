// 2026-12-10 default, b2 (voice): "Move my design review to tomorrow." The first
// CalendarRpc.updateEvent call had an empty patch: it ran, changed nothing and spent one of the
// voice turn's steps. The second set startAtUtc and moved it. A further step was refused by the voice
// cap, and the reply was replaced with "I only got part of that done, and I couldn't confirm the
// rest", which was false. A change with nothing in it is refused before it runs (and costs no step),
// a step refused by the cap after the asked change worked does not make the turn a partial failure,
// and a reply that is replaced says what did work.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { AgentToolLoop, invalidCall } from "../src/server/ai/tools/AgentToolLoop.js";
import { claimCheck, honestReply, doneWords } from "../src/server/ai/tools/ClaimCheck.js";
import { emptyChange } from "../src/server/ai/tools/RpcParamCheck.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const UPDATE = z.object({
  eventId: z.string(),
  patch: z.object({ title: z.string().nullable().optional(), startAtUtc: z.string().nullable().optional(), endAtUtc: z.string().nullable().optional() }),
  scope: z.enum(["event", "following", "series"]).nullable().optional(),
});
const SAID = "Move my design review to tomorrow.";

/** A voice turn through the real os_rpc_call path, the RPC router stubbed. */
function loopWith(replies) {
  const calls = [], ran = [];
  const inference = { chat: async (_p, _m, messages) => { calls.push(messages.at(-1)?.content); return { message: replies[Math.min(calls.length - 1, replies.length - 1)] }; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, quiet);
  loop.toolRegistry.sandbox = false;
  loop.oneCallFinishEnabled = false;
  loop.policyByThread.set("t1", { mode: "auto", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  loop.reviewer = { review: async () => ({ decision: "allow", reason: "fits the request" }) };
  loop._readBack = async (_id, _thread, result) => result; // the read-back is not under test
  loop._rpcRisk = new Map([["CalendarRpc.updateEvent", { risk: "local-write" }], ["DesktopAppRegistryRpc.launchApp", { risk: "local-write" }]]);
  const registry = loop.toolRegistry;
  registry.discovery = { readShard: async () => ({ methods: [{ id: "CalendarRpc.updateEvent", risk: "local-write" }, { id: "DesktopAppRegistryRpc.launchApp", risk: "local-write" }] }) };
  registry.appServer = {
    invokeRpc: async (method, params) => { ran.push({ method, params }); return method === "CalendarRpc.updateEvent" ? { id: params.eventId, title: "Design review", startAtUtc: params.patch.startAtUtc || "2026-12-10T14:00:00Z" } : { ok: true }; },
    getRpcSchema: async (method) => (method === "CalendarRpc.updateEvent" ? UPDATE : z.object({ appId: z.string() })),
  };
  return { loop, calls, ran };
}
const os_ = (id, cmd, args = {}) => ({ role: "assistant", content: null, tool_calls: [{ id, function: { name: "os", arguments: JSON.stringify({ cmd, args }) } }] });
const say = (content) => ({ role: "assistant", content });
const update = (patch) => ({ eventId: "ev-design", patch });

test("a change with nothing to change is refused before it runs and costs no step", async () => {
  assert.equal(emptyChange(UPDATE, update({})), "patch");
  assert.equal(emptyChange(UPDATE, update({ startAtUtc: undefined })), "patch");
  assert.equal(emptyChange(UPDATE, update({ startAtUtc: "2026-12-11T14:00:00Z" })), null);
  assert.equal(emptyChange(z.object({ settings: z.object({ a: z.string() }) }), { settings: {} }), null, "an object with required fields is the schema's to refuse");
  const { loop, ran } = loopWith([]);
  const refused = await loop.toolRegistry._osRpcCall({ method: "CalendarRpc.updateEvent", params: update({}) });
  assert.deepEqual([refused.ok, refused.code, ran.length], [false, "EMPTY_CHANGE", 0]);
  assert.match(refused.error, /nothing to change.*patch/u);
  assert.equal(invalidCall(refused), true, "a voice turn gets the step back");
});

test("the b2 turn: empty patch, the move, one more step; the reply says it moved, not a partial failure", async () => {
  const MOVED = "Your design review is moved to tomorrow at two.";
  const { loop, ran } = loopWith([
    os_("a", "do rpc:CalendarRpc.updateEvent", update({})),
    os_("b", "do rpc:CalendarRpc.updateEvent", update({ startAtUtc: "2026-12-11T14:00:00Z" })),
    os_("c", "do rpc:DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Calendar" }),
    say(MOVED), say(MOVED), say(MOVED),
  ]);
  const outcome = await loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], voiceMode: true, homeDir: fs.mkdtempSync(path.join(os.tmpdir(), "voice-capped-")) }, SAID);
  assert.equal(ran.filter((r) => r.method === "CalendarRpc.updateEvent").length, 1, "the empty patch never ran");
  assert.doesNotMatch(outcome.message.content, /only got part|couldn't confirm/u);
  assert.equal(outcome.message.content, MOVED);
});

test("the voice cap refusing a repeat of the change that worked settles nothing as failed", () => {
  const moved = { tool: "os_rpc_call", family: "rpc:CalendarRpc", change: true, ok: true, verified: false, call: { method: "CalendarRpc.updateEvent", params: { eventId: "ev-design" } } };
  const capped = { tool: "os_rpc_call", family: "rpc:CalendarRpc", change: true, ok: false, verified: false, error: "refused", capped: true, call: { method: "CalendarRpc.updateEvent", params: { eventId: "ev-design" } } };
  assert.equal(claimCheck("I moved your design review to tomorrow.", [moved, capped], { said: SAID }), null);
  assert.equal(honestReply([moved, capped]), "I updated the event in Calendar.");
  const other = { tool: "os_rpc_call", family: "rpc:MailRpc", change: true, ok: false, error: "refused", capped: true, call: { method: "MailRpc.sendMessage", params: { to: "sam" } } };
  // A different step of the same app refused by the cap is still not done.
  const different = { ...capped, call: { method: "CalendarRpc.deleteEvent", params: { eventId: "ev-old" } } };
  assert.ok(claimCheck("I moved your design review to tomorrow.", [moved, different], { said: SAID }));
  assert.match(honestReply([moved, other]), /^I updated the event in Calendar\. The rest needs more steps than I take on a call/u);
  assert.match(honestReply([moved, { ...other, capped: false, error: "failed" }]), /The rest didn't work/u);
  assert.equal(honestReply([]), "Sorry, I couldn't get that done. Want me to try a different way?");
  assert.equal(doneWords("CalendarRpc.updateEvent"), "updated the event in Calendar");
});
