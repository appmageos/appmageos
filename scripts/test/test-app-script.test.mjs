// A live script runs as root on the instance: from a new folder of its own, which is gone afterwards, whatever happened.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** `just` that acts on this computer; it notes what it was asked and may lose one kind of call. */
const JUST = `#!/bin/bash
what="$1"; shift 3
echo "$what $*" >> "$CALLS"
[[ -n "\${LOSE:-}" && "$what $*" == *"$LOSE"* ]] && exit 255
case "$what" in
  run) [[ "$1" == "--" ]] && shift; bash -c "$*" ;;
  write) cp "$2" "$1" ;;
  pull) cp "$1" "$2/" ;;
  instance) exit "\${ANSWER:-0}" ;;
esac
`;
const SCRIPT = `import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { helper } from "./own-helper.mjs";
import { server } from "../helpers/fake-server.js";
const folder = path.dirname(process.argv[1]);
const mode = ((await stat(folder)).mode & 0o777).toString(8);
await writeFile(path.join(process.env.APPMAGE_LIVE_PICTURES, "org.appmage.Files-1-abc.png"), "picture");
if (process.env.SAY) process.stderr.write(process.env.SAY);
console.log(JSON.stringify({ folder, mode, helper, server, given: process.argv.slice(2) }));
process.exitCode = 1;
`;

