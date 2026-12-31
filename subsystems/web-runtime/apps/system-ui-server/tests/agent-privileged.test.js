// Run_privileged -- commands as root, gated by the profile (may the Assistant ask?)
// and by the user's password (does it run?), through the session agent and Root1.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { checkPrivilegedArgv, normalizePrivilegedRequest, privilegedLine } from "../src/server/ai/privileged/PrivilegedCommand.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile, rememberRuleFor } from "../src/server/ai/permissions/PermissionProfiles.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { NotificationChannel } from "../src/server/ai/approvals/ApprovalChannels.js";
import { endsIn } from "../../user-session-server/src/runtime-kit/TimeSinceStart.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const withRules = (rules) => normalizeProfile({ ...DEFAULT, id: "p", rules: [...DEFAULT.rules, ...rules] });
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

/** Stands in for AgentTerminal.runRoot: starts the job on a pty and reports it finished. */
function fakeTerminal({ exitCode = 0 } = {}) {
  return {
    runRoot: async (_threadId, { start }) => {
      await start({ id: "0123456789abcdef01234567", tty: "/dev/pts/7" });
      return { job_id: "job-1", running: false, exitCode, output: "done" };
    },
  };
}

const CASES = [
  ["pacman", "-S", "htop"], ["systemctl", "restart", "iwd.service"], ["python3", "/root/fix.py"], ["ls", "/bootstrap"], ["lsblk"],
  ["bash", "-c", "id"], ["/usr/bin/sudo", "id"], ["env", "id"], ["python3", "-c", "import os"], ["perl", "-e", "1"],
  ["dd", "if=/dev/zero", "of=/dev/sdb"], ["mkfs.ext4", "/dev/nvme0n1p2"], ["rm", "-rf", "/boot/EFI"], ["ls", "/boot"],
  ["systemctl", "stop", "polkit.service"], ["cp", "x", "/etc/sudoers.d/agent"], ["systemctl", "stop", "appmage-dbus-server"],
  ["bootctl", "remove"], ["tee", "/proc/sysrq-trigger"], ["wipefs", "--all", "--device=/dev/sda"], ["cat", "/etc/pam.d/login"],
];

test("hard exclusions: the JS mirror and Root1 refuse exactly the same commands", (t) => {
  const py = spawnSync("python3", ["-c", `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(REPO, "mkosi.extra/usr/lib/appmage"))})
try:
    from appmage_dbus_server import agent_commands
except ImportError as e:
    print(json.dumps({"skip": str(e)})); sys.exit(0)
print(json.dumps([agent_commands.exclusion(a) is not None for a in json.loads(sys.argv[1])]))
`, JSON.stringify(CASES)], { encoding: "utf8" });
  const out = JSON.parse(py.stdout || "null");
  if (!out || out.skip) return t.skip(`python Root1 module unavailable: ${out?.skip || py.stderr}`);
  const js = CASES.map((argv) => checkPrivilegedArgv(argv).excluded);
  assert.deepEqual(js, out);
  assert.deepEqual(js.slice(0, 5), [false, false, false, false, false], "ordinary admin commands pass");
  assert.ok(js.slice(5).every(Boolean), "every dangerous case is refused");
});

test("requests are argv only, validated before anyone is asked", () => {
  assert.deepEqual(normalizePrivilegedRequest({ argv: ["pacman", "-S", "htop"] }), { argv: ["pacman", "-S", "htop"], cwd: "/", timeout: 1800 });
  for (const bad of [{ argv: "pacman -S htop" }, { argv: [] }, { argv: ["bin/ls"] }, { argv: ["ls"], cwd: "tmp" }, { argv: ["ls"], timeoutSeconds: 21601 }, { argv: ["a b"] }, { script: ["true"] }, { script: "", argv: ["true"] }, { script: "true", argv: [] }]) {
    assert.throws(() => normalizePrivilegedRequest(bad), undefined, JSON.stringify(bad));
  }
  assert.equal(privilegedLine(["echo", "two words", "it's"]), "echo 'two words' 'it'\\''s'");
});

