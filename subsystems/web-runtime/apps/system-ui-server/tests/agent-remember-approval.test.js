// "Remember" on an approval saves a rule in the conversation's own profile copy
// (not the old global store); scripts are remembered by their exact text; history pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { endsIn } from "../../user-session-server/src/runtime-kit/TimeSinceStart.js";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, matchRules, normalizeProfile, privilegedRuleFor, rememberRuleFor, timedGroupCovers, timedRuleFor, unsandboxedRulesFor } from "../src/server/ai/permissions/PermissionProfiles.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/groups.js";
import { asksAgain, cliGroupRisk, commandPath, covered as opensFor, checkCliGroup } from "../src/server/ai/commands/cli/CliGroup.js";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("suggested rules: subcommand, root flag, exact script, folder, site", () => {
  assert.deepEqual(rememberRuleFor("run_shell_command", { command: "git commit -m x" }), { kind: "command", pattern: "git commit *" });
  assert.deepEqual(rememberRuleFor("run_privileged", { argv: ["pacman", "-S", "htop"] }), null, "as administrator a yes is for this one time");
  assert.deepEqual(rememberRuleFor("run_shell_command", { command: "git commit -m x", cwd: "/srv", unsandboxed: true }), null, "and outside the sandbox");
  const script = "for f in *.png; do\n  mv \"$f\" sorted/\ndone";
  assert.deepEqual(rememberRuleFor("run_shell_command", { command: script, cwd: "~/Pictures/" }), { kind: "command", pattern: script, exact: true, folder: "~/Pictures" });
  assert.equal(rememberRuleFor("run_shell_command", { command: script }), null, "which folder's files is not known");
  assert.deepEqual(rememberRuleFor("write_file", { path: "~/Projects/a/b.js" }), { kind: "fileWrite", pattern: "~/Projects/a/**" });
  assert.deepEqual(rememberRuleFor("web_fetch", { url: "https://wiki.archlinux.org/title/Iwd" }), { kind: "url", pattern: "https://wiki.archlinux.org/*" });
  assert.equal(rememberRuleFor("avatar_control", {}), null);
});

test("an exact (remembered script) rule allows only that exact text; its * is not a wildcard", () => {
  const line = "rm -f ~/tmp/*.log && df -h";
  const profile = normalizeProfile({ id: "p", name: "P", rules: [{ kind: "command", pattern: line, action: "allow", exact: true, folder: "/srv" }] });
  assert.equal(profile.rules[0].exact, true);
  assert.equal(matchRules(profile, "run_shell_command", { command: line, cwd: "/srv" })?.action, "allow");
  assert.equal(matchRules(profile, "run_shell_command", { command: line }), null, "the folder is not known");
  assert.equal(matchRules(profile, "run_shell_command", { command: "rm -f ~/tmp/*.log && rm -rf ~", cwd: "/srv" }), null);
  assert.equal(matchRules(profile, "run_shell_command", { command: "rm -f ~/x && df -h", cwd: "/srv" }), null);
});

test("regression: Remember writes into the thread's profile copy, with the user's edited pattern", async () => {
  const replies = [
    { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "/tmp/notes/a.txt", content: "hi" }) } }] } },
    { message: { role: "assistant", content: "done" } },
  ];
  let n = 0;
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => replies[n++] }, log);
  const remembered = [];
  const policy = { fileWrite: "approval", profile: { id: "mine", name: "Mine", sourceId: "mine", rules: [] } };
  Object.defineProperty(policy, "rememberRule", { value: async (rule, opts) => remembered.push({ rule, opts }), enumerable: false });
  loop.policyByThread.set("t1", policy);
  const legacy = [];
  loop.approvalStore.addRule = (r) => legacy.push(r);
  const paused = await loop.startTurn({ threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: tmp("remember-") }, "write");
  assert.equal(paused.type, "pendingApproval");
  assert.deepEqual(paused.approval.remember, { kind: "fileWrite", pattern: "/tmp/notes/**", profileName: "Mine", profileEditable: true });
  // Regression: a window that reopens the thread gets the same card (Remember included).
  assert.deepEqual(loop.findPendingApprovalByThread("t1").remember, paused.approval.remember);
  await loop.resumeApproval(paused.approval.id, true, () => {}, { persist: true, pattern: "/tmp/**", alsoProfile: true });
  assert.deepEqual(remembered, [{ rule: { kind: "fileWrite", pattern: "/tmp/**", action: "allow" }, opts: { alsoProfile: true } }]);
  assert.equal(legacy.length, 0);
});

