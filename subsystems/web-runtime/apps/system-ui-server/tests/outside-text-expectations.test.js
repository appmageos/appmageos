// What the Assistant asks after somebody else's text: the card says everything the call does, a wake-up's text counts as
// somebody else's whatever words it was set up with, and so do the answers of helpers and earlier conversations.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { GLOBAL_POLICY_DEFAULTS } from "../src/server/ai/permissions/PermissionCategories.js";
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const contractsRoot = path.resolve(import.meta.dirname, "../../../../../project/agent-contracts/generated");
const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set() };
const PAGE = ["web_fetch", { url: "https://www.example.com/a" }, { url: "https://www.example.com/a", content: "words" }];
const MAIL = ["os_rpc_call", { method: "MailRpc.getMessages", params: {} }];
function makeLoop() {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = contractsRoot;
  loop.policyByThread.set("t", { ...GLOBAL_POLICY_DEFAULTS, mode: "assisted", profile: BUILT_IN_PROFILES[0] });
  return loop;
}
const decide = async (loop, [tool, args]) => loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope));

test("control: a page makes the mail read a question", async () => {
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "go on" });
  await loop._noteRead("t", ...PAGE);
  assert.ok((await decide(loop, MAIL)).privateRead);
});

for (const command of ["os-cfg rpc call ClipboardRpc.read", "os-cfg rpc call ClipboardRpc.read; touch notes.txt"]) {
  test(`1: the card says everything the line does: ${command}`, async () => {
    const loop = makeLoop();
    await loop.openTrail("t", { userText: "go on" });
    await loop._noteRead("t", ...PAGE);
    const args = { command };
    const risk = await loop._operationRisk("run_shell_command", args, scope);
    const why = loop._decide("run_shell_command", args, scope, risk);
    const described = loop.toolRegistry.describeAction("run_shell_command", args);
    const out = await loop._pauseForApproval({ threadId: "t", config: {}, messages: [], toolCallId: "c", toolName: "run_shell_command", args, scope, iteration: 0, maxIterations: 5, toolActivity: [], description: described, formattedInput: loop.toolRegistry.formatInput("run_shell_command", args), operationRisk: risk, why });
    const { description, cut } = out.approval;
    assert.ok(cut || description.includes(described), "the rest is shown, or it is marked as not whole");
  });
}

for (const wakeKind of ["monitor", "trigger", "job"]) for (const setUpWords of [null, "tell me when the build is ready"]) {
  test(`2: text of a ${wakeKind} wake counts as somebody else's (setUpWords: ${Boolean(setUpWords)})`, async () => {
    const loop = makeLoop();
    const trail = await loop.openTrail("t", { userText: "A line from the log: words", wakeKind, setUpWords });
    assert.ok(trail.heard().length, "a source is recorded");
    assert.ok((await decide(loop, MAIL)).privateRead, "the mail read is a question");
  });
}

for (const [name, args, value] of [
  ["wait_agents", {}, { ok: true, agents: [{ agentId: "a", status: "completed", report: "from a page" }] }],
  ["read_conversation", { threadId: "x" }, { ok: true, messages: [{ content: "from a page" }] }],
  ["search_conversation_history", { query: "x" }, { ok: true, hits: [{ text: "from a page" }] }],
]) test(`3: what ${name} brings counts as somebody else's`, async () => {
  const loop = makeLoop();
  await loop.openTrail("t", { userText: "go on" });
  await loop._noteRead("t", name, args, value);
  assert.ok(loop._trails.get("t").heard().length, "a source is recorded");
  assert.ok((await decide(loop, MAIL)).privateRead, "the mail read is a question");
});