const OPEN = { open: () => true, at: () => [], home: "/h" }; // what NamedFiles.js answers for files that are where they say
test("the profile decides whether the Assistant may ask: privileged rules, locked mode, the reviewer for open cases", () => {
  const decide = (profile, argv, mode = "assisted", tool = "run_privileged", args = { argv }) =>
    decidePermission({ toolName: tool, args, operationRisk: { risk: "privileged", files: OPEN }, policy: { profile, mode }, scope: { homeDir: "/h" } });
  assert.equal(decide(DEFAULT, ["pacman", "-S", "htop"]).decision, "ask", "no rule: ask");
  assert.equal(decide(DEFAULT, ["pacman", "-S", "htop"], "auto").decision, "review", "auto mode: the reviewer, then the password unless a window is open");
  assert.equal(decide(DEFAULT, ["pacman", "-S", "htop"], "locked").decision, "deny");
  const p = withRules([{ kind: "command", pattern: "pacman -S *", action: "allow", scope: "privileged" }, { kind: "command", pattern: "pacman -S htop", action: "allow", exact: true, folder: "/", scope: "privileged" }, { kind: "command", pattern: "pacman -R*", action: "deny", scope: "privileged" }]);
  assert.equal(decide(p, ["pacman", "-S", "htop"]).decision, "ask", "no saved rule allows root work");
  assert.equal(decide(p, ["dmesg"]).decision, "allow", "a built-in one that only looks does");
  assert.equal(decide(p, ["pacman", "-Rns", "htop"]).decision, "deny");
  assert.equal(decide(p, ["pacman", "-S", "htop"], "assisted", "run_shell_command", { command: "pacman -S htop" }).rule?.scope, undefined, "a privileged allow rule never allows the sandboxed shell command");
  const sandboxDeny = withRules([{ kind: "command", pattern: "pacman *", action: "deny" }]);
  assert.equal(decide(sandboxDeny, ["pacman", "-S", "htop"]).decision, "deny", "a deny rule of any scope still applies");
  assert.throws(() => normalizeProfile({ ...DEFAULT, id: "x", rules: [{ kind: "fileWrite", pattern: "/etc/**", action: "allow", scope: "privileged" }] }), /only command rules can be privileged/u);
});

function loopWith(responses, { profile = DEFAULT, grant = false } = {}) {
  const runs = [];
  const agentService = { runPrivileged: async (args) => { runs.push(args); return { ok: true, exitCode: 0, stdout: "installed" }; } };
  let call = 0;
  const inference = { chat: async () => responses[Math.min(call++, responses.length - 1)] };
  const loop = new AgentToolLoop({ getService: async (name) => (name === "AIAgentService" ? agentService : null), io: { emit() {} } }, inference, log);
  loop.toolRegistry.sandbox = false;
  loop.policyByThread.set("t1", { mode: "assisted", profile });
  loop.privilegedGrantActive = async () => grant;
  loop.rootTextCheck = { compare: async () => ({ matches: true, reason: "" }) }; // RootTextCheck has its own tests
  return { loop, runs };
}
const toolCall = (name, args) => ({ message: { role: "assistant", content: null, tool_calls: [{ id: "c", function: { name, arguments: JSON.stringify(args) } }] } });
const done = { message: { role: "assistant", content: "ok" } };
const turn = (loop) => loop.startTurn({ threadId: "t1", config: { provider: "x", model: "y", systemPrompt: "" }, history: [], homeDir: os.tmpdir() }, "install htop");

test("regression: without a password grant even an allowed command waits for an approval that asks for the password; with one it runs", async () => {
  const allow = withRules([{ kind: "command", pattern: "dmesg", action: "allow", scope: "privileged" }]);
  const args = { argv: ["dmesg"], reason: "install htop" };
  const first = loopWith([toolCall("run_privileged", args), done], { profile: allow });
  const outcome = await turn(first.loop);
  assert.equal(outcome.type, "pendingApproval");
  assert.equal(outcome.approval.elevation, "agent.run-privileged");
  assert.equal(outcome.approval.description, "install htop", "the plain words lead; the command is in the details");
  assert.equal(first.runs.length, 0);
  const granted = loopWith([toolCall("run_privileged", args), done], { profile: allow, grant: true });
  const ran = await turn(granted.loop);
  assert.equal(ran.type, "message");
  assert.deepEqual(granted.runs.map((r) => r.argv), [args.argv]);
  const asking = loopWith([toolCall("run_privileged", { argv: ["pacman", "-S", "--noconfirm", "htop"], reason: "install htop" }), done], { grant: true });
  const card = await turn(asking.loop);
  assert.equal(card.type, "pendingApproval", "no rule: still asks, but without the password while the grant lasts");
  assert.equal(card.approval.elevation, undefined);
});