test("history pages run backwards from the newest and carry each message's seq", async (t) => {
  const store = new SqliteThreadStore(tmp("pages-"));
  t.after(() => store.close()); // an open store keeps the test process from ending
  await store.append("t", Array.from({ length: 7 }, (_, i) => ({ role: "user", content: `m${i}` })));
  const newest = await store.loadPage("t", { limit: 3 });
  assert.deepEqual(newest.messages.map((m) => m.content), ["m4", "m5", "m6"]);
  assert.equal(newest.hasMore, true);
  assert.equal(newest.messages[0].seq, newest.oldestSeq);
  const older = await store.loadPage("t", { beforeSeq: newest.oldestSeq, limit: 3 });
  assert.deepEqual(older.messages.map((m) => m.content), ["m1", "m2", "m3"]);
  const oldest = await store.loadPage("t", { beforeSeq: older.oldestSeq, limit: 3 });
  assert.deepEqual(oldest.messages.map((m) => m.content), ["m0"]);
  assert.equal(oldest.hasMore, false);
});

const osCfg = CLI_GROUPS.flatMap((group) => Object.entries(cliGroupRisk(group)));
const withRule = (rule) => normalizeProfile({ id: "p", name: "P", rules: [{ ...rule, action: "allow" }] });
/** Whether the rule allows an os-cfg command in the sandbox, outside it, or as root. */
const allowing = (rule) => {
  const [inside, outside, root] = [undefined, "unsandboxed", "privileged"].map((scope) => withRule({ ...rule, ...(scope ? { scope } : {}) }));
  return (words) => {
    const command = ["os-cfg", ...words].join(" ");
    return [matchRules(inside, "run_shell_command", { command })?.action === "allow", Boolean(unsandboxedRulesFor(outside, command)),
      privilegedRuleFor(root, { argv: ["os-cfg", ...words] })?.action === "allow"];
  };
};
const allows = (rule, words) => allowing(rule)(words);

test("remembering an os-cfg command covers exactly that command, in every group", () => {
  const tool = "run_shell_command";
  assert.deepEqual(rememberRuleFor(tool, { command: "os-cfg user list" }), { kind: "command", pattern: "os-cfg user list", exact: true });
  assert.deepEqual(rememberRuleFor("run_privileged", { argv: ["/usr/bin/os-cfg", "user", "list"] }), null);
  const changing = osCfg.filter(([, risk]) => risk !== "read");
  assert.ok(changing.length > 200);
  for (const [read] of osCfg.filter(([, risk]) => risk === "read")) {
    const rule = rememberRuleFor(tool, { command: `os-cfg ${read}` });
    const allowed = allowing(rule);
    assert.deepEqual(allowed(read.split(" ")), [true, false, false], `${read}: no saved rule outside the sandbox or as administrator`);
    for (const [change] of changing) if (allowed([...change.split(" "), "x"]).some(Boolean)) assert.fail(`${read} -> ${change}`);
  }
});

