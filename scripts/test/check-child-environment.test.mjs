// The gate behind "What a started program gets": each way a program could get the server's environment is
// found, and the right ways are not.
import assert from "node:assert/strict";
import test from "node:test";
import { check, HELPERS, INHERITS, PERSON_SHELLS } from "../check-child-environment.mjs";

const spawner = 'import { spawn } from "node:child_process";\n';
const kinds = (code, options) => check(spawner + code, options).map((f) => f.kind);

test("the server's environment handed over is found, whichever way it is written", () => {
  for (const code of [
    'spawn("a", [], { env: process.env });',
    'spawn("a", [], { env: { ...process.env, A: "1" } });',
    'spawn("a", [], { env: {\n  ...process.env,\n  A: "1" } });',
    'let env = process.env;\nspawn("a", [], { env });',
    'const e = Object.assign({}, process.env);',
    'const env = user ? { HOME: user } : process.env;\n',
    'function run({ env = process.env }) { spawn("a", [], { env }); }',
  ]) assert.deepEqual([...new Set(kinds(code))], ["copy"], code);
});

test("a value in a command, and a command without its environment, are found", () => {
  assert.deepEqual(kinds("const a = `--setenv=${name}=${value}`;"), ["setenv"]);
  assert.deepEqual(kinds("const a = `--setenv=TOKEN=${value}`;"), ["setenv"]);
  assert.deepEqual(kinds("const a = this.processService.buildUserCommand(list(raw)).file;"), ["command"]);
});

test("Bun.spawn without env and a secret read from the environment are found", () => {
  assert.deepEqual(kinds('Bun.spawn(["a"], { stdout: "pipe" });'), ["bun"]);
  assert.deepEqual(kinds("const s = process.env.APPMAGE_GOOGLE_CLIENT_SECRET;"), ["secret"]);
  assert.deepEqual(kinds("const s = process.env[`APPMAGE_${id}_CLIENT_SECRET`];"), ["secret"]);
});

test("the shared helper, single values and paths are fine", () => {
  for (const code of [
    'spawn("a", [], { env: childEnvironment({ A: process.env.A }) });',
    'Bun.spawn({ cmd: ["a"], env: childEnvironment() });',
    "const a = `--setenv=${name}`;",
    "export function cacheRoot(env = process.env) { return env.XDG_CACHE_HOME; }",
    "const home = process.env.HOME || process.env[\"XDG_DATA_HOME\"];",
    "const file = process.env.APPMAGE_GREETER_TOKEN_SECRET_FILE;",
    "// a comment about ...process.env",
    "const key = process.env.APPMAGE_SESSION_KEY; // env-ok: a path",
  ]) assert.deepEqual(kinds(code), [], code);
  assert.deepEqual(kinds("const env = { ...process.env };", { file: HELPERS[0] }), []);
});

test("a shell for a person gets a person's environment, not the one of our helpers", () => {
  for (const file of PERSON_SHELLS) {
    assert.deepEqual(kinds('spawn("a", [], { env: childEnvironment(env) });', { file }), ["person"]);
    assert.deepEqual(kinds('spawn("a", [], { env: personEnvironment(env) });', { file }), []);
  }
});

test("a program started without env is found under every name the starter has", () => {
  for (const code of [
    'spawn("ffmpeg", ["-i", file]);',
    'spawn("sh", ["-c", "echo )"], { stdio: "ignore" });',
    'const { execFile } = await import("node:child_process");\nexecFile(program, args, (error) => done(error));',
    'import { execFile as start } from "child_process";\nstart("lp", [file]);',
    'import { exec } from "node:child_process";\nconst execAsync = promisify(exec);\nawait execAsync(`xdg-mime query ${type}`);',
    'import { execFile } from "node:child_process";\nawait promisify(execFile)("rg", args);',
    'class A { constructor(options) { this.spawn = options.spawn || spawn; }\n run() { this.spawn("pw-cat", []); } }',
    'import { exec } from "node:child_process";\nexec("systemctl --user start x; other");',
  ]) assert.deepEqual(kinds(code), ["inherit"], code);
});

test("a listed helper, a system question and a method of the same name need no env", () => {
  for (const { why } of INHERITS) assert.ok(why);
  for (const code of [
    'spawn("/usr/lib/appmage/appmage-rootctl", ["job-watch"]);',
    'const ROOTCTL = "/usr/lib/appmage/appmage-rootctl";\nspawn(ROOTCTL, []);',
    'spawn("getent", ["passwd"]);',
    'import { exec } from "node:child_process";\nexec(`systemctl --user stop ${unit}`);',
    'spawn(file, args, { env: childEnvironment() });',
    "const found = /x/u.exec(text); terminal.spawn(command);",
  ]) assert.deepEqual(kinds(code), [], code);
});

test("a path through the server's own /proc/<pid> is found: a release image closes it to the programs it starts", () => {
  for (const code of ["spawn('ls', [], { env: childEnvironment(), cwd: `/proc/${process.pid}/fd/3` });", "const cwd = '/proc/' + process.pid + '/fd/3';", "const at = path.join('/proc', String(process.pid), 'fd');"])
    assert.deepEqual(kinds(code), ["proc"], code);
  for (const code of ["const at = `/proc/self/fd/${handle.fd}`;", "const stat = `/proc/${pid}/stat`;", "const own = `/proc/${child.pid}/stat`;", "const part = `${file}.${process.pid}.part`;"]) assert.deepEqual(kinds(code), [], code);
});
