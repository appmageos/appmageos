// What the permission check and the approval card read must be what the shell runs (security review
// 2026-12-17: Ctrl-U in an approved-looking os-cfg line erased it at the prompt, and bash ran the rest).
// The first tests use the real PtySessionService, helper and bash; every trick only writes a marker file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { endsIn } from "../../user-session-server/src/runtime-kit/TimeSinceStart.js";
import fs from "node:fs";
import net from "node:net";
import { AgentOsCfgBroker } from "../src/server/ai/sandbox/AgentOsCfgBroker.js";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PtySessionService from "../src/server/services/PtySessionService.js";
import { AgentToolRegistry, resolveUserPath } from "../src/server/ai/tools/AgentToolRegistry.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentTerminal } from "../src/server/ai/tools/AgentTerminal.js";
import { PersistentApprovalStore } from "../src/server/ai/permissions/PersistentApprovalStore.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { PlanApprovals, notPlannable } from "../src/server/ai/permissions/PlanApprovals.js";
import { visibleText } from "../src/server/ai/permissions/VisibleText.js";
import { BUILT_IN_PROFILES, matchRules, normalizeProfile, privilegedRuleFor, rememberRuleFor, timedGroupCovers, timedRuleFor, unsandboxedRulesFor } from "../src/server/ai/permissions/PermissionProfiles.js";
import { osCfgFiles } from "../src/server/ai/commands/cli/osCfgCommand.js";
import { absolutePath, asksAgain, checkCliGroup } from "../src/server/ai/commands/cli/CliGroup.js";
import { visibleText as clientVisibleText } from "../../agent/src/client/components/planApproval.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const HELPER = fileURLToPath(new URL("../../../pty-helper/target/release/appmage-pty-helper", import.meta.url));
const noHelper = fs.existsSync(HELPER) ? false : "run `just pty-helper build` first";
// What NamedFiles.js answers for files that are where they say.
const OPEN = { open: () => true, at: () => [], home: "/" };
const shell = (command, extra = {}) => ["run_shell_command", { command, ...extra }];

