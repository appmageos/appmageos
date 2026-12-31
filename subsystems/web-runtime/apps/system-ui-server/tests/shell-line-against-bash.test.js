// The permission check reads a command line; bash runs it. This compares the two (security review
// 2026-12-17: a word joined to ">", an escaped ">" before "&", $'…' and a "#" inside ${…} each hid a second
// command from the check while an allowance or a saved rule covered the line). Bash gets an empty PATH and
// functions that only write down the words they were called with; nothing else runs.
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUILT_IN_PROFILES, matchRules, parseCommandLine, patternCovers, timedGroupCovers, timedRuleFor, unsandboxedRulesFor } from "../src/server/ai/permissions/PermissionProfiles.js";
import { isPlainLine } from "../src/server/ai/permissions/ShellLine.js";

const GRANT = timedRuleFor("run_shell_command", { command: "os-cfg studio undo x", unsandboxed: true }, "local-write");
const PROFILE = { ...BUILT_IN_PROFILES[0], rules: [...BUILT_IN_PROFILES[0].rules, { kind: "command", pattern: "git log *", action: "allow" }, { kind: "command", pattern: "git log *", action: "allow", scope: "unsandboxed" }] };
const covered = (command) => timedGroupCovers(GRANT, "run_shell_command", { command, unsandboxed: true }, { homeDir: "/home/u", files: { open: () => true, at: () => [], home: "/home/u" } })
  || matchRules(PROFILE, "run_shell_command", { command }, { homeDir: "/home/u" })?.action === "allow"
  || Boolean(unsandboxedRulesFor(PROFILE, command)) || patternCovers("git log *", command);

