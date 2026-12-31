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
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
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
async function turn(name, event, { permissions, cwd, threadId = "open", started = true, says = false, seen = null }) {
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
  if (permissions) permissions.onPending = (pending) => { asked = true; seen?.push(pending); setImmediate(() => permissions.resolveApprovalDecision(pending.id, says)); };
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

test("a file that is already there is changed only after a yes, unless a rule of the person's own allows it", async (t) => {
  const me = await person(t);
  const developer = BUILT_IN_PROFILES.find(({ id }) => id === "developer"), withCommands = { ...developer, id: "mine", builtIn: false, rules: [FREE[0], ...developer.rules] };
  await me.store.setProfileState("developer", { profile: withCommands, mode: "assisted" });
  me.agent.toolLoop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, { info() {}, warn() {}, error() {}, debug() {}, event() {} });
  fs.writeFileSync(path.join(me.project, "page.html"), "mine");
  for (const [name, runtime] of Object.entries(RUNTIMES)) {
    const says = async (file, threadId) => (await turn(name, runtime.write(file), { permissions: me.permissions, cwd: me.project, threadId })).answer;
    assert.deepEqual([await says("page.html", "developer"), await says("new.html", "developer"), await says("page.html", "open")], ["asked", "yes", "yes"], name);
    const start = async (threadId) => (await turn(name, runtime.command("ls"), { permissions: me.permissions, cwd: me.project, threadId, started: false })).error?.code;
    assert.deepEqual([await start("developer"), await start("open")], ["RUNTIME_NOT_HERE", undefined], `${name}: not known to ask first, so it doesn't start`);
  }
});

test("one yes covers the project until the task is done, so a session that changes many files asks once", async (t) => {
  const me = await person(t);
  me.agent.toolLoop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, { info() {}, warn() {}, error() {}, debug() {}, event() {} });
  fs.mkdirSync(path.join(me.project, ".git")); fs.mkdirSync(path.join(me.project, "src")); fs.mkdirSync(path.join(me.home, "Other"));
  const files = Array.from({ length: 100 }, (_, at) => path.join(me.project, at % 2 ? "src" : "", `f${at}.js`));
  const elsewhere = path.join(me.home, "Other", "notes.txt"), hidden = path.join(me.project, ".env");
  for (const file of [...files, elsewhere, hidden]) fs.writeFileSync(file, "mine");
  for (const [name, runtime] of Object.entries(RUNTIMES)) {
    await me.store.setProfileState(name, { profile: BUILT_IN_PROFILES.find(({ id }) => id === "developer"), mode: "assisted" });
    const seen = [];
    const says = async (file, yes = true) => (await turn(name, runtime.write(file), { permissions: me.permissions, cwd: me.project, threadId: name, says: yes, seen })).answer;
    assert.equal(await says(files[0], false), "asked");
    assert.equal(await says(files[0]), "asked", "a no covers nothing");
    assert.match(seen[1].description, new RegExp(`Yes also covers making and changing other files in ${me.project} and its subfolders until this task is done`, "u"));
    for (const file of files) assert.equal(await says(file), "yes", `${name} ${file}`);
    assert.equal(seen.length, 2);
    for (const file of [elsewhere, hidden, path.join(me.home, ".ssh", "config")]) assert.notEqual(await says(file, false), "yes", `${name}: not covered: ${file}`);
    await me.store.setProfileState(name, { mode: "locked" });
    assert.equal(await says(files[1]), "no", "locked meanwhile");
    await me.store.setProfileState(name, { mode: "assisted" });
    await me.agent._runtimeTurn({ executeTurn: async () => ({ type: "message", content: "done", exitCode: 0 }) }, { threadId: name });
    assert.equal(await says(files[1], false), "asked", "the next task asks again");
  }
});

for (const how of ["Stop", "the program's end"]) {
  test(`a question still open at ${how} is taken back, and a late yes covers nothing in the next task`, async (t) => {
    const me = await person(t);
    me.agent.toolLoop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, { info() {}, warn() {}, error() {}, debug() {}, event() {} });
    me.agent.permissionService = me.permissions;
    await me.store.setProfileState("t", { profile: BUILT_IN_PROFILES.find(({ id }) => id === "developer"), mode: "assisted" });
    fs.writeFileSync(path.join(me.project, "page.html"), "mine");
    for (const [name, runtime] of Object.entries(RUNTIMES)) {
      const controller = new AbortController(), seen = [], gone = [], procs = [];
      me.permissions.onWithdrawn = (pending) => { gone.push(pending.id); };
      const adapter = new runtime.Adapter(null, { accountId: "a", permissionService: me.permissions, boxArguments: async () => ["--remote=false", "exec", "box"], spawn: () => {
        const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: () => proc.end(), end: () => { proc.stdout.end(); proc.emit("close", null); } });
        proc.stdin.resume(); proc.stdout.write(`${JSON.stringify(runtime.write("page.html"))}\n`); procs.push(proc);
        return proc;
      } });
      adapter.assertMayStart = async () => {};
      me.permissions.onPending = (pending) => { seen.push(pending.id); setImmediate(() => (how === "Stop" ? controller.abort() : procs[0].end())); };
      await me.agent._runtimeTurn(adapter, { threadId: "t", prompt: "p", cwd: me.project, signal: controller.signal });
      assert.deepEqual([seen.length, gone, me.permissions.pendingApprovals.size], [1, seen, 0], name);
      await assert.rejects(me.permissions.resolveApprovalDecision(seen[0], true), /no longer pending/u);
      assert.equal((await turn(name, runtime.write("page.html"), { permissions: me.permissions, cwd: me.project, threadId: "t" })).answer, "asked", `${name}: the next task asks`);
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
  assert.match((await reply(async () => ({ type: "message", content: "", exitCode: 2 }))).content, /Centro de aplicaciones/u);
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