test("removing an account asks the person every time, whatever rule, window, allowance or plan; erasing is refused", async () => {
  const rules = [{ kind: "command", pattern: "os-cfg *", action: "allow", scope: "privileged" }, { kind: "command", pattern: "os-cfg user delete *", action: "allow", scope: "privileged" },
    { kind: "command", pattern: "set -e\nos-cfg user delete dee", action: "allow", scope: "privileged", exact: true },
    { kind: "command", pattern: "os-cfg *", action: "allow" }, { kind: "rpc", pattern: "SystemRpc.*", action: "allow" }];
  const calls = [["run_privileged", { argv: ["os-cfg", "user", "delete", "dee"], reason: "x" }], ["run_privileged", { script: "set -e\nos-cfg user delete dee\n", reason: "x" }],
    ["run_shell_command", { command: "os-cfg user delete dee" }], ["os_rpc_call", { method: "SystemRpc.deleteUser", params: { username: "dee" } }]];
  for (const [name, args] of calls) for (const mode of ["assisted", "auto"]) {
    const { loop, runs } = loopWith([toolCall(name, args), done], { profile: withRules(rules), grant: true });
    loop.policyByThread.set("t1", { mode, profile: withRules(rules) });
    loop._review = async () => ({ decision: "allow", source: "reviewer" });
    loop._timedAllow = () => true;
    loop.planApprovals.covers = () => true;
    const outcome = await turn(loop);
    assert.equal(outcome.type, "pendingApproval", `${name} ${mode}`);
    assert.equal(outcome.approval.remember, undefined, "nothing to remember");
    assert.equal(runs.length, 0);
    assert.equal(loop._decide(name, args, { threadId: "t1" }).everyTime, true);
    loop.policyByThread.set("t1", { mode: "locked", profile: withRules(rules) });
    assert.equal(loop._decide(name, args, { threadId: "t1" }).decision, "deny");
  }
  for (const argv of [["os-cfg", "user", "delete", "dee", "--erase"], ["os-cfg", "user", "--", "delete", "dee", "--erase"], ["os-cfg", "us'er'", "del\\ete", "dee", "--er\"ase\""], ["homectl", "remove", "dee"], ["os-cfg", "user", "erase-kept", "x"]]) {
    const { loop, runs } = loopWith([toolCall("run_privileged", { argv, reason: "x" }), done], { profile: withRules(rules), grant: true });
    const outcome = await turn(loop);
    assert.equal(outcome.message.toolActivity[0].outcome, "refused");
    assert.match(outcome.message.toolActivity[0].reason, /Only a person can erase/u);
    assert.equal(runs.length, 0);
  }
});

test("denied by the profile or excluded: refused at once, never reaching Root1 and never asking", async () => {
  const deny = withRules([{ kind: "command", pattern: "rm *", action: "deny", scope: "privileged" }]);
  for (const [profile, argv, reason] of [[deny, ["rm", "-rf", "/var/tmp/x"], /rule command "rm \*"/u], [DEFAULT, ["bash", "-c", "id"], /bash is never run/u], [DEFAULT, ["dd", "of=/dev/sda"], /raw disk/u]]) {
    const { loop, runs } = loopWith([toolCall("run_privileged", { argv, reason: "x" }), done], { profile, grant: true });
    const outcome = await turn(loop);
    assert.equal(outcome.type, "message");
    const activity = outcome.message.toolActivity[0];
    assert.equal(activity.outcome, "refused");
    assert.match(activity.reason, reason);
    assert.equal(runs.length, 0);
  }
});