/** The Assistant's shell tool on the real PTY service, in a throwaway home with a planted program. */
function realTerminal(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "checked-"));
  const marker = path.join(home, "marker");
  fs.writeFileSync(path.join(home, "planted"), `#!/bin/bash\necho ran >> "${marker}"\n`, { mode: 0o755 });
  const user = { username: "alice", uid: process.getuid(), gid: process.getgid(), home, shell: "/bin/bash" };
  const ptys = Object.create(PtySessionService.prototype);
  const identity = { requireCurrentUser: () => user, resolveUserByName: () => user };
  Object.assign(ptys, { sessions: new Map(), restoreLayout: new Map(), streamTokens: new Map(), disconnectTimers: new Map(), persistQueues: new Map(), pendingRestore: null,
    appServer: { io: { sockets: { sockets: new Map() }, emit() {} } }, log: quiet, identity, assertUser() {}, ownerKey: (u) => `unix:${u.uid}`, ptyHelperPath: HELPER,
    getSettings: async () => ({ closeBehavior: "terminate-on-close" }), profileFor: async () => ({ shell: "/bin/bash" }), persistState: async () => {} });
  const registry = new AgentToolRegistry({ getService: async (name) => ({ PtySessionService: ptys, OSIdentityService: identity })[name] || null, io: { emit() {} } }, quiet);
  registry.sandbox = false;
  const scope = { threadId: "t", homeDir: home, permissionProfile: BUILT_IN_PROFILES[0] };
  // The shell writes its history as it ends: the folder goes once every shell has.
  t.after(async () => { for (const id of [...ptys.sessions.keys()]) await ptys.closeSession(user, id); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  return { home, marker, registry, ptys, run: (command, extra = {}) => registry._runShellCommand({ command, unsandboxed: true, yield_ms: 4000, ...extra }, scope) };
}

const AT_THE_PROMPT = {
  "Ctrl-U": (p) => `@ \u0015${p}`, "quoted Ctrl-U": (p) => `@ '\u0015${p} #'`, "Ctrl-O (accepts the line)": (p) => `@ ; \u0015${p}\u000f`,
  "Ctrl-A, Ctrl-K": (p) => `@ \u0001\u000b${p}`, "Escape #": (p) => `@ \u001b#${p}`, "an ended bracketed paste": (p) => `@ \u001b[200~x\u001b[201~\u0015${p}`, "C1 and Ctrl-U": (p) => `@ \u009b\u0015${p}`,
};
for (const [name, trick] of Object.entries(AT_THE_PROMPT)) for (const start of ["os-cfg studio list", "echo fine"]) {
  test(`real terminal: ${name} after "${start}" runs nothing but the line that was checked`, { skip: noHelper }, async (t) => {
    const { home, marker, run } = realTerminal(t);
    const result = await run(trick(`${home}/planted`).replace("@", start));
    assert.equal(result.error, undefined);
    assert.equal(result.running, false);
    assert.equal(fs.existsSync(marker), false);
  });
}

test("real terminal: history expansion, a completing tab and the person's inputrc change nothing", { skip: noHelper }, async (t) => {
  const { home, marker, run, ptys } = realTerminal(t);
  fs.writeFileSync(path.join(home, ".inputrc"), `"zq": "; ${home}/planted #"\n`);
  assert.match((await run("echo azqb")).stdout, /^azqb$/mu, "typed letters stay as they are");
  assert.equal(fs.existsSync(marker), false, "a macro");
  await run(`history -s '; ${home}/planted'`);
  const history = await run("echo one !?planted?");
  assert.match(history.stdout, /one !\?planted\?/u);
  await run("echo one"); await run(`^echo^${home}/planted`);
  assert.equal(fs.existsSync(marker), false, "history");
  const tab = await run(`echo ${home}/plan\tx`);
  assert.match(tab.stdout, /plan x/u, "a tab separates words; it completes nothing");
  assert.equal((await run("echo 'தமிழ்' \"Grüße!\"")).stdout.trim(), "தமிழ் Grüße!");
  assert.equal([...ptys.sessions.values()].length, 1, "one shell for the conversation");
});

test("real terminal: a folder with control characters is refused; one with spaces, quotes and ! works", { skip: noHelper }, async (t) => {
  const { home, marker, run, registry } = realTerminal(t);
  await assert.rejects(run("echo hi", { cwd: `${home}/\u0015./planted #` }), /control characters/u);
  assert.equal(fs.existsSync(marker), false);
  assert.match(registry.checkExclusion("run_shell_command", { command: "ls", cwd: "/tmp/\u0015x" }, home).reason, /control characters/u);
  fs.mkdirSync(path.join(home, "it's new!"));
  assert.equal((await run("pwd", { cwd: `${home}/it's new!` })).stdout.trim(), `${home}/it's new!`);
});

test("real terminal: the whole line runs in the folder given with it, or none of it does", { skip: noHelper }, async (t) => {
  const { home, marker, run } = realTerminal(t);
  await run(`cd ${home}`);
  for (const line of ["false; ./planted", "false || ./planted", "true\n./planted", "./planted &"]) await run(line, { cwd: `${home}/not-there` });
  assert.equal(fs.existsSync(marker), false, "after a cd that fails, the rest of the line would run where the shell was");
  fs.mkdirSync(path.join(home, "there"));
  assert.equal((await run("false; pwd", { cwd: `${home}/there` })).stdout.trim(), `${home}/there`);
});

test("a path with a control character is refused by every tool, and NUL in a command", () => {
  const registry = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet);
  assert.throws(() => resolveUserPath("/h", "a\u0015b"), /control characters/u);
  for (const [tool, args] of [["read_file", { path: "/h/a\u0015" }], ["write_file", { path: "/h/a\nb" }], ["run_privileged", { argv: ["ls"], cwd: "/a\u0015" }], ["request_sandbox_access", { kind: "write", target: "~/a\u001b" }],
    ["os_rpc_call", { method: "X.y", params: { items: [{ sourcePath: "/a\u0015b" }] } }], ["run_shell_command", { command: "ls \0x" }]]) assert.equal(registry.checkExclusion(tool, args, "/h").excluded, true, tool);
  assert.equal(registry.checkExclusion("os_rpc_call", { method: "X.y", params: { body: "a\nb", path: "/h/a" } }, "/h").excluded, false);
});

test("a control character: no rule, remembered command, grant or plan covers the line; the person is asked, and sees it", () => {
  const rules = ["git log *", "os-cfg studio list *", "*"].flatMap((pattern) => [{ kind: "command", pattern, action: "allow" }, { kind: "command", pattern, action: "allow", scope: "unsandboxed" }, { kind: "command", pattern, action: "allow", scope: "privileged" }]);
  const grant = timedRuleFor(...shell("os-cfg studio undo p"));
  for (const hidden of ["\u0015", "\u001b", "\r", "\u000b", "\u0000", "\u007f", "\u009b"]) for (const command of [`git log ${hidden}./evil`, `os-cfg studio list '${hidden}./evil'`, `git log # ${hidden}./evil`]) {
    const profile = normalizeProfile({ id: "p", name: "P", rules: [...rules, { kind: "command", pattern: command, action: "allow", exact: true }, { kind: "command", pattern: command, action: "allow", exact: true, scope: "unsandboxed" }] });
    const at = JSON.stringify(command);
    assert.equal(matchRules(profile, ...shell(command)), null, at);
    assert.equal(unsandboxedRulesFor(profile, command), null, at);
    assert.equal(rememberRuleFor(...shell(command)), null, at);
    assert.equal(timedRuleFor(...shell(command)), null, at);
    assert.equal(timedGroupCovers(grant, ...shell(command)), false, at);
    assert.equal(privilegedRuleFor(profile, { argv: ["git", "log", `${hidden}x`] }), null, at);
    for (const mode of ["assisted", "auto", "locked"]) for (const unsandboxed of [false, true]) {
      const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
      loop.policyByThread.set("t", { mode, profile });
      const decided = loop._decide(...shell(command, { unsandboxed }), { threadId: "t", homeDir: "/h" });
      assert.equal(decided.decision, mode === "locked" ? "deny" : "ask", at);
      if (mode !== "locked") assert.deepEqual([decided.source, decided.everyTime], ["gate", true], at);
    }
    const registry = new AgentToolRegistry({ getService: async () => null, io: { emit() {} } }, quiet);
    for (const text of [registry.describeAction(...shell(command)), registry.formatInput(...shell(command))]) {
      assert.ok(text.includes(`\\u{${hidden.codePointAt(0).toString(16)}}`), text);
      assert.equal(text.includes(hidden), false, text);
    }
  }
  for (const lang of ["en", "es", "ar", "ta", "hi"]) assert.ok(JSON.parse(fs.readFileSync(new URL(`../src/client/i18n/${lang}.json`, import.meta.url), "utf8"))["Has hidden control characters, shown here as \\u{…}. This always asks you."], lang);
});