/** (HOME is "~", so a home folder the shell fills in reads as it was written.) What bash calls for each line: [[name, ...words], ...] per line. Other names land in command_not_found_handle. */
function bashRuns(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shell-line-"));
  try {
    const script = path.join(dir, "lines.sh");
    const functions = ["os-cfg", "git", "evil", "echo", "cd", "env", "printf", "eval", "exec", "source", "command"].map((name) => `${name}(){ logit ${name} "$@"; }`).join("\n");
    fs.writeFileSync(script, `shopt -s expand_aliases\nexec 9>&1\nPATH=/nonexistent\nlogit(){ local all; builtin printf -v all '%s\\x1f' "$LOGN" "$@"; builtin printf '%s\\x1e' "$all" >&9; }\ncommand_not_found_handle(){ logit "$@"; }\n${functions}\n`
      + lines.map((line, i) => `LOGN=${i}; ( builtin eval '${line.replace(/'/gu, "'\\''")}'; wait ) </dev/null >/dev/null 2>&1`).join("\n"));
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", script], { cwd: dir, env: { HOME: "~", LANG: "C.UTF-8" }, maxBuffer: 1 << 28, timeout: 60000 });
    assert.equal(result.error, undefined);
    const out = lines.map(() => []);
    for (const record of String(result.stdout).split("\x1e")) { const words = record.split("\x1f"); if (words.length > 1) out[Number(words[0])].push(words.slice(1, -1)); }
    return out;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const HIDDEN_COMMANDS = [
  "os-cfg studio list; ./evil>/dev/null", "os-cfg studio list; evil>/dev/null", "os-cfg studio list; bash<./evil", "os-cfg studio list \\>& evil", "git log -1; evil>/dev/null", "git log \\>& evil",
  "git log $'\\'' ; evil #'", "os-cfg studio list $'\\'' ; evil #'", "git log ${x:- # }; evil", "git log \"${x:-\"a # b\"}\"; evil", "os-cfg studio list \\\n; evil", "os-cfg studio list a\\\nb",
  "git log # it's fine\nevil", "git log & evil", "git log &>/dev/null evil", "git log &&& evil", "git log `evil`", "git log $(evil)", "git log <(evil)", "git () { evil; }; git log", "git log | evil", "git log || evil", "git log\nevil",
  "git log \"$(evil)\"", "git log {a,b}", "git log $HOME", "git log *", "git log ~root/x", "git log\tx", "git log !!", "GIT_PAGER=evil git log -1", "git log -1 > out", "git log -1 2> out", "git log -1 >/dev/nullx", "git log -1 2>&1x", "git log -1 >/dev/null>out",
  "git log a\\ b", "git log a#b", "git log a & git log b", "git log a &", "'git log' x", "'git log/../evil' x", "git log x;; evil", "git log x | | evil", "git log x; ; evil", "git log x &&", "time git log x", "! git log x", "coproc git log x", "git log x; function git { evil; }; git log x",
];

test("no line with a second way to read it is covered, and bash confirms what each one runs", () => {
  for (const line of HIDDEN_COMMANDS) assert.equal(covered(line), false, JSON.stringify(line));
  const runs = bashRuns(HIDDEN_COMMANDS);
  assert.ok(runs.filter((calls) => calls.some(([name]) => /evil$/u.test(name))).length >= 12, "the harness sees hidden commands run");
});

test("ordinary lines stay covered, and bash runs exactly the commands that were listed", () => {
  const lines = ["os-cfg studio list", "os-cfg studio list --json 2>&1", "os-cfg studio list >/dev/null 2>&1; os-cfg studio undo p", "os-cfg studio import p '/home/u/My films/a b.mp4' --license own",
    "os-cfg studio import p \"/tmp/it's #1; really\" --license own", "git log -3 --format='%h %s' | git log HEAD~2 HEAD^ && git log a || git log b", "\n git log --since=2026-12-01 \n\ngit log தமிழ் Grüße ;\n", "git log --author=\"A B\"x'c d'"];
  const runs = bashRuns(lines);
  lines.forEach((line, i) => {
    assert.equal(covered(line), true, JSON.stringify(line));
    // The sides of a pipe start together, so the order is not compared; every command bash ran is one the check listed.
    const listed = parseCommandLine(line).commands.map(({ argv }) => argv), said = `${line}\nran: ${JSON.stringify(runs[i])}`;
    assert.ok(runs[i].some((ran) => isDeepStrictEqual(ran, listed[0])), said);
    for (const ran of runs[i]) assert.ok(listed.some((argv) => isDeepStrictEqual(ran, argv)), said);
  });
});

// Small pieces, put together at random but the same way in every run.
const PIECES = [" ", " ", " ", "a", "x", "'", "'", "\"", "\"", "\\", "\n", ";", "&", "|", "&&", "||", "evil", " evil ", "; evil", "$", "${x:-", "}", "{", "#", " #", ">", "<", " 2>&1", " >/dev/null", "&>", "=", "~", "*", "[", "]", "`", "(", ")", "$'", "$\"", "-", "^", "!", "\t", "é", "\u00a0", "git log ", "os-cfg studio list "];
function random(seed) { let s = seed; return (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor((s / 2 ** 32) * n); }; }

test("generated lines: whatever is covered runs only what the check listed, word for word", { timeout: 60_000 }, () => {
  let checked = 0;
  for (const seed of process.env.SHELL_LINE_SEEDS?.split(",").map(Number) || [1, 20261217, 777]) { // other seeds: a longer run by hand
    const pick = random(seed);
    const lines = new Set();
    for (let n = 0; n < 20_000 && lines.size < 1000; n += 1) {
      let line = pick(2) ? "os-cfg studio list " : "git log ";
      for (let k = 1 + pick(8); k > 0; k -= 1) line += PIECES[pick(PIECES.length)];
      if (covered(line)) lines.add(line);
    }
    const list = [...lines];
    const runs = bashRuns(list);
    list.forEach((line, i) => {
      assert.ok(isPlainLine(line), JSON.stringify(line));
      const listed = parseCommandLine(line).commands.map((part) => JSON.stringify(part.argv));
      for (const call of runs[i]) assert.ok(listed.includes(JSON.stringify(call)), `${JSON.stringify(line)} (seed ${seed}) ran ${JSON.stringify(call)}; listed ${listed}`);
      checked += runs[i].length;
    });
  }
  assert.ok(checked > 1000, `bash ran ${checked} commands`);
});

test("a deny or ask rule sees the command however the line hides it", () => {
  const rules = { id: "p", name: "P", rules: [{ kind: "command", pattern: "evil*", action: "deny" }] };
  for (const line of ["x; evil>/dev/null", "x \\>& evil", "x $'\\'' ; evil #'", "x ${x:- # }; evil", "x `evil`", "x \"$(evil)\"", "x <(evil)", "(evil)", "e\\\nvil", "$'\\x65vil'", "x &>/dev/null; evil", "${x:-$(evil)}", "x & evil", "e'v'il"]) {
    assert.equal(matchRules(rules, "run_shell_command", { command: line })?.action, "deny", JSON.stringify(line));
  }
});

test("long lines are read in reasonable time", { timeout: 60_000 }, () => {
  const before = process.cpuUsage().user;
  for (const line of [`os-cfg studio list ${"a ".repeat(40_000)}`, `git log ${"a ".repeat(40_000)}&`, `git log ${"'a' ".repeat(20_000)}$`, `${"git log; ".repeat(9_000)}(`, `git log ${"(".repeat(60_000)}`, `git log ${"a".repeat(80_000)}&`, `git log ${" ".repeat(80_000)}&`, "${".repeat(30_000), "\"$(".repeat(20_000)]) { parseCommandLine(line); covered(line); }
  assert.ok(process.cpuUsage().user - before < 15_000_000, "under 15 s of processor time, also on a slow machine; reading them word by word again took minutes");
});

test("a shell keyword does not hide the command after it from a rule", () => {
  for (const line of ["if true; then git push; fi", "for i in a; do git push; done", "while git push; do :; done", "if git push; then :; fi", "if a; then b; elif c; then d; else git push; fi", "! git push", "{ git push; }", "if ! git push; then :; fi"]) {
    assert.ok(parseCommandLine(line).commands.some((command) => command.text === "git push"), line);
  }
  assert.equal(parseCommandLine("then X=1 git push").commands[0].setsVariables, true);
  assert.equal(parseCommandLine("if").commands[0].text, "if");
});
