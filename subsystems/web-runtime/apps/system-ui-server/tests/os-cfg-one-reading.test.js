// An os-cfg line is read once: os-cfg runs its command by the reading that the permission checks judge (osCfgLine), and a flag
// that takes one value and is given twice is refused by name, by os-cfg and by the os tool. Two readings could differ: the check
// took the first `--scope` of a line and the command used the last. The commands and their flags come from the definitions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import { cliInputsOf, commandPath, onAssistant, onCli, optionName, registerCliGroups, withAbsolutePaths } from "../src/server/ai/commands/cli/CliGroup.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/index.js";
import { osCfgCalls, osCfgCommand, osCfgFiles, osCfgLine, rpcCallOf } from "../src/server/ai/commands/cli/osCfgCommand.js";
import { otherConversation } from "../src/server/ai/permissions/OtherConversation.js";
import { eventChangeOf } from "../src/server/ai/permissions/Sends.js";
import { parseCommandLine } from "../src/server/ai/permissions/ShellLine.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";

const COMMANDS = CLI_GROUPS.flatMap((group) => Object.entries(group.commands).filter(([, spec]) => onCli(spec)).map(([name, spec]) => ({ path: commandPath(group, name), spec, inputs: cliInputsOf(spec) })));

// os-cfg's own commander tree; every action only notes what it was given.
let ran = null;
const program = new Command();
registerCliGroups(program, CLI_GROUPS.map((group) => ({ ...group, commands: Object.fromEntries(Object.entries(group.commands)
  .map(([name, spec]) => [name, typeof spec.params === "function" ? { ...spec, params: () => ({}) } : spec])) })), {
  run() {}, resolve() {}, cwd: () => "/", actions: Object.fromEntries(COMMANDS.map(({ path }) => [path, ({ input }) => { ran = { path, input: Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) }; }])),
});
(function quiet(command) { command.exitOverride().configureOutput({ writeErr() {}, writeOut() {} }); command.commands.forEach(quiet); }(program));

/** What os-cfg does with a line: { input } or { refused }. */
async function run(words) {
  ran = null;
  // commander keeps the options of the line before.
  (function fresh(command) { for (const o of command.options) { const value = o.defaultValue ?? (o.negate && !command.options.some((x) => x.long === o.long.replace("--no-", "--")) ? true : undefined); command.setOptionValueWithSource(o.attributeName(), value, "default"); } command.commands.forEach(fresh); }(program));
  try { await program.parseAsync(["node", "os-cfg", ...words]); } catch (error) { return { refused: error.message }; }
  return ran ? { input: ran.input } : { refused: "nothing ran" };
}