test("the card writes out direction marks, invisible characters and look-alike letters, and leaves languages alone", () => {
  const cases = { "rm \u202etxt.exe": "rm \\u{202e}txt.exe", "a\u200bb": "a\\u{200b}b", "git\u00a0log": "git\\u{a0}log", "p\u0430cman -S": "p\\u{430}cman -S", "\u043es-cfg": "\\u{43e}s-cfg", "x\u2028y": "x\\u{2028}y", "a\u200db": "a\\u{200d}b", "\uff4cs": "\\u{ff4c}s" };
  for (const [text, shown] of Object.entries(cases)) { assert.equal(visibleText(text), shown); assert.equal(clientVisibleText(text), shown, "the app's own copy"); }
  for (const text of ["echo a\n\tb", "Привет, мир", "Καλημέρα", "नमस्ते क्\u200dष", "தமிழ்", "مرحبا", "می\u200cخواهم", "👩\u200d💻", "café naïve ñ"]) { assert.equal(visibleText(text), text); assert.equal(clientVisibleText(text), text); }
});

test("the check reads a line as bash does: comments, function definitions, no-break spaces, variables", () => {
  const profile = normalizeProfile({ id: "p", name: "P", rules: [{ kind: "command", pattern: "git log *", action: "allow" }, { kind: "command", pattern: "git *", action: "allow", scope: "unsandboxed" }, { kind: "command", pattern: "git *", action: "allow" }] });
  const grant = timedRuleFor(...shell("os-cfg studio undo p"));
  for (const command of ["git log # '\n./evil\n# '", "git () (./evil)", "git log\u00a0x\n./evil"]) assert.notEqual(matchRules(profile, ...shell(command))?.action, "allow", command);
  assert.equal(matchRules(normalizeProfile({ id: "p", name: "P", rules: [{ kind: "command", pattern: "git log", action: "allow" }] }), ...shell("git\u00a0log")), null, "the program is called git\u00a0log");
  assert.equal(matchRules(profile, ...shell("git log -3 # the last ones")), null, "a comment is outside the small grammar");
  assert.equal(unsandboxedRulesFor(profile, "PAGER='bash -c ./evil' git log"), null);
  for (const command of ["os-cfg studio list # '\n./evil\n# '", "os-cfg studio cursor p c ${x:---remove}", "os-cfg studio cursor p c {--remove,}", "os-cfg studio import p ~root/x", "os-cfg studio import p $HOME/.ssh/id_rsa", "os-cfg studio import p \"$HOME/.ssh/id_rsa\"", "os-cfg studio import p /home/*/.ssh/id_rsa"]) assert.equal(timedGroupCovers(grant, ...shell(command)), false, command);
  for (const command of ["os-cfg studio patch p --ops '[{\"op\":\"add\",\"path\":\"/a\",\"value\":\"$5 *\"}]'", "os-cfg studio import p ~/Videos/a.mp4 --license own"]) assert.equal(timedGroupCovers(grant, ...shell(command), { files: OPEN }), true, command);
});

test("an action approved up front is the same text, not the same words on other lines", () => {
  const plans = new PlanApprovals();
  const here = (command) => shell(command, { cwd: "~/Projects/a" });
  plans.grant("t", [{ tool: "run_shell_command", args: here("echo tidy rm x")[1] }], { byUser: true });
  assert.ok(plans.covers("t", ...here("echo tidy rm x")));
  assert.equal(plans.covers("t", ...here("echo tidy\nrm x")), null);
  assert.ok(plans.covers("t", ...here(" echo  tidy rm x\n")), "blanks between plain words are not part of it");
  for (const [approved, other] of [["echo $(ls a  b)", "echo $(ls a b)"], ["echo 'a  b'", "echo 'a b'"], ["tools/x a\\ ", "tools/x a\\"], ["tools/x", "\u00a0tools/x"]]) {
    plans.grant("t", [{ tool: "run_shell_command", args: here(approved)[1] }], { byUser: true });
    assert.ok(plans.covers("t", ...here(approved))); assert.equal(plans.covers("t", ...here(other)), null, JSON.stringify(other));
    const rule = rememberRuleFor(...here(`${approved} | cat`)); const profile = { rules: [{ ...rule, action: "allow" }] };
    assert.equal(matchRules(profile, ...here(`${approved} | cat`))?.action, "allow"); assert.equal(matchRules(profile, ...here(`${other} | cat`)), null);
  }
  assert.equal(rememberRuleFor(...here("\u00a0tools/x; ls")), null, "a saved rule would lose the blank that names another program");
});

