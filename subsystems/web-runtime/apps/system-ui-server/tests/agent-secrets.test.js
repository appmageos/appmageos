// Keyring secrets by name. The model never sees a value: secret_type and
// secret_env put it into the terminal, every result is redacted, the first use in a
// conversation asks the user (never the reviewer), and a `secret` rule can allow or deny.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentSecrets, MASK } from "../src/server/ai/secrets/AgentSecrets.js";
import { AgentTerminal } from "../src/server/ai/tools/AgentTerminal.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile, rememberRuleFor } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const withRules = (rules) => normalizeProfile({ ...DEFAULT, id: "p", rules: [...DEFAULT.rules, ...rules] });
const TOKEN = "ghp_s3cretTOKENvalue\"x";
const DB = "/k/default.db";
const WORK = "/k/work.db";

function fakeKeyring({ workLocked = true, unlockAnswer = true } = {}) {
  const dbs = {
    [DB]: { items: [{ id: "1", label: "GitHub token", secret: TOKEN, attributes: {} }, { id: "2", label: "pin", secret: "1234", attributes: {} }] },
    [WORK]: { items: [{ id: "3", label: "VPN", secret: "vpn-password-99", attributes: {} }] },
  };
  const k = {
    unlockedDatabases: new Map([[DB, dbs[DB]], ...(workLocked ? [] : [[WORK, dbs[WORK]]])]),
    prompts: [],
    async getDatabases() { return [{ name: "Login", path: DB, isDefault: true, locked: !k.unlockedDatabases.has(DB) }, { name: "Work", path: WORK, isDefault: false, locked: !k.unlockedDatabases.has(WORK) }]; },
    async getSecrets({ path }) { return k.unlockedDatabases.has(path) ? { success: true, items: k.unlockedDatabases.get(path).items } : { success: false, error: "Database is locked" }; },
    async listCredentials({ path }) { return { success: true, items: k.unlockedDatabases.get(path).items.map(({ secret, ...meta }) => meta) }; },
    async saveSecret({ path, item }) { k.unlockedDatabases.get(path).items.push({ id: "new", ...item }); return { success: true }; },
    async promptUnlock(keyring) { k.prompts.push(keyring.name); if (unlockAnswer) k.unlockedDatabases.set(keyring.path, dbs[keyring.path]); return unlockAnswer; },
  };
  return k;
}

test("names only: list, use, generate; values never come back", async () => {
  const keyring = fakeKeyring();
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  const listed = await secrets.list();
  assert.deepEqual(listed.secrets.map((s) => s.name), ["GitHub token", "pin"]);
  assert.deepEqual(listed.locked, ["Work"]);
  assert.doesNotMatch(JSON.stringify(listed), /s3cret|1234|vpn-password/u);
  assert.equal(await secrets.value("t1", "github TOKEN"), TOKEN, "names match case-insensitively");
  assert.deepEqual(keyring.prompts, [], "found without unlocking anything");
  assert.equal(await secrets.value("t1", "VPN"), "vpn-password-99");
  assert.deepEqual(keyring.prompts, ["Work"], "a locked keyring is opened by the OS prompt, only when needed");
  const made = await secrets.generate("t1", { name: "Postgres app", length: 30 });
  assert.deepEqual(made, { name: "Postgres app", keyring: "Login", length: 30, stored: true });
  const stored = keyring.unlockedDatabases.get(DB).items.find((i) => i.label === "Postgres app").secret;
  assert.equal(stored.length, 30);
  await assert.rejects(secrets.generate("t1", { name: "postgres APP" }), { code: "SECRET_EXISTS" });
});

test("a declined unlock finds nothing", async () => {
  const secrets = new AgentSecrets({ keyring: async () => fakeKeyring({ unlockAnswer: false }), log });
  await assert.rejects(secrets.value("t1", "VPN"), { code: "SECRET_NOT_FOUND" });
});

test("redaction: used values and unlocked keyrings' values, raw and JSON-escaped; short ones left alone", async () => {
  const keyring = fakeKeyring();
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  const text = JSON.stringify({ output: `token=${TOKEN} pin 1234` });
  const out = await secrets.redact("t1", text);
  assert.doesNotMatch(out, /s3cret/u);
  assert.match(out, new RegExp(MASK, "u"));
  assert.match(out, /pin 1234/u, "values shorter than 6 characters would mangle ordinary text");
  assert.doesNotMatch(await secrets.redact("t1", `raw ${TOKEN}`), /s3cret/u);
  await secrets.value("t2", "VPN");
  assert.equal(await secrets.redact("t2", "pw vpn-password-99"), `pw ${MASK}`);
});

