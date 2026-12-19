// Which command an os-cfg line runs (osCfgCommand.js), compared with os-cfg's own parser for every
// command of every group. `os-cfg user -- delete bob` runs "user delete" and once read as "user",
// so a rule "os-cfg user *" covered it. Everything here comes from the command definitions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { registerCliGroups, cliInputsOf, commandPath, onCli } from "../src/server/ai/commands/cli/CliGroup.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/groups.js";
import { osCfgCommand } from "../src/server/ai/commands/cli/osCfgCommand.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { matchRules, privilegedRuleFor, rememberRuleFor, timedRuleFor, unsandboxedRulesFor } from "../src/server/ai/permissions/PermissionProfiles.js";
import { removesAccount } from "../src/server/ai/privileged/PrivilegedCommand.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };

const COMMANDS = CLI_GROUPS.flatMap((group) => Object.entries(group.commands).filter(([, spec]) => onCli(spec)).map(([name, spec]) => {
  const inputs = cliInputsOf(spec).filter((input) => input.positional || input.required);
  return {
    path: commandPath(group, name), risk: spec.risk || null,
    positional: inputs.filter((i) => i.positional).map(() => "a"),
    options: inputs.filter((i) => !i.positional).flatMap((i) => [i.flag.match(/--[\w-]+/u)[0], ...(/[<[]/u.test(i.flag) ? ["1"] : [])]),
  };
}));

// os-cfg's own commander tree; every action only notes which command ran.
let ran = null;
const program = new Command();
const parsedOnly = CLI_GROUPS.map((group) => ({ ...group, commands: Object.fromEntries(Object.entries(group.commands)
  .map(([name, spec]) => [name, typeof spec.params === "function" ? { ...spec, params: () => ({}) } : spec])) })); // the placeholder values need not make sense
registerCliGroups(program, parsedOnly, { run() {}, resolve() {}, actions: Object.fromEntries(COMMANDS.map(({ path }) => [path, () => { ran = path; }])) });
const ways = []; // every way to write a command, from the tree itself
(function walk(command, spelled) {
  command.exitOverride().configureOutput({ writeErr() {}, writeOut() {} });
  if (command._actionHandler) ways.push(...spelled);
  for (const child of command.commands) walk(child, spelled.flatMap((way) => [child.name(), ...child.aliases()].map((word) => [...way, word])));
}(program, [[]]));

async function really(words) {
  ran = null;
  try { await program.parseAsync(["node", "os-cfg", ...words]); } catch { /* refused: nothing ran */ }
  return ran;
}

const allow = (pattern, extra = {}) => ({ id: "p", name: "P", rules: [undefined, "unsandboxed", "privileged"].map((scope) => ({ kind: "command", pattern, action: "allow", ...(scope ? { scope } : {}), ...extra })) });
const covered = (profile, words) => Boolean(matchRules(profile, "run_shell_command", { command: words.join(" ") })?.action === "allow"
  || unsandboxedRulesFor(profile, words.join(" ")) || privilegedRuleFor(profile, { argv: words })?.action === "allow");

test("every command, alias included, is recognised as the one os-cfg runs", async () => {
  assert.ok(COMMANDS.length > 400);
  let aliases = 0;
  for (const way of ways) {
    const command = osCfgCommand(["os-cfg", ...way, ...(way.join(" ") === "rpc call" ? ["A.b"] : [])]);
    assert.ok(command && !command.help, way.join(" "));
    const path = command.path.slice(0, command.path[0] === "rpc" && command.path[1] === "call" ? 2 : undefined).join(" ");
    const spec = COMMANDS.find((c) => c.path === path);
    assert.equal(await really([...way, ...spec.positional, ...spec.options]), path, way.join(" "));
    if (path !== way.join(" ")) aliases += 1;
    else if (path !== "rpc call") assert.equal(command.risk, spec.risk);
  }
  assert.ok(aliases > 10);
});

test("a flag before or inside the name: never covered by a rule, never remembered, always asked", async () => {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, log);
  let runs = 0;
  const wrong = [];
  for (const { path, positional, options } of COMMANDS) {
    const name = path.split(" ");
    for (let at = 0; at < name.length; at += 1) {
      for (const flag of ["--", "--json", "-x"]) {
        const words = [...name.slice(0, at), flag, ...name.slice(at), ...positional, ...options];
        const line = ["os-cfg", ...words];
        const ranPath = await really(words);
        if (ranPath) { runs += 1; assert.equal(ranPath, path); }
        const profiles = ["*", "os-cfg *", `os-cfg ${name[0]} *`, `os-cfg ${path} *`, line.join(" ")].map((p) => allow(p)).concat(allow(line.join(" "), { exact: true }));
        const decisions = [["run_shell_command", { command: line.join(" ") }], ["run_shell_command", { command: line.join(" "), unsandboxed: true }], ["run_privileged", { argv: line }]]
          .flatMap(([tool, args]) => ["assisted", "auto"].map((mode) => { loop.policyByThread.set("t", { mode, shell: "auto", profile: profiles[1] }); return [tool, args, loop._decide(tool, args, { threadId: "t", homeDir: "/h" }, null)]; }));
        if (osCfgCommand(line) || profiles.some((profile) => covered(profile, line))
          || decisions.some(([tool, args, d]) => d.decision !== "ask" || d.source !== "gate" || !d.everyTime || rememberRuleFor(tool, args) || timedRuleFor(tool, args))) wrong.push(line.join(" "));
      }
    }
  }
  assert.ok(runs >= 45, `os-cfg really runs these forms (${runs})`);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} forms`);
});

test("removing an account is recognised in every form", () => {
  const forms = [["user", "delete", "bob"], ["--", "user", "delete", "bob"], ["user", "--", "delete", "bob"], ["user", "delete", "--", "bob"], ["user", "--json", "--", "delete", "bob"]];
  for (const words of forms) {
    assert.equal(removesAccount("run_privileged", { argv: ["/usr/bin/os-cfg", ...words] }), true, words.join(" "));
    const line = `os-cfg ${words.join(" ")}`;
    for (const command of [line, `env ${line}`, `bash -c '${line}'`, line.replace("delete", "de\"le\"te"), line.replace("delete", "\\\n delete")]) assert.equal(removesAccount("run_shell_command", { command }), true, command);
    assert.equal(removesAccount("run_privileged", { script: `set -e\n${line}\n` }), true);
  }
  for (const command of ["os-cfg user list", "os-cfg chat send bob 'the user may delete it'", "os-cfg app remove flatpak x"]) assert.equal(removesAccount("run_shell_command", { command }), false, command);
});

test("what only prints help is not asked about, and an unknown command is", () => {
  for (const line of ["os-cfg", "os-cfg -h", "os-cfg --help", "os-cfg help", "os-cfg user -h", "os-cfg machines box --help"]) assert.equal(osCfgCommand(line.split(" "))?.help, true, line);
  for (const line of ["os-cfg nonsense", "os-cfg user nonsense", "os-cfg user -h delete bob", "os-cfg rpc call", "os-cfg rpc call --uid 1 A.b", "os-cfg files move a b"]) assert.equal(osCfgCommand(line.split(" ")), null, line);
  assert.deepEqual(osCfgCommand(["os-cfg", "rpc", "call", "A.b", "{}"]), { path: ["rpc", "call", "A.b"], risk: null });
  const decide = (command) => decidePermission({ toolName: "run_shell_command", args: { command }, policy: { mode: "assisted", shell: "auto", profile: allow("os-*") }, categoryOf: { run_shell_command: "shell" } });
  assert.equal(decide("os-cfg user list").decision, "allow");
  assert.notEqual(decide("os-cfg disk erase x").source, "rule", "a wildcard program name names no command");
});