test("a protected file is asked about however an os-cfg line names it", () => {
  const profile = BUILT_IN_PROFILES.find((p) => p.id === "default");
  const asks = (command, extra) => { const m = matchRules(profile, ...shell(command, extra), { homeDir: "/home/u" }); return m?.action === "deny" || (m?.action === "ask" && m.everyTime === true); };
  const file = (name) => [`~/.ssh/${name}`, `/home/u/.ssh/${name}`, `.ssh/${name}`, `./.ssh/${name}`, `~/Documents/../.ssh/${name}`];
  for (const f of file("id_rsa")) for (const command of [`os-cfg projects doc create p d t --body-file=${f}`, `os-cfg projects doc create p d t --body-file ${f}`, `os-cfg projects task update p t --body-file="${f}"`, `os-cfg studio patch p --file=${f}`, `os-cfg studio patch p --file ${f}`,
    `os-cfg projects attachment add p a ${f} --media-type text/plain`, `os-cfg projects attachment add --media-type text/plain p a -- ${f}`, `os-cfg studio import p ${f} --license own`, `/usr/bin/os-cfg studio import --license=own p ${f}`]) assert.equal(asks(command), true, command);
  assert.equal(asks("os-cfg studio import p id_rsa --license own", { cwd: "~/.ssh" }), true, "in the folder it is run from");
  for (const command of ["os-cfg projects doc create p d t --body-file=~/Documents/a.md", "os-cfg studio import p ~/Videos/a.mp4 --license own", "os-cfg projects doc show p id_rsa"]) assert.equal(asks(command), false, command);
  // A profile with file rules only, and any other program's --flag=path.
  const own = normalizeProfile({ id: "o", name: "O", rules: [{ kind: "fileRead", pattern: "~/.ssh/**", action: "deny" }, { kind: "command", pattern: "cat *", action: "allow" }] });
  assert.equal(matchRules(normalizeProfile({ ...own, rules: own.rules.slice(0, 1) }), ...shell("os-cfg studio patch p --file=~/.ssh/x"), { homeDir: "/home/u" })?.action, "deny");
  assert.equal(matchRules(own, ...shell("cat --file=/home/u/.ssh/x"), { homeDir: "/home/u" })?.action, "ask");
  assert.deepEqual(osCfgFiles(["os-cfg", "projects", "folder", "associate", "p", "f", "docs"], { home: "/h" }), { read: [], write: ["/h/docs", "/h/docs/…"] });
  // A grant never reads a password store, nor a file whose real place nobody looked up.
  const grant = timedRuleFor(...shell("os-cfg projects task create p t"));
  assert.equal(timedGroupCovers(grant, ...shell("os-cfg projects doc create p d t --body-file=~/Documents/a.md")), false);
  assert.equal(timedGroupCovers(grant, ...shell("os-cfg projects doc create p d t --body-file=/home/u/.local/share/appmage/keyring/x"), { files: OPEN }), false);
  assert.equal(timedGroupCovers(grant, ...shell("os-cfg projects doc create p d t --body-file=~/Documents/a.md"), { files: OPEN }), true);
});

test("a file is held to the rules of the place it really is in", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "named-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of [".ssh", "Assistant", ".config/appmage", "Projects"]) fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(path.join(home, ".ssh/id_rsa"), "key"); fs.writeFileSync(path.join(home, "Assistant/note.md"), "hi");
  fs.symlinkSync(path.join(home, ".ssh/id_rsa"), path.join(home, "Assistant/link")); fs.symlinkSync(path.join(home, ".ssh"), path.join(home, "Projects/keys"));
  fs.symlinkSync(path.join(home, "nowhere"), path.join(home, "Assistant/dangling"));
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  const scope = { threadId: "t", homeDir: home };
  const covers = async (grant, tool, args, risk = "local-write") => {
    loop._riskClass = async () => ({ risk });
    loop.policyByThread.set("t", { mode: "assisted", profile: BUILT_IN_PROFILES[0] });
    loop._timedAllows.set("t", [{ rule: { ...grant, action: "allow" }, ...endsIn(60_000) }]);
    const operationRisk = await loop._operationRisk(tool, args, scope);
    const permission = loop._decide(tool, args, scope, operationRisk);
    return permission.decision === "allow" || Boolean(loop._earlierYes("t", tool, args, scope, permission, operationRisk));
  };
  const projects = timedRuleFor(...shell("os-cfg projects task create p t", { unsandboxed: true }));
  const doc = (file) => shell(`os-cfg projects doc create p d t --body-file=${file}`, { unsandboxed: true });
  assert.equal(await covers(projects, ...doc(`${home}/Assistant/note.md`)), true);
  for (const file of [`${home}/Assistant/link`, "~/Assistant/link", `${home}/Projects/keys/id_rsa`, `/proc/self/root${home}/Assistant/note.md`, "/dev/fd/3", "/dev/stdin", `${home}/Assistant/dangling`, `${home}/.ss\\\nh/id_rsa`, `"${home}/.ss\\\nh/id_rsa"`]) assert.equal(await covers(projects, ...doc(file)), false, file);
  // The same command as an RPC call the model writes itself: no paths, or its own idea of them.
  const studio = timedRuleFor(...shell("os-cfg studio undo p"));
  const raw = (file, extra) => ["os_rpc_call", { method: "StudioRpc.assetsImport", params: { project: "p", file, license: { id: "own" } }, ...extra }];
  for (const call of [raw(`${home}/.ssh/id_rsa`), raw(`${home}/Assistant/note.md`), raw(`${home}/Assistant/note.md`, { paths: { read: [], write: [] } }), raw("id_rsa")]) assert.equal(await covers(studio, ...call), false, JSON.stringify(call));
  const { ops } = await createCommandRegistry().resolve({ cmd: "studio import", args: { project: "p", file: "~/Assistant/note.md", license: "own" } }, scope);
  assert.equal(await covers(studio, ops[0].tool, ops[0].args), true, "the os tool's own call, with the paths its spec declares");
  // Without an allowance the file rules see it too, whichever way it is named.
  const linked = raw(`${home}/Assistant/link`);
  const refusal = loop._decide(...linked, scope, await loop._operationRisk(...linked, scope));
  assert.deepEqual([refusal.decision, refusal.reason.includes(`${home}/.ssh/id_rsa`)], ["deny", true], "a link to a protected file: refused, with the file it is");
  for (const file of [`${home}/.ssh/id_rsa`, `file://${home}/.ssh/id_rsa`]) {
    const call = raw(file); loop._riskClass = async () => ({ risk: "read" });
    assert.equal(loop._decide(...call, scope, await loop._operationRisk(...call, scope)).everyTime, true, file);
  }
  loop.policyByThread.set("t", { mode: "assisted", profile: BUILT_IN_PROFILES.find((p) => p.id === "developer") });
  const write = ["write_file", { path: "~/Projects/keys/authorized_keys", content: "x" }];
  assert.equal(loop._decide(...write, scope, await loop._operationRisk(...write, scope)).decision, "deny");
});