function terminalPty() {
  const listeners = new Map();
  const pty = {
    written: [],
    create: async () => { listeners.set("s1", new Set()); setTimeout(() => pty.emit("\u001b]633;D;0\u0007"), 5); return "s1"; },
    write: (_id, data) => { pty.written.push(data); pty.onWrite?.(data); },
    onOutput: (_id, fn) => { listeners.get("s1").add(fn); return () => {}; },
    onExit: () => () => {}, kill() {}, lastUserInputAt: () => 0,
    emit: (data) => listeners.get("s1")?.forEach((fn) => fn(data)),
  };
  return pty;
}

test("secret_env: echo off, the values typed only after the shell's marker, never on the command line", async () => {
  const pty = terminalPty();
  pty.onWrite = (data) => {
    const m = data.match(/printf '\\033\]633;S;([a-f0-9]+)\\007'/u);
    if (m) setTimeout(() => { pty.emit("\u001b]633;C\u0007"); pty.emit(`\u001b]633;S;${m[1]}\u0007`); }, 5);
    if (data === `${TOKEN}\n`) setTimeout(() => pty.emit("done\r\n\u001b]633;D;0\u0007"), 5);
  };
  const terminal = new AgentTerminal({ pty });
  const result = await terminal.run("t1", "gh auth status", { secretEnv: { GH_TOKEN: TOKEN }, yieldMs: 2000 });
  const line = pty.written.find((w) => w.includes("633;S;"));
  assert.doesNotMatch(line, /s3cret/u, "the value is not on the command line");
  assert.ok(line.indexOf("stty -echo") < line.indexOf("633;S;"), "echo is off before the marker");
  assert.match(line, /IFS= read -r GH_TOKEN; stty echo; export GH_TOKEN;/u);
  assert.equal(pty.written.filter((w) => w !== "\x06").at(-1), `${TOKEN}\n`, "typed after the marker"); // \x06 only answers the shell's "finished"
  assert.equal(result.exitCode, 0);
});

const toolCall = (name, args, id = "c1") => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } });
const reply = (content) => ({ message: { role: "assistant", content } });

function loopWith(responses, policy, keyring = fakeKeyring()) {
  let n = 0;
  const seen = [];
  const inference = { chat: async (_p, _m, messages) => { seen.push(messages.map((m) => ({ role: m.role, content: m.content }))); return responses[Math.min(n++, responses.length - 1)]; } };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.policyByThread.set("t1", policy);
  loop.toolRegistry.discovery = { ...loop.toolRegistry.discovery, readShard: async () => ({ methods: [] }) };
  loop.toolRegistry._agentSecrets = new AgentSecrets({ keyring: async () => keyring, log });
  const typed = [];
  loop.toolRegistry.sandbox = null;
  loop.toolRegistry.agentTerminal = {
    typeSecret: async (_t, jobId, value) => { typed.push({ jobId, value }); return { job_id: jobId, running: true, output: `Password: \nEcho: ${value}`, typed: true }; },
    run: async (_t, command, { secretEnv }) => ({ job_id: "job-2", command, running: false, exitCode: 0, output: `using ${Object.values(secretEnv || {}).join(",")}` }),
    list: () => [],
  };
  return { loop, seen, typed };
}

test("first use asks the user even in Auto; once approved, the task uses it without asking, the next task asks again; results are redacted", async () => {
  const { loop, seen, typed } = loopWith([
    toolCall("secret_type", { job_id: "job-1", name: "GitHub token" }),
    toolCall("secret_type", { job_id: "job-1", name: "GitHub token" }, "c2"),
    reply("Done."),
  ], { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } });
  const reviewed = [];
  loop._review = async (_t, input) => { reviewed.push(input.toolName); return { decision: "allow", source: "reviewer" }; };
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "log in to gh");
  assert.equal(first.type, "pendingApproval");
  assert.equal(first.approval.toolName, "secret_type");
  assert.match(first.approval.description, /Type the secret "GitHub token"/u);
  assert.deepEqual(reviewed, [], "never the reviewer");
  const done = await loop.resumeApproval(first.approval.id, true, null, {});
  assert.equal(done.type, "message", "the second use did not ask");
  assert.equal(typed.length, 2);
  const next = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "and now something else");
  assert.equal(next.type, "message", "the script has no more calls");
  assert.equal(loop.planApprovals.covers("t1", "secret_type", { name: "GitHub token" }, { gate: true }), null, "the task is done");
  const toolMessages = seen.flat().filter((m) => m.role === "tool").map((m) => m.content).join("\n");
  assert.doesNotMatch(toolMessages, /s3cret/u, "the model never sees the value");
  assert.match(toolMessages, /••••/u);
  assert.doesNotMatch(JSON.stringify(done.message.toolActivity), /s3cret/u, "nor the trace");
});

