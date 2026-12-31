// An automatic update of a command-line tool: never while the tool runs, and not to a version that doesn't start.
// The scripts are run for real, on this computer instead of in a Box.
import { test, expect } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertToolIdle, assertToolStarts } from "../src/server/services/machines/boxes/BoxTools.js";

const box = { profile: "ubuntu", container: "c".repeat(64) };
const run = map => async args => promisify(execFile)(args[2], args.slice(3).map(map));

test("a tool that runs is in use, one that doesn't is not", async () => {
  const generation = randomUUID(), runtime = { run: run(arg => arg) };
  await assertToolIdle(runtime, box, generation);
  // It waits for its input, so it runs until the test ends it.
  const child = spawn("/bin/sh", ["-c", "read _", `/home/x/.appmage/tools/${generation}/tool`]);
  try {
    await new Promise(resolve => child.once("spawn", resolve));
    await expect(assertToolIdle(runtime, box, generation)).rejects.toMatchObject({ code: "APP_IN_USE" });
    // A check that could not run is not "idle".
    await expect(assertToolIdle({ run: async () => { throw Object.assign(new Error("podman"), { code: 125 }); } }, box, generation)).rejects.toThrow("podman");
  } finally { child.kill(); }
});

test("a program of the tool is found by its file when its command line doesn't name it", async () => {
  const generation = randomUUID(), folder = await mkdtemp(path.join(tmpdir(), "tool-runs-"));
  let child;
  try {
    const file = path.join(folder, generation, "tool");
    await mkdir(path.dirname(file));
    await copyFile("/bin/sh", file);
    child = spawn(file, ["-c", "read _"], { argv0: "sh" });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    await expect(assertToolIdle({ run: run(arg => arg) }, box, generation)).rejects.toMatchObject({ code: "APP_IN_USE" });
  } finally { child?.kill(); await rm(folder, { recursive: true, force: true }); }
});

test("the check starts a few programs, not some for every process", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "tool-count-"));
  try {
    const count = path.join(folder, "count");
    await writeFile(count, "");
    for (const name of ["grep", "readlink", "tr"]) {
      await writeFile(path.join(folder, name), `#!/bin/sh\necho ${name} >>'${count}'\nPATH=/usr/bin:/bin exec ${name} "$@"\n`, { mode: 0o755 });
    }
    const counted = async args => promisify(execFile)(args[2], args.slice(3), { env: { PATH: `${folder}:/usr/bin:/bin` } });
    await assertToolIdle({ run: counted }, box, randomUUID());
    expect((await readFile(count, "utf8")).trim().split("\n").sort()).toEqual(["grep", "readlink"]);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("a check without its programs is not \"idle\"", async () => {
  const bare = async args => promisify(execFile)(args[2], args.slice(3), { env: { PATH: "/nonexistent" } });
  await expect(assertToolIdle({ run: bare }, box, randomUUID())).rejects.toMatchObject({ code: 3 });
});

test("a new version has to start when the one before does", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "tool-starts-"));
  try {
    const good = path.join(folder, "good"), bad = path.join(folder, "bad");
    await writeFile(good, '#!/bin/sh\ntest "$1" = --version\n', { mode: 0o755 });
    await writeFile(bad, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const previous = randomUUID(), next = randomUUID();
    const check = (before, after) => assertToolStarts({ run: run(arg =>
      arg.includes(`/tools/${previous}/`) ? before : arg.includes(`/tools/${next}/`) ? after : arg.replaceAll("*) exec /usr/local/bin/bun", "*) exec /bin/sh")) }, box, "tool", { previous, next });
    await check(good, good);
    await check(bad, bad); // it doesn't know --version, and never did
    await check(bad, good);
    await expect(check(good, bad)).rejects.toMatchObject({ code: "UPDATE_UNDONE" });
  } finally { await rm(folder, { recursive: true, force: true }); }
});