async function run(lose = "", more = [], env = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "app-script-"));
  try {
    for (const folder of ["scripts/just", "scripts/test", "bin", "subsystems/web-runtime/apps/files/tests/live", "subsystems/web-runtime/apps/files/tests/helpers"]) await mkdir(path.join(root, folder), { recursive: true });
    await copyFile("scripts/just/test-app-script.sh", path.join(root, "scripts/just/test-app-script.sh"));
    await copyFile("scripts/just/live-password.sh", path.join(root, "scripts/just/live-password.sh"));
    for (const file of ["appmage-live-lib.mjs", "live-app.mjs", "real-hands.mjs"]) await writeFile(path.join(root, "scripts/test", file), "");
    await writeFile(path.join(root, "scripts/test/own-helper.mjs"), 'export const helper = "here";\n');
    await writeFile(path.join(root, "subsystems/web-runtime/apps/files/tests/helpers/fake-server.js"), 'import { port } from "./port.js";\nexport const server = port;\n');
    await writeFile(path.join(root, "subsystems/web-runtime/apps/files/tests/helpers/port.js"), "export const port = 143;\n");
    await writeFile(path.join(root, "bin/just"), JUST, { mode: 0o755 });
    await writeFile(path.join(root, "subsystems/web-runtime/apps/files/tests/live/x.live.mjs"), SCRIPT);
    const home = path.join(root, "home"), calls = path.join(root, "calls");
    const result = spawnSync("bash", ["scripts/just/test-app-script.sh", "fixture", "1000", "files/tests/live/x.live.mjs", ...more],
      { cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${path.join(root, "bin")}:${process.env.PATH}`, CALLS: calls, LOSE: lose, APPMAGE_LIVE_PICTURES_HOME: home, ...env } });
    const asked = await readFile(calls, "utf8");
    return { status: result.status, stderr: result.stderr, asked, said: result.stdout.trim() ? JSON.parse(result.stdout.trim().split("\n").at(-1)) : null, pictures: await readdir(home).catch(() => []) };
  } finally { await rm(root, { recursive: true, force: true }); }
}
const gone = (folder) => stat(folder).then(() => false, () => true);

test("each run has a new private folder; a failed run's pictures are fetched and nothing stays", async () => {
  const [one, two] = [await run(), await run()];
  assert.notEqual(one.said.folder, two.said.folder);
  for (const { status, said, pictures } of [one, two]) {
    assert.equal(status, 1, "the script's own result");
    assert.equal(said.mode, "700");
    assert.equal(said.helper, "here", "a helper the script imports is brought along");
    assert.equal(said.server, 143, "and so is what it imports from its own app");
    assert.deepEqual(pictures, ["org.appmage.Files-1-abc.png"]);
    assert.ok(await gone(said.folder));
  }
});

test("a copy that fails leaves no folder behind, and without a folder nothing runs", async () => {
  const lost = await run("live-app.mjs");
  assert.notEqual(lost.status, 0);
  const folder = /\/tmp\/appmage-live-[A-Za-z0-9]{10}/u.exec(lost.asked)[0];
  assert.ok(await gone(folder));
  assert.doesNotMatch(lost.asked, / bun /u);
  const none = await run("mktemp");
  assert.notEqual(none.status, 0);
  assert.doesNotMatch(none.asked, / bun |^write /mu);
});

test("a script gets the folder of a test portal only as a plain path", async () => {
  assert.match((await run("", [], { APPMAGE_LIVE_STORE: "/root/store-test" })).asked, / APPMAGE_LIVE_STORE=\/root\/store-test bun /u);
  assert.doesNotMatch((await run()).asked, /APPMAGE_LIVE_STORE/u);
  for (const bad of ["/root/x; reboot", "store", "/root/../etc", "/root/$(id)"]) {
    const { status, asked } = await run("", [], { APPMAGE_LIVE_STORE: bad }).catch((error) => ({ status: 2, asked: error.code }));
    assert.equal(status, 2);
    assert.equal(asked, "ENOENT", "nothing was asked of the instance");
  }
});

test("a script that several apps share is told which app, and only an app id is passed on", async () => {
  assert.deepEqual((await run()).said.given, ["1000"]);
  assert.deepEqual((await run("", ["org.appmage.Files"])).said.given, ["1000", "org.appmage.Files"]);
  assert.equal((await run("", ["x; touch /tmp/x"]).catch(() => ({ status: 2 }))).status, 2);
});

/** A removal aimed at a real system's own folders: with a broken protection the test would do the damage. */
const HARM = /(?:delete|trash|remove|erase)\w*["'`]?\s*,\s*\{[^}]*\bpaths?\b\s*:\s*\[?\s*(?:home\b|homedir\(\)|["'`](?:~|\$\{home\}|\/|\/(?:home|etc|usr|var|boot|root)(?:\/[^"'`]*)?)\/?["'`])\s*[\],}]/iu;

test("no live script asks a real system to remove a protected folder", async () => {
  assert.match('assistant("files.entry.trash", { paths: [home] })', HARM);
  assert.match('rejects("files.entry.delete", { paths: ["/etc"] })', HARM);
  assert.doesNotMatch('assistant("files.entry.trash", { paths: [letter] })', HARM);
  const files = (await readdir("scripts/test")).filter((name) => /live.*\.mjs$/u.test(name) && !name.endsWith(".test.mjs")).map((name) => path.join("scripts/test", name));
  for (const app of await readdir("subsystems/web-runtime/apps")) {
    const folder = path.join("subsystems/web-runtime/apps", app, "tests/live");
    for (const name of await readdir(folder).catch(() => [])) files.push(path.join(folder, name));
  }
  assert.ok(files.length > 10);
  const harmful = [];
  for (const file of files) if (HARM.test(await readFile(file, "utf8"))) harmful.push(file);
  assert.deepEqual(harmful, []);
});

test("only an announced dialog of an allowed action is answered, only when asked for, and not again after a failure", async () => {
  const say = (...actions) => actions.map((action) => `PASSWORD MAY BE GIVEN ${action}: a test\n`).join("");
  const answers = ({ asked }) => asked.split("\n").filter((line) => line.includes("--expect"));
  const env = { APPMAGE_LIVE_PASSWORD: "1", SAY: say("settings.system", "disk.recovery-key", "account.machine", "mesh.manage") };
  const good = await run("", [], env);
  assert.equal(answers(good).length, 1); assert.match(answers(good)[0], /--expect settings\.system/u);
  assert.equal(good.status, 1, "the script's own result"); assert.equal(good.said.mode, "700", "and its own words");
  assert.equal(answers(await run("", [], { ...env, SAY: say("settings.system", "settings.system"), ANSWER: "1" })).length, 1);
  assert.equal(answers(await run("", [], { ...env, APPMAGE_LIVE_PASSWORD: "" })).length, 0);
});

test("Wallet's own question is answered only for an entry of the test, and not again after a failure", async () => {
  const say = (...entries) => entries.map((entry) => `WALLET PASSWORD MAY BE GIVEN: ${entry}\n`).join("");
  const answers = ({ asked }) => asked.split("\n").filter((line) => line.includes("--entry"));
  const env = { APPMAGE_LIVE_PASSWORD: "1", SAY: say("My bank", "Human Copy a1; id", "Human Copy a1") };
  const good = answers(await run("", [], env));
  assert.equal(good.length, 1); assert.match(good[0], /--entry Human Copy a1 --wait/u);
  assert.equal(answers(await run("", [], { ...env, SAY: say("Human Copy a1", "Human Copy a2"), ANSWER: "1" })).length, 1);
});