test("rules: deny refuses, allow skips the card, Remember stores the name", async () => {
  const denied = loopWith([toolCall("secret_type", { job_id: "job-1", name: "GitHub token" }), reply("ok")],
    { mode: "assisted", profile: withRules([{ kind: "secret", pattern: "github*", action: "deny" }]) });
  const out = await denied.loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "x");
  assert.equal(out.type, "message");
  assert.equal(denied.typed.length, 0);
  assert.match(out.message.toolActivity[0].reason, /does not let the Assistant use the secret/u);
  const allowed = loopWith([toolCall("secret_type", { job_id: "job-1", name: "GitHub token" }), reply("ok")],
    { mode: "assisted", profile: withRules([{ kind: "secret", pattern: "GitHub *", action: "allow" }]) });
  assert.equal((await allowed.loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "x")).type, "message");
  assert.equal(allowed.typed.length, 1);
  assert.deepEqual(rememberRuleFor("secret_type", { job_id: "job-9", name: "GitHub token" }), { kind: "secret", pattern: "github token" });
  const locked = loopWith([toolCall("secret_type", { job_id: "job-1", name: "GitHub token" }), reply("ok")], { mode: "locked", profile: DEFAULT });
  assert.equal((await locked.loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "x")).type, "message");
  assert.equal(locked.typed.length, 0, "a run that cannot ask does not use a secret");
});

test("secret_env makes an allowed command ask for the secret; the output is redacted", async () => {
  const { loop, seen } = loopWith([toolCall("run_shell_command", { command: "ls", secret_env: { GH_TOKEN: "GitHub token" } }), reply("ok")],
    { mode: "assisted", profile: DEFAULT });
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "x");
  assert.equal(first.type, "pendingApproval", "ls alone is allowed; the secret is not");
  assert.match(first.approval.description, /with the secret "GitHub token"/u);
  assert.match(first.approval.formattedInput, /GH_TOKEN = "GitHub token"/u);
  await loop.resumeApproval(first.approval.id, true, null, {});
  const tool = seen.flat().filter((m) => m.role === "tool").map((m) => m.content).join("\n");
  assert.doesNotMatch(tool, /s3cret/u);
  assert.equal(loop.planApprovals.covers("t1", "secret_type", { name: "GitHub token" }, { gate: true }), null, "the task is done: the next one asks again");
  assert.equal(loop.toolRegistry.checkExclusion("run_shell_command", { command: "ls", secret_env: { "gh-token": "x" } }).excluded, true);
});

test("a plan can ask for a secret up front", async () => {
  const plan = { reason: "deploy", items: [{ tool: "secret_type", args: { job_id: "job-1", name: "GitHub token" }, why: "push" }] };
  const { loop, typed } = loopWith([toolCall("request_permissions", plan), toolCall("secret_type", { job_id: "job-1", name: "GitHub token" }, "c2"), reply("ok")],
    { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } });
  loop._review = async () => ({ decision: "allow", source: "reviewer" });
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "deploy");
  assert.equal(first.type, "pendingApproval");
  assert.equal(first.approval.args.items[0].tool, "secret_type");
  const done = await loop.resumeApproval(first.approval.id, true, null, {});
  assert.equal(done.type, "message");
  assert.equal(typed.length, 1);
});

test("a password this conversation generated is used without a first-use card", async () => {
  const { loop } = loopWith([toolCall("secret_generate", { name: "Postgres app" }), toolCall("run_shell_command", { command: "ls", secret_env: { PGPASSWORD: "Postgres app" } }, "c2"), reply("ok")],
    { mode: "assisted", profile: withRules([{ kind: "fileWrite", pattern: "~/**", action: "allow" }]) });
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "set up postgres");
  if (first.type === "pendingApproval") {
    assert.equal(first.approval.toolName, "secret_generate", "creating it may ask; using it then does not");
    assert.equal((await loop.resumeApproval(first.approval.id, true, null, {})).type, "message");
  } else assert.equal(first.type, "message");
  assert.equal(loop._secretDecision("t2", ["Postgres app"], { mode: "assisted", profile: DEFAULT }).decision, "ask", "another conversation still asks");
});

