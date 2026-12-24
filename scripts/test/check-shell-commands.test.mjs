// The gate behind "no shell command is built from a value": it follows the value, not the name of a function.
import assert from "node:assert/strict";
import test from "node:test";
import { ALLOWED, check, checkOther, run } from "../check-shell-commands.mjs";

const spawner = 'import { execFile, spawn } from "node:child_process";\n';
const kinds = async (code, options) => [...new Set((await check(code, options)).map((f) => f.kind))];

test("a line of text for a shell is found under every name", async () => {
  for (const code of [
    'import { exec } from "child_process";', 'import { execFile, execSync as run } from "node:child_process";', 'import { spawn, exec } from "node:child_process";\nconst execAsync = promisify(exec);',
    'import cp from "node:child_process";\ncp.exec(line);', 'import * as cp from "node:child_process";\nconst { execSync } = cp;', 'import * as cp from "node:child_process";\ncp["exec"](line);',
    'const { exec } = await import("node:child_process");', 'const { exec: run } = require("child_process");', '(await import("node:child_process")).exec(line);', 'const cp = await import("node:child_process");\ncp.execSync(line);',
    'export { exec } from "node:child_process";', 'await Bun.$`ls ${name}`;', 'import { $ } from "bun";',
  ]) assert.deepEqual(await kinds(code), ["exec"], code);
});

test("the shell option is found", async () => {
  for (const code of ['spawn(line, { shell: true });', 'spawn(a, [], { env, shell: "/bin/bash" });', 'const shell = true;\nspawn(a, [], { env, shell });']) assert.deepEqual(await kinds(spawner + code), ["option"], code);
  assert.deepEqual(await kinds(`${spawner}spawn(a, [], { env, shell: false });`), []);
});

test("a script with a value in it is found, however the value gets there", async () => {
  for (const code of [
    'spawn("sh", ["-c", `ls ${name}`]);', 'spawn("bash", ["-lc", "ls " + name]);', 'execFile("/bin/sh", ["-c", line]);', 'const line = `ls ${name}`;\nspawn("sh", ["-c", line]);',
    'let line = "ls";\nline += name;\nspawn("sh", ["-c", line]);', 'function go(script) { spawn("sh", ["-c", script]); }', 'const go = (script) => spawn("sh", ["-c", script]);', 'spawn("sh", ["-c", ok ? "ls" : line]);',
    'spawn("sh", ["-c", ["ls", name].join(" ")]);', 'run(["bwrap", "--", "bash", "-c", line]);', 'args.push("sh", "-c", line);', 'args.push("-c", line);', 'spawn(program, ["-c", line]);', 'spawn("runuser", ["-u", user, "--", "sh", "-c", line]);',
    'spawn("su", ["-c", line, user]);', 'spawn("python3", ["-c", line]);', 'spawn("node", ["-e", line]);', 'spawn("sh", ["-c", SCRIPTS[name]]);', 'const SHELL = "bash";\nspawn(SHELL, ["-c", line]);', 'spawn("sh", ["-c", String(line)]);',
  ]) assert.deepEqual(await kinds(spawner + code), ["script"], code);
});

test("a fixed script with its values as arguments passes", async () => {
  for (const code of [
    'spawn("sh", ["-c", "ls \\"$1\\"", "sh", name]);', 'const LIST = "ls " + "\\"$1\\"";\nspawn("sh", ["-c", LIST, "sh", name]);', 'spawn("sh", ["-c", on ? "start" : "stop"]);', 'const DIR = "/x";\nspawn("sh", ["-c", `ls ${DIR}`]);',
    'const SCRIPTS = { a: "ls", b: `df` };\nspawn("sh", ["-c", SCRIPTS[name]]);', 'const NAMES = Object.freeze(["a", "b"]);\nconst S = `for n in ${NAMES.join(" ")}; do :; done`;\nspawn("sh", ["-c", S]);',
    'execFile("ls", ["-c", name]);', 'execFile("ffmpeg", ["-e", name]);', 'execFile("stat", ["-c", "%U", name]);', '// spawn("sh", ["-c", line]);', 'const text = "exec(line)"; pattern.exec(text);',
  ]) assert.deepEqual(await kinds(spawner + code), [], code);
});

test("a script from another file is followed there", async () => {
  const code = `${spawner}import { LIST } from "./scripts.js";\nspawn("sh", ["-c", LIST, "sh", name]);`;
  const load = (source) => async () => { const { readFacts } = await import("../check-shell-commands.mjs"); return Object.assign(readFacts(source), { load: async () => null }); };
  assert.deepEqual(await kinds(code, { load: load('export const LIST = "ls \\"$1\\"";') }), []);
  assert.deepEqual(await kinds(code, { load: load("export const LIST = `ls ${process.argv[2]}`;") }), ["script"]);
  assert.deepEqual(await kinds(code), ["script"], "a file that can't be read");
});

test("quoting a value for a shell is found, under any name and when it comes from another file", async () => {
  assert.deepEqual(await kinds("const q = (v) => `'${v.replace(/'/g, \"'\\\\''\")}'`;"), ["quote"]);
  assert.deepEqual(await kinds("const line = raw.replace(/%f/g, `'${v.split(\"'\").join(\"'\\\\''\")}'`);"), ["quote"]);
  const { readFacts } = await import("../check-shell-commands.mjs");
  const load = async () => readFacts("export function wrap(v) { return `'${v.replace(/'/g, \"'\\\\''\")}'`; }");
  assert.deepEqual(await kinds('import { wrap as tidy } from "./x.js";\nrun(`ls ${tidy(name)}`);', { load }), ["quote"]);
});

test("Python and Rust programs", () => {
  const python = (line) => checkOther(line, "python").length, rust = (line) => checkOther(line, "rust").length;
  for (const line of ["subprocess.run(line, shell=True)", "    shell=True,", "os.system(line)", "os.popen(line)", 'run(["sh", "-c", f"ls {name}"])', 'run(["bash", "-c", line])', 'run(["sh", "-c", "ls " + name])', 'run(["sh", "-c", "ls %s" % name])']) assert.equal(python(line), 1, line);
  for (const line of ['shell = str(payload["shell"])', 'run(["sh", "-c", "ls \\"$1\\"", "sh", name])', 'run(["sh", "-c", SCRIPT, "sh", name])', "subprocess.run(argv, shell=False)", "# os.system(line)"]) assert.equal(python(line), 0, line);
  assert.equal(rust('Command::new("sh").arg("-c").arg(format!("ls {name}"))'), 1);
  assert.equal(rust('Command::new("sh").args(["-c", &line])'), 1);
  assert.equal(rust('Command::new("sh").args(["-c", "ls \\"$1\\"", "sh", name])'), 0);
});

test("every exception says why, is needed, and the tree is clean", async () => {
  for (const { why } of ALLOWED) assert.ok(why.length > 30, why);
  assert.deepEqual((await run()).problems, []);
  const without = await run([]);
  assert.equal(new Set(without.problems.map((line) => line.split(":")[0])).size, new Set(ALLOWED.map(({ file }) => file)).size);
  assert.match((await run([...ALLOWED, { file: "x.js", kind: "exec", why: "" }])).problems.join(), /x\.js: the exception "exec" is not needed/u);
});
