// What a command-line runtime (Claude Code, Codex) may do in a conversation is decided by that conversation's own
// permissions, as for the built-in Assistant, with every place seen from the person's home; and it starts only where
// files may change and commands may run without asking, because it is not known to ask first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { ClaudeCodeAdapter } from "../src/server/ai/runtimes/ClaudeCodeAdapter.js";
import { CodexCliAdapter } from "../src/server/ai/runtimes/CodexCliAdapter.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { PersistentApprovalStore } from "../src/server/ai/permissions/PersistentApprovalStore.js";
import { ThreadPermissionStore } from "../src/server/ai/permissions/ThreadPermissionStore.js";
import { RUNTIME_NOT_HERE } from "../src/server/accounts/BoxCliAccountProvider.js";
import ClaudeCodeProvider from "../src/server/accounts/providers/ClaudeCodeProvider.js";
import CodexProvider from "../src/server/accounts/providers/CodexProvider.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const [DEFAULT] = BUILT_IN_PROFILES;
const FREE = [{ kind: "command", pattern: "*", action: "allow" }, { kind: "fileWrite", pattern: "**", action: "allow" }, { kind: "fileRead", pattern: "**", action: "allow" }];
const open = { ...DEFAULT, id: "open", name: "open", rules: [...FREE, ...DEFAULT.rules] };
const denies = { ...open, id: "denies", rules: [...open.rules, { kind: "command", pattern: "make *", action: "deny" }] };

/** How each runtime asks, and how it is told the answer. */
const RUNTIMES = {
  "Claude Code": { Adapter: ClaudeCodeAdapter, command: (command) => ({ type: "tool_use", id: "c", name: "Bash", input: { command } }),
    write: (file) => ({ type: "tool_use", id: "c", name: "Write", input: { file_path: file, content: "x" } }), yes: (answer) => answer.approved,
    starts: ["--print", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--permission-mode", "default"] },
  Codex: { Adapter: CodexCliAdapter, command: (command) => ({ type: "command_request", id: "c", command }),
    write: (file) => ({ type: "file_diff", id: "c", path: file, diff: "x" }), yes: (answer) => answer.decision === "allow",
    starts: ["exec", "--input-format", "stream-json", "--output-format", "stream-json", "-s", "workspace-write", "-C", "."] },
};

async function person(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runtime-permissions-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, "Projects", "site");
  fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(path.join(home, ".ssh"));
  fs.symlinkSync(path.join(home, ".ssh"), path.join(project, "keys"));
  const store = new ThreadPermissionStore(path.join(home, ".config"));
  const children = { "subagent-narrow": { id: "narrow", parentThreadId: "open", mode: "locked" }, "subagent-same": { id: "same", parentThreadId: "open" } };
  const policyStore = { read: async () => ({ shell: "approval", fileWrite: "approval", osCfg: "approval" }) };
  const agent = Object.assign(Object.create(AIAgentService.prototype), {
    identity: { requireCurrentUser: () => ({ home }) }, permissionPolicyStore: policyStore, _subAgents: () => ({ byChildThread: async (id) => children[id] || null }),
    _threadPermissionStoreForCurrentUser: () => store, _profileStoreForCurrentUser: () => ({ getDefault: async () => DEFAULT }), getAgentConfig: async () => ({}),
  });
  const permissions = agent._newRuntimePermissions?.() ?? new AgentPermissionService(null, { policyStore });
  permissions.approvalStore = new PersistentApprovalStore(path.join(home, "rules.json"));
  for (const [id, profile, mode] of [["open", open, "assisted"], ["auto", open, "auto"], ["asks", DEFAULT, "assisted"], ["locked", open, "locked"], ["denies", denies, "assisted"]]) await store.setProfileState(id, { profile, mode });
  fs.writeFileSync(store._pathFor("damaged"), "{ not json");
  fs.writeFileSync(store._pathFor("lost"), JSON.stringify({ mode: "locked", profileRef: "0".repeat(64) }));
  return { home, project, store, permissions, agent };
}

/** One turn in which the runtime makes this one call; `started: true` leaves the check before the start out. */
async function turn(name, event, { permissions, cwd, threadId = "open", started = true }) {
  const { Adapter, yes } = RUNTIMES[name];
  let argv = null; let answer = null; let asked = false;
  const adapter = new Adapter(null, { accountId: "a", permissionService: permissions, boxArguments: async () => ["--remote=false", "exec", "box"], spawn: (_program, given) => {
    argv = given.slice(3);
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    let said = "";
    const end = () => { proc.stdout.end(); proc.stdout.once("close", () => setImmediate(() => proc.emit("close", 0))); };
    proc.stdin.on("data", (chunk) => {
      said += chunk;
      const reply = said.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.id === "c");
      if (reply && answer === null) { answer = yes(reply) ? "yes" : "no"; end(); }
    });
    proc.stdout.write(`${JSON.stringify(event)}\n`);
    if (!permissions) setTimeout(() => { if (answer === null) { answer = "none"; end(); } }, 300);
    return proc;
  } });
  if (started) adapter.assertMayStart = async () => {};
  if (permissions) permissions.onPending = (pending) => { asked = true; setImmediate(() => permissions.resolveApprovalDecision(pending.id, false)); };
  const error = await adapter.executeTurn({ threadId, prompt: "p", cwd }).then(() => null, (failure) => failure);
  return { answer: asked ? "asked" : answer, argv, error };
}