test("a link followed by .. leads elsewhere than the text: nothing saved covers it, and our own commands open what was checked", async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "climb-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of [".ssh", "Assistant", "Documents"]) fs.mkdirSync(path.join(home, dir));
  fs.writeFileSync(path.join(home, ".ssh/id_rsa"), "FAKE-KEY"); fs.writeFileSync(path.join(home, "Documents/note.md"), "hi");
  fs.symlinkSync(path.join(home, "Documents"), path.join(home, "Assistant/l"));
  const trick = `${home}/Assistant/l/../.ssh/id_rsa`;
  assert.equal(fs.readFileSync(trick, "utf8"), "FAKE-KEY", "the kernel follows the link first");
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet);
  const scope = { threadId: "t", homeDir: home };
  /** Every mode and everything that can skip the question, at once: is the person or the reviewer still asked? */
  const decide = async (rules, [tool, args], { grant, mode = "assisted", from = 0 } = {}) => {
    loop._riskClass = async () => ({ risk: tool === "run_privileged" ? "privileged" : "local-write" });
    loop.policyByThread.set("t", { mode, shell: "auto", osCfg: "auto", profile: { ...BUILT_IN_PROFILES[from], rules: [...BUILT_IN_PROFILES[from].rules, ...rules] } });
    loop._timedAllows.set("t", grant ? [{ rule: { ...grant, action: "allow" }, ...endsIn(60_000) }] : []);
    loop.planApprovals.grant("t", [{ tool, args }], { byUser: true });
    const risk = await loop._operationRisk(tool, args, scope);
    const permission = loop._decide(tool, args, scope, risk);
    const covered = permission.decision === "allow" || Boolean(loop._earlierYes("t", tool, args, scope, permission, risk));
    return covered ? "covered" : permission.decision;
  };
  const projects = timedRuleFor(...shell("os-cfg projects task create p t", { unsandboxed: true }));
  const cat = ["sandboxed", "unsandboxed"].map((scopeName) => ({ kind: "command", pattern: "cat *", action: "allow", ...(scopeName === "unsandboxed" ? { scope: scopeName } : {}) }));
  const unsandboxed = { unsandboxed: true };
  // 1. os-cfg with a 15-minute grant. 2. The same command as the os tool. 3. cat under a saved rule.
  const osTool = async (file) => { const { ops } = await createCommandRegistry().resolve({ cmd: "projects doc create", args: { projectId: "p", documentId: "d", title: "t", bodyFile: file } }, scope); return ops && [ops[0].tool, ops[0].args]; };
  assert.equal(await decide([], shell(`os-cfg projects doc create p d t --body-file=${home}/Documents/note.md`, unsandboxed), { grant: projects }), "covered");
  assert.equal(await decide([], await osTool(`${home}/Documents/note.md`), { grant: projects }), "covered");
  assert.equal(await decide(cat, shell(`cat ${home}/Documents/note.md`, { cwd: "~/Documents" })), "covered");
  for (const [mode, says] of [["assisted", "ask"], ["auto", "review"], ["locked", "deny"]]) {
    assert.equal(await decide([], shell(`os-cfg projects doc create p d t --body-file=${trick}`, unsandboxed), { grant: projects, mode }), says);
    for (const command of [`cat ${trick}`, "cat ~/Assistant/l/../.ssh/id_rsa", "cat l/../.ssh/id_rsa", `cat --file=${trick}`]) for (const extra of [unsandboxed, {}, { ...unsandboxed, cwd: "~/Assistant" }]) assert.ok([says, says === "review" ? "ask" : says].includes(await decide(cat, shell(command, extra), { mode })), `${mode} ${command} ${JSON.stringify(extra)}`); // where the text itself reads ~/.ssh, the person
    assert.equal(await decide(cat, shell("cat key", { ...unsandboxed, cwd: "~/Assistant/l/.." }), { mode }), says, "the folder it runs in");
  }
  const op = await osTool(trick); // resolved in the text: that file is not there, and the key is never opened
  assert.ok(!op || !JSON.stringify(op).includes("FAKE-KEY"));
  fs.mkdirSync(path.join(home, "Assistant/.ssh")); fs.writeFileSync(path.join(home, "Assistant/.ssh/id_rsa"), "mine");
  const built = await osTool(trick);
  assert.ok(JSON.stringify(built).includes("mine") && !JSON.stringify(built).includes("FAKE-KEY"));
  assert.equal(await decide([], built, { grant: projects }), "ask");
  assert.equal(absolutePath(trick, { home }), path.join(home, "Assistant/.ssh/id_rsa")); assert.equal(absolutePath("l/../x", { cwd: "/c", home }), "/c/x");
  // Saved exact lines, administrator rules, file rules, RPC rules and a profile that lets changes run.
  const developer = BUILT_IN_PROFILES.findIndex((p) => p.id === "developer");
  const line = `cat ${trick} | wc -c`;
  const saved = (text) => [{ kind: "command", pattern: text, exact: true, folder: home, action: "allow", scope: "unsandboxed" }, { kind: "command", pattern: text, exact: true, folder: home, action: "allow" }];
  for (const extra of [unsandboxed, {}]) assert.equal(await decide(saved(line), shell(line, { ...extra, cwd: home })), "ask");
  const inside = (text) => matchRules({ rules: saved(text) }, "run_shell_command", { command: text, cwd: home }, { homeDir: home, files: OPEN })?.action;
  assert.deepEqual([inside("cat l/../x"), inside("cat l/x")], [undefined, "allow"], "the same without the ..");
  assert.equal(await decide([{ ...cat[0], scope: "privileged" }], ["run_privileged", { argv: ["cat", trick] }]), "ask");
  const rpc = ["os_rpc_call", { method: "StudioRpc.assetsImport", params: { project: "p", file: trick } }];
  assert.equal(await decide([{ kind: "rpc", pattern: "StudioRpc.*", action: "allow" }], rpc, { from: developer }), "ask");
  assert.equal(rememberRuleFor(...shell(line)), null); assert.equal(timedRuleFor(...shell(`cat ${trick}`)), null);
  const registry = loop.toolRegistry; registry._threadProfiles.set("t", { profile: { ...BUILT_IN_PROFILES[0], rules: cat }, homeDir: home });
  registry.osCfgRisk = async () => ({ path: "projects doc show", risk: "read" });
  assert.equal((await registry._authorizeSandboxOsCfg("t", ["projects", "doc", "create", "p", "d", "t", `--body-file=${trick}`])).ok, false);
  // Names that only look like it.
  for (const word of ["a..b", "main..", "v1...v2", "x.../y".replace("/y", ""), "..."]) assert.equal(await decide([{ kind: "command", pattern: "git log *", action: "allow" }], shell(`git log ${word}`)), "covered", word);
});

