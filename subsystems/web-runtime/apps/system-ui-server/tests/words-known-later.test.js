// Which words of a shell line are only known when it runs is decided in one place, the parser (ShellLine.js, `later`), and
// every check that reads an os-cfg line goes by it: such a word is not known yet, so the person is asked. The parser is
// compared with bash; the readers are gone through for every command that they judge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { isPlainLine, parseCommandLine } from "../src/server/ai/permissions/ShellLine.js";
import { checkCallPaths } from "../src/server/ai/permissions/PathGate.js";
import { addressesOfCall } from "../src/server/ai/permissions/Destinations.js";
import { otherConversation } from "../src/server/ai/permissions/OtherConversation.js";
import { eventChangeOf } from "../src/server/ai/permissions/Sends.js";
import { storedCallsOf } from "../src/server/ai/permissions/StoredOperations.js";
import { cliInputsOf, commandPath, methodIdsOf, onCli } from "../src/server/ai/commands/cli/CliGroup.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/index.js";
import { osCfgCommand, rpcCallOf } from "../src/server/ai/commands/cli/osCfgCommand.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
const COMMANDS = CLI_GROUPS.flatMap((group) => Object.entries(group.commands).filter(([, spec]) => onCli(spec)).map(([name, spec]) => ({ path: commandPath(group, name), spec, inputs: cliInputsOf(spec) })));
const first = (line) => parseCommandLine(line).commands[0];
const newLoop = () => { const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, quiet); loop.toolRegistry.discovery.contractsRoot = contractsRoot; return loop; };
const decide = async (loop, command, mode = "assisted") => {
  const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set(), userText: "" };
  loop.policyByThread.set("t", { mode, profile: BUILT_IN_PROFILES[0] });
  return (await loop._decide("run_shell_command", { command }, scope, await loop._operationRisk("run_shell_command", { command }, scope))).decision;
};

/** The words bash hands to `take` for each line, or null when it doesn't run it. Files and variables are there to be filled in. */
function bashWords(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "later-"));
  try {
    for (const name of ["a", "b", "x", "ab", "ax", "xa"]) fs.writeFileSync(path.join(dir, name), "");
    const script = `exec 9>&1\nPATH=/nonexistent\na=filled; x="two words"; set -- one two\ntake(){ local all; builtin printf -v all '%s\\x1f' "$N" "$@"; builtin printf '%s\\x1e' "$all" >&9; }\n`
      + lines.map((line, i) => `N=${i}; ( builtin eval '${line.replace(/'/gu, "'\\''")}' ) </dev/null >/dev/null 2>&1`).join("\n");
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: dir, env: { HOME: "~", LANG: "C.UTF-8" }, maxBuffer: 1 << 28, timeout: 60_000 });
    assert.equal(result.error, undefined);
    const out = lines.map(() => null);
    for (const record of String(result.stdout).split("\x1e")) { const words = record.split("\x1f"); if (words.length > 1) out[Number(words[0])] ??= words.slice(1, -1); }
    return out;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("the parser marks the words that the shell changes, and no word that it leaves alone", () => {
  const changed = ['"$a"', "$a", '"{\\"p\\":\\"$a\\"}"', '"${a}"', "`echo b`", '"$(echo b)"', "$((1+1))", '"$1"', "$#", "*", "a?", "[ab]", "{a,b}", "x{1..3}", "~root/x", "n=~root", '$"a"', '"$[1+1]"', "a$a", "{a,\\{}"];
  const left = ["'$a'", '"\\$a"', "\\$a", "'*'", '"*"', '"a?"', "'{a,b}'", '\'{"a":"$5 *"}\'', '"5$"', "5$", "{}", "~/x", "a~b", "$'a\\n'", "'`a`'", "a[", "--a=b", "\\*", '"[ab]"', "\\{a,b}", '"~root"'];
  for (const word of changed) assert.deepEqual(first(`take one ${word} two`).later, [2], word);
  for (const word of left) assert.equal(first(`take one ${word} two`).later, undefined, word);
  const filled = bashWords(changed.map((word) => `take one ${word} two`));
  changed.forEach((word, i) => { assert.ok(filled[i], `bash runs ${word}`); assert.notDeepEqual(filled[i], first(`take one ${word} two`).argv.slice(1), word); });
  const runs = bashWords(left.map((word) => `take one ${word} two`));
  left.forEach((word, i) => assert.deepEqual(runs[i], first(`take one ${word} two`).argv.slice(1), word));
  assert.deepEqual(first("X=$a take b $a").later, [2], "counted in argv");
});

const PIECES = [" ", " ", " ", "a", "x", "b", "'", "'", "\"", "\"", "\\", "$", "$a", "$x", "${x:-", "}", "{", ",", "..", "=", ":", "~", "~root", "/", "*", "?", "[", "]", "`", "$(", "(", ")", "$'", "$\"", "-", "^", "!", "1", "#", "é", "\u00a0", "n=", "{a,b}", "[ab]"];
test("generated lines: a line without a marked word gives the command exactly the words that were read", { timeout: 60_000 }, () => {
  let compared = 0;
  for (const seed of process.env.SHELL_LINE_SEEDS?.split(",").map(Number) || [1, 20261225, 777]) { // other seeds: a longer run by hand
    let s = seed;
    const pick = (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor((s / 2 ** 32) * n); };
    const lines = new Set();
    for (let n = 0; n < 40_000 && lines.size < 1500; n += 1) {
      let line = "take ";
      for (let k = 1 + pick(8); k > 0; k -= 1) line += PIECES[pick(PIECES.length)];
      const { commands, parsed } = parseCommandLine(line);
      if (isPlainLine(line)) assert.ok(commands.every((part) => !part.later), line);
      if (parsed && commands.length === 1 && commands[0].argv[0] === "take" && !commands[0].later) lines.add(line);
    }
    const list = [...lines], runs = bashWords(list);
    list.forEach((line, i) => { if (runs[i]) { compared += 1; assert.deepEqual(runs[i], first(line).argv.slice(1), `${JSON.stringify(line)} (seed ${seed})`); } });
  }
  assert.ok(compared > 1000, `bash ran ${compared} lines`);
});