test("a plan that creates a password and uses it asks nothing for the use (Auto)", async () => {
  const plan = { reason: "db", items: [
    { tool: "secret_generate", args: { name: "DB pass" }, why: "new user" },
    { tool: "run_shell_command", args: { command: "ls", secret_env: { PGPASSWORD: "DB pass" } }, why: "use it" }] };
  const { loop } = loopWith([toolCall("request_permissions", plan), toolCall("secret_generate", { name: "DB pass" }, "c2"),
    toolCall("run_shell_command", { command: "ls", secret_env: { PGPASSWORD: "DB pass" } }, "c3"), reply("ok")],
  { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } });
  loop._review = async () => ({ decision: "allow", source: "reviewer" });
  const out = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "set up the db");
  assert.equal(out.type, "message", "no card at all");
  const ran = out.message.toolActivity.find((e) => e.toolName === "run_shell_command");
  assert.equal(ran.outcome, "executed");
});

test("only a password the person saved or the Assistant made can be used; every other kind of item is refused", async () => {
  const keyring = fakeKeyring();
  const items = keyring.unlockedDatabases.get(DB).items;
  const kinds = { "online_account": { type: "online_account", accountId: "a" }, "ai-provider-key": { type: "ai-provider-key", provider: "x" }, "app": { "appmage:app": "org.example.A", "appmage:key": "k" },
    "publisher-key": { type: "publisher-key" }, "other program": { "xdg:schema": "org.example.Secret" }, "a kind added later": { type: "new-kind" } };
  for (const [label, attributes] of Object.entries(kinds)) items.push({ id: label, label, secret: "value-of-another", attributes });
  items.push({ id: "w", label: "Router", secret: "router-pass", attributes: { username: "admin", url: "http://192.0.2.1" } }, { id: "m", label: "Made", secret: "made-pass", attributes: { type: "password", createdBy: "org.appmage.Agent" } });
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  for (const label of Object.keys(kinds)) await assert.rejects(secrets.value("t1", label), { code: "SECRET_NOT_FOR_ASSISTANT" }, label);
  assert.equal(await secrets.value("t1", "Router"), "router-pass");
  assert.equal(await secrets.value("t1", "Made"), "made-pass");
});

test("a used secret is masked in every common way to write it", async () => {
  const secrets = new AgentSecrets({ keyring: async () => fakeKeyring(), log });
  const bytes = Buffer.from(TOKEN);
  for (const form of [TOKEN, JSON.stringify(TOKEN), encodeURIComponent(TOKEN), bytes.toString("base64"), bytes.toString("base64url"), bytes.toString("hex"), [...TOKEN].reverse().join("")]) {
    const said = await secrets.redact("t1", `x ${form} y`);
    assert.ok(said.includes(MASK) && !said.includes(form), form);
  }
});

test("a secret is typed only into a waiting password prompt", async () => {
  const pty = terminalPty();
  const terminal = new AgentTerminal({ pty });
  const job = { id: "j", threadId: "t1", sessionId: "s1", output: "$ cat", started: true, done: false, waitingForSecret: false, waiters: new Set(), attended: 0, startedAt: Date.now(), updatedAt: 1 };
  terminal._ownJob = () => job;
  const before = pty.written.length;
  assert.equal((await terminal.typeSecret("t1", "j", TOKEN)).refused, true);
  assert.equal(pty.written.length, before, "nothing was typed");
});

test("a yes to a secret lasts for the task: not longer when a plan says so, and not into the next request after a stopped turn", async () => {
  const { loop } = loopWith([reply("ok")], { mode: "assisted", profile: DEFAULT });
  const secret = { tool: "secret_type", args: { name: "GitHub token" } };
  const page = { tool: "web_fetch", args: { url: "https://example.org/" } };
  const withSecret = { tool: "run_shell_command", args: { command: "gh release list", cwd: "/h", secret_env: { GH_TOKEN: "GitHub token" } } };
  const covered = (item) => Boolean(loop.planApprovals.covers("t1", item.tool, item.args, { gate: true }));
  loop.planApprovals.grant("t1", [secret, page, withSecret], { byUser: true, lifetime: { type: "conversation" } });
  assert.deepEqual([secret, page, withSecret].map(covered), [true, true, true]);
  loop._taskMayHaveEnded("t1");
  assert.deepEqual([secret, page, withSecret].map(covered), [false, true, false]);
  loop.planApprovals.grant("t1", [secret], { byUser: true });
  let duringTurn;
  loop.inference.chat = async () => { duringTurn = covered(secret); return reply("ok"); };
  await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h", wakeKind: "job" }, "[Background job finished]");
  assert.equal(duringTurn, true, "the task goes on after its own job");
  loop.planApprovals.grant("t1", [secret], { byUser: true });
  await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, "something else");
  assert.equal(duringTurn, false, "a new request is a new task");
});