test("a path the shell fills in is never covered by an allowance or a rule, and always asked outside the sandbox", async () => {
  const any = normalizeProfile({ id: "p", name: "P", rules: ["cat *", "*", "os-cfg *"].flatMap((pattern) => [{ kind: "command", pattern, action: "allow" }, { kind: "command", pattern, action: "allow", scope: "unsandboxed" }]) });
  const grant = timedRuleFor(...shell("os-cfg projects task create p t", { unsandboxed: true }));
  for (const file of ["$HOME/.ssh/x", "\"$HOME/.ssh/x\"", "${HOME}/.ssh/x", "$(echo ~)/.ssh/x", "`echo ~`/.ssh/x", "~/.s*h/x", "~/.ss[h]/x"]) {
    for (const command of [`cat ${file}`, `os-cfg projects doc create p d t --body-file=${file}`]) {
      const call = shell(command, { unsandboxed: true });
      assert.equal(matchRules(any, ...call, { homeDir: "/home/u", files: OPEN })?.action === "allow", false, command);
      assert.equal(unsandboxedRulesFor(any, command), null, command);
      assert.equal(timedGroupCovers(grant, ...call, { files: OPEN }), false, command);
      for (const [mode, says] of [["assisted", "ask"], ["auto", "review"], ["locked", "deny"]]) assert.equal(decidePermission({ toolName: call[0], args: call[1], scope: { homeDir: "/home/u" }, policy: { shell: "auto", profile: any, mode } }).decision, says, `${mode}: ${command}`);
    }
  }
});