test("a broad os-cfg rule saved earlier covers only what reads; a change needs a rule that names it", () => {
  for (const pattern of ["os-cfg *", "os-cfg user *", "os-cfg disk *", "os-cfg app *", "/usr/bin/os-cfg *"]) {
    const allowed = allowing({ kind: "command", pattern });
    for (const [name, risk] of osCfg) if (risk !== "read" && allowed([...name.split(" "), "x"]).some(Boolean)) assert.fail(`${pattern} -> ${name}`);
  }
  assert.deepEqual(allows({ kind: "command", pattern: "os-cfg user *" }, ["user", "list"]), [true, false, false], "no pattern outside the sandbox or as administrator");
  assert.deepEqual(allows({ kind: "command", pattern: "os-cfg *" }, ["user", "delete", "dee"]), [false, false, false]);
  assert.deepEqual(allows({ kind: "command", pattern: "os-cfg *" }, ["rpc", "call", "SystemRpc.deleteUser", "{}"]), [false, false, false]);
  assert.deepEqual(allows({ kind: "command", pattern: "os-cfg *" }, ["no", "such"]), [false, false, false], "unknown is not reading");
  assert.deepEqual(allows({ kind: "command", pattern: "os-cfg app remove *" }, ["app", "remove", "x"]), [true, false, false]);
  // The everyday controls keep working: their rules name the command.
  for (const command of ["os-cfg record start", "os-cfg wallpaper change x", "os-cfg rpc call SystemRpc.startScreencast '{}'"]) {
    assert.equal(matchRules(BUILT_IN_PROFILES[0], "run_shell_command", { command })?.action, "allow", command);
  }
});

// --- "Allow for 15 minutes" --------------------------------------------------------------

const shellCall = (command, extra = {}) => ["run_shell_command", { command, ...extra }];
const specOf = new Map(CLI_GROUPS.flatMap((group) => Object.entries(group.commands).map(([name, spec]) => [[group.namespace, name].filter(Boolean).join(" "), spec])));
const RISKS = ["read", "local-write"];
const effectOf = (spec) => (typeof spec.effect === "string" ? spec.effect : spec.effect?.effect) || null;

test("every command that changes something chooses, in its own spec and with a reason, whether an allowance covers it", () => {
  const silent = [];
  for (const group of CLI_GROUPS) for (const [name, spec] of Object.entries(group.commands)) {
    if (spec.surface === "cli-only") continue;
    const changes = spec.risk ? spec.risk === "local-write" : typeof spec.effect === "function" || !["read", "outward", "destructive"].includes(effectOf(spec));
    if (changes && !(typeof spec.allowance?.covered === "boolean" && spec.allowance.why.length >= 12)) silent.push(commandPath(group, name));
  }
  assert.deepEqual(silent, [], "add allowance: covered(\"why\") or asksAgain(\"why\") to the spec (CliGroup.js)");
  // What leaves the computer, deletes or needs the administrator cannot opt in.
  const group = (spec) => checkCliGroup({ namespace: "x", rpcClass: "XRpc", commands: { go: { description: "Does the thing once", rpc: "go", params: () => ({}), ...spec } } });
  for (const risk of ["outward", "destructive", "privileged"]) assert.throws(() => group({ risk, allowance: opensFor("made many times") }), /may be covered/u, risk);
  assert.throws(() => group({ risk: "local-write", allowance: true }), /allowance is/u);
  assert.ok(group({ risk: "local-write", allowance: asksAgain("the person decides") }));
});

