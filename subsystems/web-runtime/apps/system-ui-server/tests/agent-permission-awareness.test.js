// Design §20.3: the model knows its permissions without breaking the prompt cache:
// a fixed guide, permission notes stored with the conversation (start and on change, mid-turn
// included), permissions_status / check_permission, and refusals that name the fix.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { permissionNote, lastPermissionNote, PERMISSIONS_GUIDE, refusalFix } from "../src/server/ai/permissions/PermissionNote.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { AgentToolLoop, historyMessage } from "../src/server/ai/tools/AgentToolLoop.js";
import { AutoModeReviewer } from "../src/server/ai/permissions/AutoModeReviewer.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const profileOf = (id) => ({ ...normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === id)), sourceId: id });
const DEFAULT = profileOf("default");

test("the note is the complete state, within budget, and changes only when the state does", () => {
  for (const id of ["default", "read-only", "developer"]) {
    for (const mode of ["assisted", "auto", "locked"]) {
      const note = permissionNote({ profile: profileOf(id), mode });
      assert.ok(note.startsWith("[Permissions now"), note);
      assert.ok(note.length <= 600, `${id}/${mode}: ${note.length} chars (≈150 tokens)`);
    }
  }
  const dev = permissionNote({ profile: profileOf("developer"), mode: "auto" });
  assert.match(dev, /profile "Developer" \(this conversation's copy\); mode Auto/u);
  assert.match(dev, /~\/Projects\/\*\*/u);
  assert.match(dev, /Network: any host/u);
  assert.equal(permissionNote({ profile: DEFAULT, mode: "auto" }), permissionNote({ profile: DEFAULT, mode: "auto" }), "deterministic");
  assert.notEqual(permissionNote({ profile: DEFAULT, mode: "auto" }), permissionNote({ profile: DEFAULT, mode: "locked" }));
  assert.match(permissionNote({ profile: DEFAULT, mode: "auto", autoFallback: { at: 1 } }), /paused/u);
  assert.ok(PERMISSIONS_GUIDE.length < 3200, "the guide stays within ~800 tokens");
});

test("the latest note a conversation carries is found on a user message or a mid-turn note", () => {
  assert.equal(lastPermissionNote([]), null);
  const history = [{ role: "user", content: "hi", permissionNote: "[Permissions now A]" }, { role: "assistant", content: "ok" }];
  assert.equal(lastPermissionNote(history), "[Permissions now A]");
  history.push({ role: "user", content: "[Permissions now B]", harnessNote: true }, { role: "assistant", content: "ok" });
  assert.equal(lastPermissionNote(history), "[Permissions now B]");
});

function loopWith(responses, policy, seen = []) {
  let n = 0;
  const inference = { chat: async (_provider, _model, messages) => { seen.push(messages.map((m) => ({ role: m.role, content: m.content, untrusted: m.untrustedSource || null }))); return responses[Math.min(n++, responses.length - 1)]; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.policyByThread.set("t1", policy);
  loop.toolRegistry.discovery = { ...loop.toolRegistry.discovery, readShard: async () => ({ methods: [] }) };
  return loop;
}
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "appmage-aware-"));
const done = { message: { role: "assistant", content: "Done." } };

test("a stored note rides on its user message, byte-stable; the current one prefixes this turn's message", async () => {
  const seen = [];
  const loop = loopWith([done], { mode: "assisted", profile: DEFAULT }, seen);
  await loop.startTurn({
    threadId: "t1", config: { systemPrompt: "S" }, homeDir: home(), permissionNote: "[Permissions now NEW]",
    history: [{ role: "user", content: "earlier", permissionNote: "[Permissions now OLD]" }, { role: "assistant", content: "fine" },
      { role: "user", content: "[Permissions now MID]", harnessNote: true }, { role: "assistant", content: "noted" }],
  }, "now");
  const msgs = seen[0];
  assert.equal(msgs[1].content, "[Permissions now OLD]\n\nearlier");
  assert.equal(msgs[3].untrusted, "harness", "a mid-turn note is marked as the harness's");
  assert.equal(msgs.at(-1).content, "[Permissions now NEW]\n\nnow");
});

test("a mid-turn change reaches the model before its next step, stored hidden, not drawn as a steer", async () => {
  const seen = [];
  const steers = [];
  const call = { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "permissions_status", arguments: "{}" } }] } };
  const loop = loopWith([call, done], { mode: "assisted", profile: DEFAULT }, seen);
  const realExecute = loop.toolRegistry.execute.bind(loop.toolRegistry);
  loop.toolRegistry.execute = async (...a) => { loop.notePermissions("t1", { mode: "locked", profile: DEFAULT }); return realExecute(...a); };
  const outcome = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: home(), onSteer: (s) => steers.push(s) }, "check");
  const second = seen[1];
  assert.match(second.at(-1).content, /^\[Permissions now.*mode Locked/u);
  assert.equal(second.at(-1).untrusted, "harness");
  assert.equal(steers[0].source, "harness", "handed to the store as a note");
  assert.equal(outcome.message.toolActivity.some((e) => e.kind === "steer"), false, "never drawn as a steer");
  assert.equal(loop.policyByThread.get("t1").mode, "locked", "and the new mode applies from that step");
});