for (const [name, runtime] of Object.entries(RUNTIMES)) {
  test(`${name} starts only where files change and commands run without asking, with these options`, async (t) => {
    const me = await person(t);
    const start = async (threadId, permissions = me.permissions) => turn(name, runtime.command("ls"), { permissions, cwd: me.project, threadId, started: false });
    for (const id of ["open", "auto", "subagent-same"]) assert.deepEqual((await start(id)).argv, runtime.starts, id);
    for (const id of ["asks", "locked", "denies", "subagent-narrow", "subagent-unknown", "damaged", "lost", null]) {
      const { argv, error } = await start(id);
      assert.equal(argv, null, `${id} starts nothing`); assert.equal(error?.code, "RUNTIME_NOT_HERE", String(id));
    }
    assert.equal((await start("open", null)).argv, null, "without a permission service");
  });

  test(`${name}: the conversation's own mode and profile decide a call, not another's`, async (t) => {
    const me = await person(t); const at = { permissions: me.permissions, cwd: me.project };
    const says = async (threadId, event = runtime.command("make site")) => (await turn(name, event, { ...at, threadId })).answer;
    assert.deepEqual([await says("open"), await says("asks"), await says("denies"), await says("asks", runtime.write("a.txt"))], ["yes", "asked", "no", "asked"]);
    assert.deepEqual([await says("subagent-same"), await says("subagent-narrow", runtime.command(["make"]))], ["yes", "no"]);
    for (const event of [runtime.command(["make", "site"]), runtime.write(undefined)]) assert.equal(await says("locked", event), "no", JSON.stringify(event));
    for (const id of ["damaged", "lost", "subagent-unknown", null]) assert.equal(await says(id, runtime.command("ls")), "no", String(id));
    assert.equal((await turn(name, runtime.command("ls"), { ...at, permissions: null })).answer, "no");
  });

  test(`${name}: a protected place is one from the person's home, with a project folder and through a link`, async (t) => {
    const me = await person(t);
    assert.equal((await turn(name, runtime.write("page.html"), { permissions: me.permissions, cwd: me.project })).answer, "yes");
    for (const cwd of [me.project, me.home]) {
      for (const file of ["~/.ssh/authorized_keys", path.join(me.home, ".ssh/authorized_keys"), path.relative(cwd, path.join(me.home, ".ssh/authorized_keys")), path.join(me.project, "keys/authorized_keys")]) {
        assert.equal((await turn(name, runtime.write(file), { permissions: me.permissions, cwd })).answer, "no", `${file} from ${cwd}`);
      }
    }
  });
}

test("Claude Code's own names for its tools are read as the tools they are, and a name nobody knows asks", async (t) => {
  const me = await person(t);
  await me.store.setProfileState("loose", { profile: { ...open, fallback: { shell: "allow", fileWrite: "allow" } }, mode: "assisted" });
  const says = async (tool, input) => (await turn("Claude Code", { type: "tool_use", id: "c", name: tool, input }, { permissions: me.permissions, cwd: me.project, threadId: "loose" })).answer;
  for (const tool of ["Read", "Edit", "MultiEdit", "Write"]) assert.notEqual(await says(tool, { file_path: "~/.ssh/id_ed25519" }), "yes", tool);
  assert.notEqual(await says("Grep", { pattern: "x", path: path.join(me.home, ".ssh") }), "yes");
  assert.equal(await says("Read", { file_path: "page.html" }), "yes");
  assert.equal(await says("mcp__other__do", { anything: 1 }), "asked");
});

test("a runtime that may not start, or ends without a word, is explained in the person's language", async () => {
  const agent = Object.assign(Object.create(AIAgentService.prototype), { appServer: { getService: async () => ({ getSettings: async () => ({ language: "es" }) }) } });
  const reply = (executeTurn) => agent._runtimeTurn({ executeTurn }, {});
  assert.match((await reply(async () => { throw Object.assign(new Error("x"), { code: "RUNTIME_NOT_HERE" }); })).content, /^Claude Code y Codex todavía no funcionan/u);
  assert.match((await reply(async () => ({ type: "message", content: "", exitCode: 2 }))).content, /App Center/u);
  assert.equal((await reply(async () => ({ type: "message", content: "done", exitCode: 0 }))).content, "done");
  await assert.rejects(reply(async () => { throw new Error("other"); }), /other/u);
  const outside = new CodexCliAdapter(null, { accountId: "a", boxArguments: async () => { throw new Error("No project is granted to this Box"); } });
  outside.assertMayStart = async () => {};
  assert.match((await agent._runtimeTurn(outside, { threadId: "t", prompt: "p", cwd: os.tmpdir() })).content, /^Claude Code y Codex todavía no funcionan/u);
});

test("where Claude Code or Codex is connected it says that they don't work in the Assistant yet", () => {
  for (const Provider of [ClaudeCodeProvider, CodexProvider]) assert.equal(new Provider().getAuthSpec().note, RUNTIME_NOT_HERE);
  assert.match(fs.readFileSync(new URL("../../settings/src/client/components/panels/OnlineAccountsPanel.js", import.meta.url), "utf8"), /this\.t\(authSpec\.note\)/u);
});

test("every runtime goes through the one place they share", () => {
  const dir = new URL("../src/server/ai/runtimes/", import.meta.url);
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith("Adapter.js") && name !== "BaseCliAdapter.js")) {
    const source = fs.readFileSync(new URL(file, dir), "utf8");
    assert.doesNotMatch(source, /evaluatePermissionRequest|createPendingApproval/u, file);
    assert.match(source, /executeTurn\([^)]*\) \{\n[^\n]*\n\s*await this\.assertMayStart\(/u, file);
  }
});