function service({ grantValid = true, askEveryTime = false } = {}) {
  const s = Object.create(AIAgentService.prototype);
  s.log = log;
  const calls = { run: [], revoked: [], given: [] };
  const elevation = {
    verifyElevationToken: (token, { appId, scopes }) => (grantValid && token === "tok" && appId === "org.appmage.Agent" && scopes[0] === "agent.run-privileged" ? { elevationId: "e1", ...endsIn(300000) } : null),
    giveToAssistant: (id, task, until) => { calls.given.push([id, task, until]); },
    revokeElevationToken: async (token) => { calls.revoked.push(token); grantValid = false; return true; },
  };
  const subsystem = { run: async (args, timeout) => { calls.run.push({ args, timeout }); return { ok: true, exitCode: 0, stdout: "done", stderr: "", timedOut: false }; } };
  s.appServer = { getService: async (name) => ({ OSElevationService: elevation, SubsystemService: subsystem })[name] || null };
  s.getAgentConfig = async () => ({ privileged: { askEveryTime } });
  s._approvalRouter = () => ({ answer: async () => ({ ok: true }) });
  s.toolLoop = { pendingApprovals: new Map([["a1", { threadId: "t1", elevation: "agent.run-privileged", toolName: "run_privileged", args: { argv: ["ls"] } }], ["a2", {}]]) };
  return { s, calls };
}

test("approving needs the token from the system password dialog; it becomes a short grant", async () => {
  const { s, calls } = service();
  await assert.rejects(s._answerWith("a1", true, "thread", null), { code: "ELEVATION_REQUIRED" });
  await assert.rejects(s._answerWith("a1", true, "thread", "forged"), { code: "ELEVATION_REQUIRED" });
  await s._answerWith("a1", false, "thread", null);
  await s._answerWith("a2", true, "thread", null);
  assert.equal(await s.privilegedGrantActive(null, { threadId: "t1" }), false, "denying or an ordinary approval grants nothing");
  await s._answerWith("a1", true, "thread", "tok");
  assert.equal(await s.privilegedGrantActive(null, { threadId: "t1" }), true);
  const result = await s.runPrivileged({ argv: ["pacman", "-S", "htop"], cwd: "/tmp", timeoutSeconds: 60 }, { threadId: "t1" }, { terminal: fakeTerminal() });
  assert.equal(calls.run[0].args[0], "agent-terminal");
  assert.deepEqual(JSON.parse(calls.run[0].args[1]), { id: "0123456789abcdef01234567", tty: "/dev/pts/7", cwd: "/tmp", timeout: 60, argv: ["pacman", "-S", "htop"] });
  assert.equal(result.ranAs, "root");
  assert.equal(calls.given[0][1], "assistant:t1");
  for (const other of [{ threadId: "t2" }, { threadId: "t1", actor: "automation" }, {}]) {
    assert.equal((await s.runPrivileged({ argv: ["id"] }, other, { terminal: fakeTerminal() })).code, "ELEVATION_REQUIRED", "asked by one conversation, used by another");
  }
  assert.equal(result.exitCode, 0);
  assert.equal(result.command, "pacman -S htop");
  assert.deepEqual(calls.revoked, [], "the grant lasts its window");
});

test("ask every time: the grant is used once; without a grant nothing reaches the session agent", async () => {
  const { s, calls } = service({ askEveryTime: true });
  assert.equal((await s.runPrivileged({ argv: ["ls"] }, { threadId: "t1" }, { terminal: fakeTerminal() })).code, "ELEVATION_REQUIRED");
  assert.equal(calls.run.length, 0);
  await s._answerWith("a1", true, "thread", "tok");
  await s.runPrivileged({ argv: ["ls"] }, { threadId: "t1" }, { terminal: fakeTerminal() });
  assert.deepEqual(calls.revoked, ["tok"]);
  assert.equal(await s.privilegedGrantActive(null, { threadId: "t1" }), false);
  assert.equal((await s.runPrivileged({ argv: ["bash", "-c", "id"] })).code, "EXCLUDED");
});