test("the same words in another folder are another action", () => {
  const plans = new PlanApprovals();
  const covers = (call) => plans.covers("t", ...call);
  const at = (command, cwd) => shell(command, cwd ? { cwd } : {});
  const inside = (profile, command, cwd) => matchRules(profile, "run_shell_command", { command, ...(cwd ? { cwd } : {}) }, { homeDir: "/home/u", files: OPEN })?.action === "allow";
  for (const command of ["./install.sh", "bash install.sh", "bash installer", "rm notes", "make -C sub/x", "tar --file=a.tar", "tools/x -v"]) {
    plans.grant("t", [{ tool: "run_shell_command", args: at(command, "/a/")[1] }], { byUser: true });
    assert.ok(covers(at(command, "/a")), command);
    assert.equal(covers(at(command, "/b")), null, command); assert.equal(covers(at(command)), null, command);
    assert.match(notPlannable(...at(command)).fix, /cwd/u);
    const rule = rememberRuleFor(...at(`${command} && df -h`, "/a"));
    assert.equal(rule.folder, "/a"); assert.equal(rememberRuleFor(...at(`${command} && df -h`)), null);
    const profile = normalizeProfile({ id: "p", name: "P", rules: [{ ...rule, action: "allow" }] });
    assert.equal(profile.rules[0].folder, "/a", "kept when the profile is saved");
    const allowed = (cwd) => inside(profile, `${command} && df -h`, cwd);
    assert.deepEqual([allowed("/a"), allowed("/b"), allowed(null)], [true, false, false], command);
  }
  // Remembering one program of a folder, by itself.
  const own = { ...rememberRuleFor(...at("./install.sh --all", "~/a")), action: "allow" };
  assert.deepEqual([own.pattern, own.folder], ["./install.sh *", "~/a"]); assert.equal(rememberRuleFor(...at("bash install.sh")), null);
  const says = (cwd) => inside({ rules: [own] }, "./install.sh --all", cwd);
  assert.deepEqual([says("/home/u/a"), says("/home/u/b"), says(null)], [true, false, false]);
  assert.equal(inside({ rules: [{ ...own, folder: undefined }] }, "./install.sh --all", "/home/u/a"), false, "a rule that names no folder");
  const before = { kind: "command", pattern: "./install.sh && df -h", exact: true, action: "allow" };
  assert.equal(inside({ rules: [before] }, before.pattern, "/a"), false, "a line saved before rules named their folder");
  // Only an os-cfg command, whose files are declared, needs no folder.
  for (const command of ["df -h", "/opt/x/run --now", "cat ~/a.txt"]) { plans.grant("t", [{ tool: "run_shell_command", args: at(command)[1] }], { byUser: true }); assert.equal(covers(at(command)), null, command); }
  for (const command of ["os-cfg projects task create p t"]) { plans.grant("t", [{ tool: "run_shell_command", args: at(command)[1] }], { byUser: true }); assert.ok(covers(at(command)), command); }
  // Outside the sandbox and as administrator nothing is covered; the reviewer is told of the same step in the same folder.
  for (const [tool, args, elsewhere] of [["run_privileged", { argv: ["cp", "a", "b"], reason: "Copies a." }, { argv: ["cp", "a", "b"], reason: "Copies a.", cwd: "/srv" }], ["run_shell_command", { command: "cp a b", cwd: "/a", unsandboxed: true }, { command: "cp a b", cwd: "/b", unsandboxed: true }]]) {
    plans.grant("t", [{ tool, args }], { byUser: true });
    assert.deepEqual([covers([tool, args]), plans.agreed("t", tool, args), plans.agreed("t", tool, elsewhere)], [null, true, false], tool);
  }
  // Under an allowance, a file named relative to a folder nobody gave is not covered.
  const grant = timedRuleFor(...shell("os-cfg projects task create p t"));
  const doc = (cwd) => timedGroupCovers(grant, ...shell("os-cfg projects doc create p d t --body-file=a.md", cwd ? { cwd } : {}), { files: OPEN });
  assert.deepEqual([doc(null), doc("~/Documents")], [false, true]);
});

test("Remember on a command no rule can cover saves nothing, never a rule for every command", async () => {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet); const saved = [];
  loop.approvalStore.addRule = (rule) => saved.push(rule);
  loop.policyByThread.set("t", { profile: BUILT_IN_PROFILES[0], rememberRule: async (rule) => saved.push(rule) });
  loop.toolRegistry.execute = async () => ({ ok: true }); loop._runModelLoop = async () => ({ type: "final" });
  for (const command of ["bash install.sh", "cat ~/a/../x"]) {
    const [toolName, args] = shell(command);
    loop.pendingApprovals.set("a", { id: "a", threadId: "t", config: {}, messages: [], toolCallId: "c", toolName, args, scope: { threadId: "t", homeDir: "/home/u" }, iteration: 0, maxIterations: 1, toolActivity: [] });
    await loop.resumeApproval("a", true, () => {}, { persist: true }).catch(() => {});
    assert.equal(loop.pendingApprovals.has("a"), false, "it was answered");
  }
  assert.deepEqual(saved, []);
});

test("the sandbox's os-cfg is checked in the folder it will run in", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "broker-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  const broker = await new AgentOsCfgBroker({ socketPath: path.join(dir, "s"), threadId: "t", homeDir: dir, authorize: async (...args) => { asked.push(args); return { ok: false, reason: "test" }; } }).start();
  t.after(() => broker.stop());
  await new Promise((resolve, reject) => { const client = net.connect(path.join(dir, "s"), () => client.write(`${JSON.stringify({ argv: ["projects", "list"], cwd: "/srv/x" })}\n`)); client.on("close", resolve).on("error", reject).resume(); });
  assert.deepEqual(asked, [[["projects", "list"], "/srv/x"]]);
});