test("only the opted-in commands start or join an allowance, and the closed ones stay closed by every road", () => {
  const opened = new Set(); const catalogue = JSON.parse(fs.readFileSync(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const rpcRisk = new Map(catalogue.sources.rpc.methods.map((m) => [m.id, m.risk]));
  for (const group of CLI_GROUPS) for (const [name, spec] of Object.entries(group.commands)) {
    const path = commandPath(group, name);
    if (!timedRuleFor("run_shell_command", { command: `os-cfg ${path}` })) continue;
    opened.add(path);
    assert.ok((spec.allowance || group.readAllowance)?.covered, `${path} opted in`);
    for (const rpc of typeof spec.rpc === "string" ? [spec.rpc] : spec.rpcs || []) {
      const risk = rpcRisk.get(`${spec.rpcClass || group.rpcClass}.${rpc}`);
      assert.ok(!risk || RISKS.includes(risk), `${path} runs ${rpc}, which is ${risk}`);
    }
  }
  assert.deepEqual([...new Set([...opened].map((path) => path.split(" ")[0]))].sort(), ["projects", "studio"]);
  for (const path of ["machines box create", "machines box configure", "machines component create", "machines blueprint apply", "app install", "app update", "app repo add", "app repo enable", "studio capture start",
    "studio preview-share", "studio preview-lan", "voip dial", "voip agent dial", "voip transfer", "account sign-out", "account use", "account sync-install-apps", "record start", "thread send", "chat send",
    "create deploy", "create publish", "studio narrate", "studio music", "files move"]) {
    assert.ok(specOf.has(path), path);
    assert.equal(opened.has(path), false, path);
    const { rpc, rpcClass } = specOf.get(path);
    const group = CLI_GROUPS.find((g) => g.commands[path.split(" ").slice(1).join(" ")] === specOf.get(path));
    if (typeof rpc === "string") assert.equal(timedRuleFor("os_rpc_call", { method: `${rpcClass || group.rpcClass}.${rpc}` }, "local-write"), null, `${path} as its RPC`);
  }
  // A message or anything else that leaves the computer, whatever tool it goes through.
  for (const call of [["os_rpc_call", { method: "ChatRpc.sendMessage" }], ["web_fetch", { url: "https://example.org/x" }], ["run_shell_command", { command: "git push origin main" }]]) assert.equal(timedRuleFor(...call, "outward"), null, call[0]);
  assert.equal(timedRuleFor("delete_file", { path: "~/a/b.txt" }), null);
});

test("a rule or an allowance accepts only the system's own os-cfg, alone and without variables set for it", () => {
  const profile = normalizeProfile({ id: "p", name: "P", rules: [{ kind: "command", pattern: "os-cfg studio undo *", action: "allow" }, { kind: "command", pattern: "/usr/bin/os-cfg studio undo *", action: "allow" }, { kind: "command", pattern: "*/os-cfg *", action: "allow" }, { kind: "command", pattern: "export *", action: "allow" }] });
  const rule = timedRuleFor("run_shell_command", { command: "os-cfg studio undo p" });
  for (const name of ["os-cfg", "/usr/bin/os-cfg"]) {
    assert.equal(matchRules(profile, "run_shell_command", { command: `${name} studio undo p` })?.action, "allow", name);
    assert.equal(timedGroupCovers(rule, "run_shell_command", { command: `${name} studio undo p` }), true, name);
  }
  for (const command of ["./os-cfg studio undo p", "~/Assistant/os-cfg studio undo p", "/tmp/os-cfg studio undo p", "BUN_OPTIONS=--preload=./x.js os-cfg studio undo p", "NODE_OPTIONS=x os-cfg studio undo p",
    "export BUN_OPTIONS=--preload=./x.js && os-cfg studio undo p", "PATH=.; os-cfg studio undo p"]) {
    assert.equal(matchRules(profile, "run_shell_command", { command })?.action === "allow", false, `rule: ${command}`);
    assert.equal(timedGroupCovers(rule, "run_shell_command", { command }), false, `allowance: ${command}`);
    assert.equal(timedRuleFor("run_shell_command", { command })?.group, undefined, `starts: ${command}`);
  }
});

test("an allowance for 15 minutes covers its group up to the approved risk, in every group, and nothing that removes", () => {
  let covered = 0;
  for (const [approved, risk] of osCfg) {
    const rule = timedRuleFor(...shellCall(`os-cfg ${approved}`));
    const spec = specOf.get(approved);
    if (["destructive", "privileged"].includes(risk) || spec.surface === "cli-only" || risk === "outward") assert.equal(rule, null, approved);
    if (!rule) continue;
    for (const [other, otherRisk] of osCfg) {
      if (!timedGroupCovers(rule, ...shellCall(`os-cfg ${other} x`))) continue;
      covered += 1;
      if (other.split(" ")[0] !== approved.split(" ")[0] || RISKS.indexOf(otherRisk) < 0 || RISKS.indexOf(otherRisk) > RISKS.indexOf(risk)
        || specOf.get(other).surface === "cli-only" || /\b(delete|erase|remove|clear|revoke|release)\b/u.test(other)) assert.fail(`${approved} -> ${other}`);
    }
  }
  assert.ok(covered > 500);
});

test("an allowance: Studio work goes on, through os-cfg and the os tool; deletes, root and other groups still ask", () => {
  const rule = timedRuleFor(...shellCall("os-cfg studio patch p1 ops.json"));
  assert.deepEqual(rule, { kind: "command", pattern: "os-cfg studio *", group: "studio", upTo: "local-write" });
  const covers = (...call) => timedGroupCovers(rule, ...call);
  for (const command of ["os-cfg studio patch p1 other.json", "os-cfg studio undo p1", "os-cfg studio list", "os-cfg studio cursor p c --apply", "os-cfg studio undo p1 && os-cfg studio list"]) assert.equal(covers(...shellCall(command)), true, command);
  for (const command of ["os-cfg studio region remove p r", "os-cfg studio cursor p c --remove", "os-cfg studio cache clear", "os-cfg user list", "os-cfg chat send x", "os-cfg studio undo p1 && rm x",
    "bash -c 'os-cfg studio undo p1'", "os-cfg studio nonsense", "os-cfg rpc call StudioRpc.patch {}", "os-cfg user delete dee"]) assert.equal(covers(...shellCall(command)), false, command);
  assert.equal(covers("run_privileged", { argv: ["os-cfg", "studio", "undo", "p1"] }), false, "as root");
  const [patch, undo] = ["studio patch", "studio undo"].map((name) => specOf.get(name)).map((spec) => `StudioRpc.${typeof spec.rpc === "string" ? spec.rpc : spec.rpcs[0]}`);
  assert.deepEqual(timedRuleFor("os_rpc_call", { method: patch }, "local-write"), rule, "the os tool is the same command");
  assert.equal(covers("os_rpc_call", { method: undo, params: { project: "p" } }), true);
  assert.equal(covers("os_rpc_call", { method: undo, params: { remove: true } }), false);
  assert.equal(covers("os_rpc_call", { method: "SystemRpc.deleteUser" }), false);
  // Starts no allowance at all.
  for (const call of [shellCall("os-cfg app remove flatpak x"), shellCall("os-cfg user list"), shellCall("os-cfg workflow approve w"), shellCall("os-cfg create deploy p"), shellCall("os-cfg studio undo p && os-cfg app open x"),
    ["run_privileged", { argv: ["os-cfg", "studio", "list"] }], ["os_rpc_call", { method: "SystemRpc.deleteUser" }]]) assert.equal(timedRuleFor(...call), null, JSON.stringify(call));
  assert.equal(timedRuleFor("os_rpc_call", { method: "Unmapped.delete" }, "destructive"), null);
  // Remember stays at the exact command, and other actions keep their pattern.
  assert.equal(rememberRuleFor(...shellCall("os-cfg studio patch p1 ops.json")).exact, true);
  assert.deepEqual(timedRuleFor(...shellCall("git commit -m x")), { kind: "command", pattern: "git commit *" });
});

test("an allowance never answers for the person's own ask rule, a question asked every time, or a riskier operation", () => {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, log);
  loop._timedAllows.set("t", [{ rule: { ...timedRuleFor(...shellCall("os-cfg studio undo p")), action: "allow" }, ...endsIn(60_000) }]);
  const asks = (permission, risk = "local-write", extra = {}) => loop._earlierYes("t", ...shellCall("os-cfg studio patch p x", extra), { homeDir: "/h" }, { decision: "ask", ...permission }, { risk })?.source === "timed";
  assert.equal(asks({ decision: "ask", source: "risk" }), true);
  assert.equal(asks({ decision: "ask", source: "rule" }), false);
  assert.equal(asks({ decision: "ask", source: "risk", everyTime: true }), false);
  assert.equal(asks({ decision: "ask", source: "risk" }, "destructive"), false);
  assert.equal(asks({ decision: "ask", source: "risk" }, "outward"), false, "leaves the computer");
  assert.equal(asks({ decision: "ask", source: "risk", outward: true }), false, "leaves the computer");
  assert.equal(asks({ decision: "ask", source: "unsandboxed" }, "local-write", { unsandboxed: true }), false, "outside the sandbox needs its own");
});