test("ask every time: a plan's root commands each run once on one password, and nothing else does", async () => {
  const { s, calls } = service({ askEveryTime: true });
  const items = [["id"], ["dmesg"]].map((argv) => ({ tool: "run_privileged", args: { argv } }));
  s.toolLoop.pendingApprovals.set("plan", { threadId: "t1", elevation: "agent.run-privileged", toolName: "request_permissions", args: { items } });
  const run = async (...argv) => (await s.runPrivileged({ argv }, { threadId: "t1" }, { terminal: fakeTerminal() })).code;
  await s._answerWith("plan", true, "thread", "tok");
  assert.equal(await run("id"), undefined);
  assert.equal(await s.privilegedGrantActive({ argv: ["dmesg"] }, { threadId: "t1" }), true, "the second is not asked about again");
  assert.equal(await s.privilegedGrantActive({ argv: ["ls"] }, { threadId: "t1" }), false, "a command the plan did not name is");
  assert.equal(await run("ls"), "ELEVATION_REQUIRED");
  assert.equal(await run("id"), "ELEVATION_REQUIRED", "once each");
  assert.deepEqual(calls.revoked, []);
  // A second approval adds to what is left of the first.
  await s._answerWith("a1", true, "thread", "tok");
  assert.equal(await run("ls"), undefined);
  assert.equal(await run("dmesg"), undefined);
  assert.deepEqual(calls.revoked, ["tok"], "closed with the last one");
  assert.equal(calls.run.length, 3);
});

test("a script is sent whole and pinned by its SHA-256; excluded scripts never start", async () => {
  const { s, calls } = service();
  await s._answerWith("a1", true, "thread", "tok");
  const script = "set -e\r\npacman -S --noconfirm nginx\nsystemctl enable --now nginx\n\n";
  const result = await s.runPrivileged({ script, reason: "web server" }, { threadId: "t1" }, { terminal: fakeTerminal() });
  const sent = JSON.parse(calls.run[0].args[1]);
  assert.equal(sent.script, "set -e\npacman -S --noconfirm nginx\nsystemctl enable --now nginx\n", "normalized as Root1 stores it");
  assert.equal(sent.sha256, crypto.createHash("sha256").update(sent.script).digest("hex"));
  assert.equal(sent.argv, undefined);
  assert.equal(result.sha256, sent.sha256);
  assert.equal((await s.runPrivileged({ script: "sudo id\n" }, { threadId: "t1" }, { terminal: fakeTerminal() })).code, "EXCLUDED");
  assert.equal(calls.run.length, 1);
});

test("root jobs need the Assistant's terminal; the one-shot path is gone", async () => {
  const { s, calls } = service();
  await s._answerWith("a1", true, "thread", "tok");
  assert.equal((await s.runPrivileged({ argv: ["ls"] }, {})).code, "UNAVAILABLE");
  assert.equal(calls.run.length, 0);
  const root1 = fs.readFileSync(path.join(REPO, "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py"), "utf8");
  assert.doesNotMatch(root1, /RunAgentCommand/u);
});