test("a saved pattern covers a line only as a profile's own rule would", async () => {
  const store = new PersistentApprovalStore(path.join(os.tmpdir(), "never-written.json"));
  store.rules = [{ toolName: "run_shell_command", pattern: "git log*", action: "allow" }, { toolName: "run_shell_command", pattern: "df  -h | cat -n", action: "allow" }, { toolName: "run_shell_command", pattern: "sh x $Y", action: "allow" }, { toolName: "run_shell_command", pattern: "cat ~/a/../x", action: "allow" }, { toolName: "run_shell_command", pattern: "os-cfg projects doc create p d t --body-file=/a/../x", action: "allow" }, { toolName: "read_file", pattern: "/home/u/Projects/*", action: "allow" }];
  const says = (command, cwd) => store.matches("run_shell_command", { command, ...(cwd ? { cwd } : {}) });
  assert.equal(says("git log -3"), "allow"); for (const cwd of [null, "/srv"]) assert.equal(says("df  -h | cat -n", cwd), null, "a line saved before rules named their folder");
  assert.equal(says("sh x $Y"), null, "saved without saying for which folder");
  assert.equal(says("cat ~/a/../x"), null, "a path that can lead elsewhere"); assert.equal(says("os-cfg projects doc create p d t --body-file=/a/../x"), null);
  for (const line of ["git log; ./evil", "git log -3 $(./evil)", "git log-evil/../x"]) assert.equal(says(line), null, line);
  assert.equal(store.matches("read_file", { path: "/home/u/Projects/../.ssh/id_rsa" }), null);
});

test("a line whose command only the shell knows is asked about even where commands run freely", () => {
  const decide = (command, mode) => decidePermission({ toolName: "run_shell_command", args: { command }, scope: { homeDir: "/home/u" }, policy: { shell: "auto", profile: BUILT_IN_PROFILES[0], mode }, requiresApproval: () => true, categoryOf: { run_shell_command: "shell" } }).decision;
  for (const line of ["$X push", "$(echo git) push", "`echo git` push", "g?t push", "git 'push"]) { assert.equal(decide(line, "assisted"), "ask", line); assert.equal(decide(line, "locked"), "deny", line); }
  assert.equal(decide("ls *.txt 2>/dev/null", "locked"), "allow", "the policy for commands still answers for the rest");
});

test("real terminal: what a program leaves unread never reaches the prompt", { skip: noHelper }, async (t) => {
  const { home, marker, run, registry } = realTerminal(t);
  for (const text of [`${home}/planted\n`, `x\n${home}/planted\n${home}/planted\n`]) {
    const started = await run("sleep 1.2; echo over", { yield_ms: 200 });
    const typed = await registry.agentTerminal.write("t", started.job_id, { text, waitMs: 5000 });
    assert.equal(typed.running, false); assert.match(typed.output, /over/u);
    assert.match((await run("echo next")).stdout, /^next$/mu);
    assert.equal(fs.existsSync(marker), false, text);
  }
  const started = await run("read -r a; read -r b; echo \"$a-$b\"", { yield_ms: 200 });
  assert.match((await registry.agentTerminal.write("t", started.job_id, { text: "one\ntwo\n", waitMs: 5000 })).output, /one-two/u, "a running program gets every line");
});

test("the definition refuses a command that changes something and makes no choice", () => {
  const define = (spec) => checkCliGroup({ namespace: "x", rpcClass: "XRpc", commands: { go: { description: "Does the thing once", rpc: "go", params: () => ({}), ...spec } } });
  assert.throws(() => define({ risk: "local-write" }), /x go changes something: give it allowance/u);
  assert.ok(define({ risk: "local-write", allowance: asksAgain("the person decides") }));
  for (const risk of ["read", "outward", "destructive", "privileged"]) assert.ok(define({ risk }), risk);
  assert.throws(() => checkCliGroup({ namespace: "x", commands: { go: { description: "Does the thing once", to: () => ({}) } } }), /changes something/u);
});

test("typing into a running program: keys by name only, nothing after one that ends it", async () => {
  const written = [];
  const terminal = new AgentTerminal({ pty: { write: (_id, data) => written.push(data), lastUserInputAt: () => 0 } });
  terminal._jobs.set("j", { id: "j", threadId: "t", sessionId: "s", done: false, output: "", waiters: new Set(), attended: 0, startedAt: 0 });
  for (const input of [{ text: "\u0003./evil\r" }, { text: "x\u001a" }, { keys: ["ctrl-c", "up", "enter"] }, { keys: ["ctrl-z", "enter"] }]) assert.equal((await terminal.write("t", "j", input)).refused, true, JSON.stringify(input));
  assert.equal((await terminal.typeSecret("t", "j", "pw\u0003./evil")).refused, true);
  assert.deepEqual(written, []);
  await terminal.write("t", "j", { text: "yes", keys: ["enter"], waitMs: 100 });
  assert.deepEqual(written, ["yes\r"]);
});
