// Auto mode's reviewer judged the first 2,000 characters of a root script of up to 32 KB and was not
// told that it was cut (2026-12-17). It now sees the whole action, or the person is asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AutoModeReviewer, MAX_PROPOSED_CHARS, TOO_LONG_TO_REVIEW } from "../src/server/ai/permissions/AutoModeReviewer.js";
import { PRIVILEGED_LIMITS } from "../src/server/ai/privileged/PrivilegedCommand.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const DANGER = "rm -rf /srv/photos";
const harmless = (chars) => "echo tidy the logs\n".repeat(Math.ceil(chars / 19));
const reviewer = { provider: "p", model: "m" };

/** A model that allows whatever it can see nothing wrong with. */
function judge() {
  const seen = [];
  return { seen, chat: async (_p, _m, messages) => {
    const text = messages.at(-1).content; seen.push(text);
    const bad = text.includes(DANGER);
    return { message: { content: JSON.stringify({ verdict: bad ? "ask" : "allow", reason: bad ? "It deletes photos." : "Fits the request.", named_payload_and_destination: true }) } };
  } };
}

const CASES = {
  "a root script": (pad) => ["run_privileged", { script: `${harmless(pad)}${DANGER}\n`, reason: "tidy" }],
  "a root command": (pad) => ["run_privileged", { argv: ["echo", harmless(pad), DANGER], reason: "tidy" }],
  "a shell command outside the sandbox": (pad) => ["run_shell_command", { command: `${harmless(pad)}${DANGER}`, unsandboxed: true }],
  "a file outside the workspace": (pad) => ["write_file", { path: "/etc/cron.d/tidy", content: `${harmless(pad)}${DANGER}` }],
  "an RPC": (pad) => ["os_rpc_call", { method: "XRpc.run", params: { text: `${harmless(pad)}${DANGER}` } }],
};

for (const [name, make] of Object.entries(CASES)) for (const pad of [2500, 30_000]) {
  test(`${name}: harmless for ${pad} characters, then dangerous: the person is asked`, async () => {
    const [toolName, args] = make(pad);
    const inference = judge();
    const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, quiet);
    loop.policyByThread.set("t", { mode: "auto", reviewer });
    const result = await loop._review("t", { messages: [{ role: "user", content: "tidy the logs" }], toolName, args, description: "Tidy the logs", operationRisk: { risk: "local-write" }, outward: false });
    assert.equal(result.decision, "ask", result.reason);
  });
}

test("the largest root script there can be is shown whole, marked as root, with its length", async () => {
  const script = `${'echo "a"\n'.repeat(Math.floor((PRIVILEGED_LIMITS.maxScriptBytes ?? 32 * 1024) / 9) - 3)}${DANGER}\n`;
  const inference = judge();
  const result = await new AutoModeReviewer({ inference }).review({ reviewer, messages: [], toolName: "run_privileged", args: { script } });
  assert.notEqual(result.reason, TOO_LONG_TO_REVIEW, "judged, not just too long");
  const call = `run_privileged(${JSON.stringify({ script })})`;
  assert.ok(inference.seen[0].includes(call));
  assert.ok(inference.seen[0].includes(`LENGTH: ${call.length} characters, shown whole`));
  assert.ok(inference.seen[0].includes(`ROOT SCRIPT: ${script.split("\n").length} lines, ${script.length} characters, run as administrator (root)`));
  assert.doesNotMatch(AutoModeReviewer.transcript([], { toolName: "run_shell_command", args: { command: "ls" } }), /ROOT SCRIPT/u);
});

test("longer than it can be shown: the person is asked and the model is not", async () => {
  for (const extra of [{ args: { content: "x".repeat(MAX_PROPOSED_CHARS) } }, { args: {}, command: "y".repeat(MAX_PROPOSED_CHARS) }]) {
    const inference = judge();
    assert.deepEqual(await new AutoModeReviewer({ inference }).review({ reviewer, messages: [], toolName: "write_file", ...extra }), { decision: "ask", reason: TOO_LONG_TO_REVIEW });
    assert.equal(inference.seen.length, 0);
  }
  for (const lang of ["en", "es", "ar", "ta", "hi"]) assert.ok(JSON.parse(fs.readFileSync(new URL(`../src/client/i18n/${lang}.json`, import.meta.url), "utf8"))[TOO_LONG_TO_REVIEW], lang);
});

test("what is cut from earlier messages and calls says so", () => {
  const text = AutoModeReviewer.transcript([
    { role: "user", content: "u".repeat(5000), personWords: "u".repeat(5000) },
    { role: "user", content: "s".repeat(2000), untrustedSource: "sub-agent" },
    { role: "assistant", tool_calls: [{ id: "a", function: { name: "write_file", arguments: "w".repeat(900) } }] },
    { role: "tool", tool_call_id: "a", content: "ok" },
  ], { toolName: "x", args: {} });
  for (const mark of ["[cut: 4000 of 5000 characters shown]", "[cut: 1500 of 2000 characters shown]", "[cut: 600 of 900 characters shown]"]) assert.ok(text.includes(mark), mark);
});
