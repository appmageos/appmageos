// A command with a wrong definition costs only itself: os-cfg and the os tool load without it and name it, the build check fails.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "../../../../..");
const BROKEN = ["calendar json-flag", "calendar nothing", "calendar too-long"];
/** Runs a program of the repository, with the wrong definitions or without. */
const run = (args, broken = true) => new Promise((resolve) => {
  const env = { ...process.env, ...(broken ? { BUN_OPTIONS: `--preload=${path.join(here, "helpers/broken-command.js")}` } : {}) };
  execFile(process.execPath, args, { cwd: root, env, maxBuffer: 1 << 26 }, (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr }));
});
const osCfg = path.join(here, "../src/bin/os-cfg.js"), skip = process.versions.bun ? false : "the wrong definitions are put in with a Bun plugin";

test("os-cfg loads every other command and names the wrong ones", { skip }, async () => {
  const [whole, broken] = [await run([osCfg, "commands", "--json"], false), await run([osCfg, "commands", "--json"])];
  assert.deepEqual([whole.code, broken.code], [0, 0], broken.stderr);
  const listed = JSON.parse(broken.stdout);
  assert.deepEqual(listed.commands, JSON.parse(whole.stdout).commands);
  assert.deepEqual(listed.leftOut.map((item) => item.path).sort(), BROKEN);
  for (const name of BROKEN) assert.match(broken.stderr, new RegExp(`os-cfg ${name} is left out, its definition is wrong: .+`, "u"));
  assert.equal(whole.stderr, "");
});

test("the os tool has every other command and names the wrong ones in its log", { skip }, async () => {
  const code = `const { createCommandRegistry } = await import(${JSON.stringify(path.join(here, "../src/server/ai/commands/index.js"))}); const said = [];
    const registry = createCommandRegistry({ log: { error: (line) => said.push(line) } }); process.stdout.write(JSON.stringify({ paths: [...registry.commands.keys()], said }));`;
  const [whole, broken] = (await Promise.all([run(["-e", code], false), run(["-e", code])])).map((item) => JSON.parse(item.stdout));
  assert.deepEqual(broken.paths.filter((name) => name !== "calendar json-flag"), whole.paths);
  assert.deepEqual(whole.said, []);
  for (const name of ["calendar too-long", "calendar nothing"]) assert.ok(broken.said.some((line) => line.includes(`"${name}"`)), name);
});

test("the build check fails on a wrong definition and names it", { skip }, async () => {
  const check = path.join(root, "scripts/check-cli-single-definition.mjs");
  assert.equal((await run([check], false)).code, 0);
  const { code, stderr } = await run([check]);
  assert.equal(code, 1);
  for (const name of BROKEN) assert.match(stderr, new RegExp(`  ${name}: .+`, "u"));
});