const takes = (input) => /[<[]/u.test(input.flag);
const long = (input) => `--${optionName(input.flag).long}`;
const spellings = (input) => input.flag.replace(/[<[].*$/u, "").match(/--?[A-Za-z][\w-]*/gu);
/** The shortest line of a command that os-cfg accepts, without one of its flags. */
const lineOf = ({ path, inputs }, without = null) => [...path.split(" "), ...inputs.filter((i) => i.positional && (i.required || path === "thread send")).map(() => "/1"),
  ...inputs.filter((i) => !i.positional && i.required && i !== without).flatMap((i) => [long(i), ...(takes(i) ? ["/1"] : [])])];

test("a check reads every line as os-cfg runs it, for every flag of every command", async () => {
  const wrong = [];
  let lines = 0;
  const compare = async (words) => {
    lines += 1;
    const does = await run(words), read = osCfgLine(["os-cfg", ...words]);
    const { json, ...input } = does.input || {};
    try {
      assert.equal(read.refused, Boolean(does.refused), does.refused || "os-cfg runs it");
      if (does.input) assert.deepEqual(withAbsolutePaths(cliInputsOf(read.spec), read.input, "/"), withAbsolutePaths(cliInputsOf(read.spec), read.spec.noJson ? does.input : input, "/"));
    } catch (error) { wrong.push(`${words.join(" ")}: ${error.message.slice(0, 300)}`); }
  };
  for (const command of COMMANDS) {
    await compare(lineOf(command));
    await compare([...lineOf(command), "/2", "/3", "/4", "/5"]);
    await compare([...lineOf(command), "--not-a-flag", "/2"]);
    for (const input of command.inputs.filter((i) => i.flag)) for (const flag of spellings(input)) {
      const base = lineOf(command, input);
      if (!takes(input)) { await compare([...base, flag]); await compare([...base, flag, flag]); await compare([...base, `${flag}=1`]); continue; }
      for (const words of [[flag, "/2"], [flag, "--json"], [flag, "-3"], [flag], [flag.startsWith("--") ? `${flag}=/2` : `${flag}/2`], [flag, "/2", flag, "/3"], [flag, "/2", "--", "/3"]]) await compare([...base, ...words]);
    }
  }
  assert.deepEqual(wrong, []);
  assert.ok(COMMANDS.length > 400 && lines > 4000, `${COMMANDS.length} commands, ${lines} lines`);
});

test("a flag that takes one value and is given twice is refused by name on both sides, for every command", async () => {
  const registry = createCommandRegistry();
  const wrong = [];
  let tried = 0;
  for (const command of COMMANDS) for (const input of command.inputs.filter((i) => i.flag && takes(i) && !/\.\.\./u.test(i.flag))) {
    const own = (command.spec.cliOptions || []).some((o) => o.flag === input.flag) || (command.spec.options || []).some((o) => o.flag === input.flag && o.assistant === false) || input.name === "actor";
    for (const [first, second] of [[spellings(input)[0], long(input)], [long(input), long(input)]]) for (const joined of [false, true]) {
      const words = [...lineOf(command, input), first, "/2", ...(joined ? [`${second}=/3`] : [second, "/3"])];
      tried += 1;
      const does = await run(words);
      if (!does.refused?.includes(long(input)) || !does.refused.includes("twice")) wrong.push(`os-cfg ${words.join(" ")}: ${JSON.stringify(does)}`);
      if (own || !onAssistant(command.spec)) continue;
      const { result } = await registry.resolve({ cmd: words.join(" ") }, {});
      if (!result?.problems?.includes(`${input.name}: given twice; give it once`)) wrong.push(`os ${words.join(" ")}: ${JSON.stringify(result?.problems ?? result ?? "ran")}`);
    }
  }
  assert.deepEqual(wrong, []);
  assert.ok(tried > 2000, `only ${tried} lines were tried`);
  // The input's own name counts as its flag, and a word before it as well.
  for (const cmd of ["calendar update e42 --notify none --notify-attendees all", "calendar update e42 --notify-attendees none --notify-attendees all", "calendar update e42 --title x --event-id e43"]) assert.match(String((await registry.resolve({ cmd }, {})).result?.problems), /given twice/u, cmd);
  // The same yes/no said twice is still one answer, and a flag for several values takes them.
  assert.ok((await registry.resolve({ cmd: "machines workload stop w1 --force --force" }, {})).ops);
  assert.deepEqual(osCfgLine(["os-cfg", "studio", "capture", "start", "p", "--audio", "mic", "--audio", "desktop"]).input.audio, ["mic", "desktop"]);
});

test("a flag between a command and one below it: the check names the command that runs, or none", async () => {
  let tried = 0;
  for (const upper of COMMANDS) {
    const below = new Set(COMMANDS.filter(({ path }) => path.startsWith(`${upper.path} `)).map(({ path }) => path.slice(upper.path.length + 1).split(" ")[0]));
    for (const word of below) for (const input of upper.inputs.filter((i) => i.flag)) for (const flag of spellings(input)) for (const first of upper.spec.noJson ? [[]] : [[], ["--json"]]) for (const rest of [[], ["/1"], ["/1", "/2"]]) {
      const words = [...upper.path.split(" "), ...first, flag, ...(takes(input) ? ["/2"] : []), word, ...rest];
      const does = await run(words), named = osCfgCommand(["os-cfg", ...words]);
      tried += 1;
      if (named && does.input) assert.equal(named.path.join(" "), ran.path, words.join(" "));
      if (does.input && ran.path !== upper.path) assert.equal(named, null, words.join(" "));
    }
  }
  assert.ok(tried > 0);
});

test("what a check takes from a line it can't be sure of is never the smaller reading", async () => {
  const of = (line) => ["os-cfg", ...line.split(" ")]; // finished words
  const typed = (line) => parseCommandLine(`os-cfg ${line}`).commands[0];
  assert.deepEqual(osCfgCalls(of("machines blueprint apply b1 e1 --scope device"), (id) => id === "MachinesBlueprintRpc.apply").map(({ params }) => params.scope), ["device"]);
  for (const line of ["machines blueprint apply b1 e1 --scope user --scope device", "machines blueprint apply b1 e1 $X", "machines blueprint apply b1 e1 --scope {user,--scope=device}", "machines blueprint apply b1 e1 --scope [du]*"]) assert.deepEqual(osCfgCalls(typed(line), (id) => id === "MachinesBlueprintRpc.apply").map(({ params }) => params), [{}], line);
  assert.equal(eventChangeOf(of("calendar update e42 --notify none --notify all")).params.patch.calendarId, "unknown");
  assert.equal(rpcCallOf(of("rpc call A.b {} --timeout 1 --timeout 2")).unreadable, true);
  for (const line of ["rpc call A.b --timeout $X", "rpc call A.b {} --timeout {1,2}", "ui act {} command x --timeout `x`"]) assert.equal(rpcCallOf(typed(line)).unreadable, true, line);
  for (const line of ['rpc call A.b {"a":"$5?"} --timeout 5', 'ui act {"app":"x"} command x --value "why?"']) assert.equal(rpcCallOf(of(line)).unreadable, undefined, line);
  assert.equal(rpcCallOf(of("ui act {} command x --value 1 --value 2")).unreadable, true);
  // Every file of the line is judged, also of one that os-cfg refuses.
  const files = osCfgFiles(of("ui batch /a --surface s /b"), { home: "/h" });
  assert.deepEqual(files.read, ["/a", "/b"]);
  const named = (command) => otherConversation("run_shell_command", { command }, { threadId: "mine", titleOf: async (id) => `title of ${id}` });
  assert.deepEqual(await named("os-cfg thread send t1 hello"), { name: "title of t1" });
  assert.deepEqual(await named("os-cfg thread send t1 hello --title a --title b"), { name: null });
});