test("the reviewer ignores permission notes: they are not the user's request", () => {
  const lines = AutoModeReviewer.transcript([
    historyMessage({ role: "user", content: "delete the build folder", permissionNote: "[Permissions now, replacing earlier notes: profile \"Default\"; mode Auto.]" }),
    Object.defineProperty({ role: "user", content: "[Permissions now X]" }, "untrustedSource", { value: "harness" }),
  ], {});
  const text = JSON.stringify(lines);
  assert.match(text, /delete the build folder/u);
  assert.doesNotMatch(text, /Permissions now/u);
});

test("check_permission dry-runs the real checks: allow, ask-user, ask-reviewer, deny, refused, needs-password", async () => {
  const scope = { threadId: "t1", homeDir: "/home/u" };
  const loop = loopWith([done], { mode: "assisted", profile: DEFAULT });
  assert.equal((await loop.checkPermission(scope, { tool: "run_shell_command", args: { command: "ls" } })).decision, "allow");
  const ask = await loop.checkPermission(scope, { tool: "write_file", args: { path: "~/Documents/a.txt", content: "x" } });
  assert.equal(ask.decision, "ask-user");
  assert.match(ask.narrowest, /fileWrite "/u);
  assert.equal((await loop.checkPermission(scope, { tool: "write_file", args: { path: "~/.ssh/config", content: "x" } })).decision, "deny");
  assert.equal((await loop.checkPermission(scope, { tool: "run_shell_command", args: { command: "dd if=/dev/zero of=/dev/sda" } })).decision, "refused");
  loop.policyByThread.set("t1", { mode: "auto", profile: DEFAULT, reviewer: null });
  assert.equal((await loop.checkPermission(scope, { tool: "write_file", args: { path: "~/Documents/a.txt", content: "x" } })).decision, "ask-reviewer");
  const rootAllowed = normalizeProfile({ ...DEFAULT, id: "r", name: "R", rules: [{ kind: "command", pattern: "dmesg", action: "allow", scope: "privileged" }, ...DEFAULT.rules] });
  loop.policyByThread.set("t1", { mode: "assisted", profile: rootAllowed });
  loop.privilegedGrantActive = async () => false;
  assert.equal((await loop.checkPermission(scope, { tool: "run_privileged", args: { argv: ["dmesg"] } })).decision, "needs-password");
  loop.privilegedGrantActive = async () => true;
  assert.equal((await loop.checkPermission(scope, { tool: "run_privileged", args: { argv: ["dmesg"] } })).decision, "allow");
});

test("permissions_status reports the state the checks use, and both tools never ask", async () => {
  const loop = loopWith([done], { mode: "auto", profile: profileOf("developer") });
  loop.administratorWindow = async () => ({ open: true, until: "2026-12-03T12:00:00.000Z", covers: ["agent.run-privileged"] });
  const status = await loop.permissionsStatus({ threadId: "t1" });
  assert.equal(status.profile.name, "Developer");
  assert.equal(status.mode, "auto");
  assert.ok(status.sandbox.writable.includes("~/Projects/**"));
  assert.equal(status.sandbox.network, "all");
  assert.equal(status.administratorWindow.open, true);
  assert.equal(loop.toolRegistry.requiresApproval("permissions_status"), false);
  assert.equal(loop.toolRegistry.requiresApproval("check_permission"), false);
  assert.equal((await loop.toolRegistry.execute("check_permission", { tool: "run_shell_command", args: { command: "ls" } }, { threadId: "t1", homeDir: "/h" })).decision, "allow");
});

test("a refusal names what would allow it", async () => {
  assert.match(refusalFix({ decision: "deny", source: "rule", rule: { kind: "fileWrite", pattern: "~/.ssh/**" } }, "assisted"), /deny rule.*~\/\.ssh/u);
  assert.match(refusalFix({ decision: "deny", source: "category" }, "locked"), /Locked/u);
  assert.match(refusalFix({ decision: "block" }, "auto"), /reviewer/u);
  const call = { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "~/.ssh/config", content: "x" }) } }] } };
  const seen = [];
  const loop = loopWith([call, done], { mode: "assisted", profile: DEFAULT }, seen);
  await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: home() }, "edit ssh config");
  const result = JSON.parse(seen[1].at(-1).content);
  assert.equal(result.refused, true);
  assert.match(result.fix, /deny rule/u);
});

test("the note says what kind of action a deny rule refuses", () => {
  const note = permissionNote({ profile: DEFAULT, mode: "auto" });
  assert.match(note, /Denied: [^\]]*write ~\/\.ssh\/\*\*/u);
  assert.match(note, /Denied: run sudo \*/u, "sudo is refused, pointing at run_privileged (TASK-625 §20.7)");
});