test("every command that takes a file or opens an address: a word known later makes the line one to ask about", async () => {
  const registry = newLoop().toolRegistry, declarationOf = (id) => registry.declarationOf(id);
  const wrong = [];
  const tried = { files: 0, addresses: 0, names: 0 };
  for (const { path: name, spec, inputs } of COMMANDS) {
    const command = `os-cfg ${name} "$X"`, call = ["run_shell_command", { command }];
    if (COMMANDS.some((other) => other.path.startsWith(`${name} `)) || name === "rpc call") { tried.names += 1; if (osCfgCommand(first(command))) wrong.push(`${name}: taken for one command`); continue; }
    if (inputs.some((input) => input.path && input.path !== "none")) { tried.files += 1; if (!(await checkCallPaths(...call, { homeDir: "/home/u", declarationOf }))?.unreadable) wrong.push(`${name}: its files count as known`); }
    const declared = await Promise.all(methodIdsOf(CLI_GROUPS.find((group) => name.startsWith(`${group.namespace} `) || name === group.namespace), spec).map((method) => declarationOf(`rpc:${method}`)));
    if (declared.some((one) => Object.values(one?.destinations || {}).some((mode) => mode !== "none"))) { tried.addresses += 1; if (!(await addressesOfCall(...call, { declarationOf })).includes("data:computed-by-the-shell")) wrong.push(`${name}: its address counts as known`); }
  }
  assert.deepEqual(wrong, []);
  assert.ok(tried.files > 20 && tried.addresses > 0 && tried.names > 0, JSON.stringify(tried));
});

test("rpc call and ui act: parameters in which the shell fills in something are not known, the same text left alone is", async () => {
  const loop = newLoop();
  const lines = {
    'os-cfg rpc call FileManagerRpc.readFile "{\\"filePath\\":\\"$F\\"}"': "os-cfg rpc call FileManagerRpc.readFile '{\"filePath\":\"$F\"}'",
    'os-cfg rpc call FileManagerRpc.readFile "{\\"filePath\\":\\"`f`\\"}"': "os-cfg rpc call FileManagerRpc.readFile '{\"filePath\":\"`f`\"}'",
    'os-cfg ui act "{\\"appId\\":\\"$F\\"}" command x': "os-cfg ui act '{\"appId\":\"$F\"}' command x",
    'os-cfg ui act "{}" command x --value "\\"$F\\""': "os-cfg ui act '{}' command x --value '\"$F\"'",
  };
  for (const [open, settled] of Object.entries(lines)) {
    assert.equal(rpcCallOf(first(open)).unreadable, true, open);
    assert.equal(rpcCallOf(first(settled)).unreadable, undefined, settled);
    assert.equal((await loop._operationRisk("run_shell_command", { command: open }, { homeDir: "/home/u", extraRoots: new Set() })).unreadable, true, open);
    for (const mode of ["assisted", "auto", "locked"]) assert.notEqual(await decide(loop, open, mode), "allow", `${mode} ${open}`);
  }
  // Text that only looks like something the shell fills in brings no question.
  assert.equal(await decide(loop, "os-cfg rpc call FileManagerRpc.readFile '{\"filePath\":\"/home/u/Costs $5?.md\"}'"), "allow");
});

test("conversations, events and stored records: a word known later is not taken for a name", async () => {
  const named = (command) => otherConversation("run_shell_command", { command }, { threadId: "mine", titleOf: async (id) => id });
  assert.deepEqual(await named("os-cfg thread send '$T' hello"), { name: "$T" });
  assert.deepEqual(await named('os-cfg thread send "$T" hello'), { name: null });
  assert.equal(eventChangeOf(first('os-cfg calendar update e42 "$N"')).params.patch.calendarId, "unknown");
  assert.deepEqual(storedCallsOf(first('os-cfg machines blueprint apply b1 "$N"')).map(({ params }) => params), [{}]);
});

test("the readers of an os-cfg line get the whole command, with the mark", () => {
  const readers = "osCfgCommand|osCfgMethods|osCfgLine|rpcCallOf|osCfgFiles|osCfgFilesLater|osCfgCalls|eventChangeOf|storedCallsOf|relativeOsCfgFile|ownServiceCall";
  const root = fileURLToPath(new URL("../src/server/", import.meta.url));
  const wrong = [];
  for (const file of fs.readdirSync(root, { recursive: true }).filter((name) => name.endsWith(".js"))) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    if (!text.includes("parseCommandLine(") && !text.includes("commandsOf(") && !text.includes("targetsOf(")) continue;
    for (const [call] of text.matchAll(new RegExp(`\\b(?:${readers})\\((?:[\\w.]+\\.)?argv\\b(?!\\s*=)[^\\n]{0,40}`, "gu"))) wrong.push(`${file}: ${call}`);
  }
  // Their argv comes from a rule's plain line, from the request itself (run_privileged) or from the sandbox, where the shell is done.
  const finished = [/^ai\/permissions\/PermissionProfiles\.js: osCfgCommand\(argv\);/u];
  assert.deepEqual(wrong.filter((line) => !finished.some((known) => known.test(line))), []);
});