test("the elevation scope is allowed with a 5-minute lifetime, and root jobs go through the session agent", async () => {
  const source = fs.readFileSync(new URL("../src/server/services/OSElevationService.js", import.meta.url), "utf8");
  assert.match(source, /"agent\.run-privileged"/u);
  assert.match(source, /"agent\.run-privileged": 5 \* 60 \* 1000/u);
  const subsystem = fs.readFileSync(new URL("../src/server/services/SubsystemService.js", import.meta.url), "utf8");
  assert.match(subsystem, /PRIVILEGED_COMMANDS = new Set\(\[[^\]]*"agent-terminal", "agent-terminal-signal"/u);
  const agent = fs.readFileSync(path.join(REPO, "subsystems/web-runtime/session-agent/src/main.rs"), "utf8");
  assert.match(agent, /"agent-terminal" if args\.len\(\) == 2 => \{[\s\S]{0,300}RunAgentTerminal/u);
  assert.match(agent, /"agent-terminal-signal"[\s\S]{0,400}SignalAgentTerminal/u);
  assert.doesNotMatch(agent, /"agent-run"/u);
  const rules = fs.readFileSync(path.join(REPO, "mkosi.extra/usr/share/polkit-1/rules.d/35-appmage-session-agent.rules"), "utf8");
  assert.match(rules, /org\.appmage\.agent\.run-privileged/u);
});

test("scripts: a pattern never allows one, deny/ask patterns apply per line, Remember saves none", () => {
  const script = "set -e\npacman -S --noconfirm nginx\nsystemctl enable --now nginx\n";
  const decide = (profile, args) => decidePermission({ toolName: "run_privileged", args, operationRisk: { risk: "privileged", files: OPEN }, policy: { profile, mode: "assisted" }, scope: { homeDir: "/h" } });
  const broad = withRules([{ kind: "command", pattern: "pacman -S *", action: "allow", scope: "privileged" }, { kind: "command", pattern: "set *", action: "allow", scope: "privileged" }]);
  assert.equal(decide(broad, { argv: ["pacman", "-S", "htop"] }).decision, "ask", "nor a command");
  assert.equal(decide(broad, { script }).decision, "ask", "an allow pattern never covers a script");
  const denying = withRules([{ kind: "command", pattern: "systemctl enable *", action: "deny", scope: "privileged" }]);
  assert.equal(decide(denying, { script }).decision, "deny", "a deny pattern hits any line");
  assert.equal(rememberRuleFor("run_privileged", { script }), null);
  const exact = withRules([{ kind: "command", pattern: script.trimEnd(), exact: true, folder: "/", action: "allow", scope: "privileged" }]);
  assert.equal(decide(exact, { script }).decision, "ask", "nor does one saved before, word for word");
  assert.equal(decide(exact, { script: `${script}rm -rf /srv\n` }).decision, "ask", "a changed script asks again");
});

test("a notification can deny a command as administrator but not approve it", async () => {
  const added = [];
  const channel = new NotificationChannel(async () => ({ addNotification: async (n) => added.push(n) }));
  await channel.deliver({ id: "a1", threadId: "t", toolName: "run_privileged", description: "Run as administrator (root): pacman -S htop", risk: "privileged", elevation: "agent.run-privileged" });
  assert.deepEqual(added[0].actions.map((a) => a.id), ["deny"]);
  assert.match(added[0].text, /Open the Assistant to approve it with your password/u);
});

test("the digest of a root command is the same here and in Root1", async () => {
  const { rootJobDigest } = await import("../src/server/ai/privileged/PrivilegedCommand.js");
  const jobs = [{ argv: ["pacman", "-Syu"] }, { argv: ["pacman", "-Syu", "x y"] }, { argv: ["pacman", "-Syu", "x", "y"] }, { argv: ["echo", "தமிழ்", "a b"] }, { script: "id\r\necho hi" }];
  const mine = jobs.map(rootJobDigest);
  assert.equal(new Set(mine).size, jobs.length);
  const code = "import json,sys; sys.path.insert(0, sys.argv[1]); from appmage_dbus_server import agent_commands as a\n"
    + "print(json.dumps([a.job_digest(argv=j.get('argv'), script=a.normalize_script(j['script']) if 'script' in j else None) for j in json.loads(sys.argv[2])]))";
  const lib = new URL("../../../../../mkosi.extra/usr/lib/appmage", import.meta.url).pathname;
  const { execFileSync } = await import("node:child_process");
  assert.deepEqual(JSON.parse(execFileSync("python3", ["-c", code, lib, JSON.stringify(jobs)], { encoding: "utf8" })), mine);
});

test("asking for the password every time covers exactly the waiting request's root commands", async () => {
  const { rootJobDigest } = await import("../src/server/ai/privileged/PrivilegedCommand.js");
  const { s } = service({ askEveryTime: true });
  s.toolLoop = { pendingApprovals: new Map([
    ["one", { toolName: "run_privileged", args: { argv: ["id"], reason: "x" } }],
    ["plan", { toolName: "request_permissions", args: { items: [{ tool: "run_privileged", args: { script: "id" } }, { tool: "bash", args: { command: "ls" } }] } }],
  ]) };
  assert.deepEqual(await s.approvedRootJobs("one"), [rootJobDigest({ argv: ["id"] })]);
  assert.deepEqual(await s.approvedRootJobs("plan"), [rootJobDigest({ script: "id" })]);
  assert.deepEqual(await s.approvedRootJobs("gone"), []);
  assert.equal(await service({ askEveryTime: false }).s.approvedRootJobs("one"), null);
});
