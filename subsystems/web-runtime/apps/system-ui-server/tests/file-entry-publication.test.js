import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdtemp, open, writeFile, readFile, mkdir, rm, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { publishEntry } from "../src/server/helpers/file-entry-publication.js";
import { usingPlaces } from "../src/server/helpers/open-places.js";
import { withRenames } from "../src/server/helpers/rename-helper.js";

const helperPath = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));
test("publication wrapper returns confirmed rename and structured conflict without replacing user bytes", async () => {
  const directory = await mkdtemp("/tmp/appmage-publication-");
  try {
    const source = `${directory}/source`; const target = `${directory}/target`;
    await writeFile(source, "owned"); await writeFile(target, "preserve");
    await assert.rejects(publishEntry(source, target, { helperPath }), { code: "TARGET_EXISTS" });
    assert.equal(await readFile(target, "utf8"), "preserve");
    assert.deepEqual(await publishEntry(source, target, { onConflict: "replace", helperPath }), { published: true, atomic: true });
    assert.equal(await readFile(target, "utf8"), "owned");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("publication wrapper refuses relative paths and unsupported policies before invoking a helper", async () => {
  await assert.rejects(publishEntry("relative", "/unused", { helperPath: "/not-installed" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(publishEntry("/one", "/two", { onConflict: "unknown" }), { code: "INVALID_CONFLICT_POLICY" });
  await assert.rejects(publishEntry("/same", "/same"), { code: "SAME_PATH" });
});
test("a missing helper or malformed reply is not reported as successful publication", async () => {
  const directory = await mkdtemp("/tmp/appmage-publication-");
  try {
    await assert.rejects(publishEntry(`${directory}/source`, `${directory}/target`, { helperPath: `${directory}/absent.py` }), { code: "PUBLICATION_UNAVAILABLE" });
    const bad = `${directory}/bad.py`; await writeFile(bad, 'import sys\nsys.stdout.write("invalid response")\n');
    await assert.rejects(publishEntry(`${directory}/source`, `${directory}/target`, { helperPath: bad }), { code: "OUTCOME_UNKNOWN" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const inFolder = async (work) => {
  const directory = await mkdtemp("/tmp/appmage-publication-");
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
};
/** The repository's helper, which notes every start in `started`. */
const counting = async (at) => {
  await writeFile(at("helper.py"), `import runpy, sys\nopen(${JSON.stringify(at("started"))}, "a").write("1")\nsys.argv[0] = ${JSON.stringify(helperPath)}\nrunpy.run_path(sys.argv[0], run_name="__main__")\n`);
  return { helper: at("helper.py"), starts: async () => (await readFile(at("started"), "utf8")).length };
};
test("one helper does the renames of a call: it never replaces, goes on after a refusal, and gets a folder that is opened later", () => inFolder(async (directory) => {
  const at = (name) => `${directory}/${name}`, { helper, starts } = await counting(at), options = { timeout: 20_000 };
  for (const name of ["one", "two", "taken"]) await writeFile(at(name), name);
  await mkdir(at("later"));
  await usingPlaces((places) => withRenames(places, async (renames) => {
    const [one, two, taken, moved, last] = await Promise.all(["one", "two", "taken", "moved", "last"].map((name) => places.entry(at(name))));
    const rename = async (from, to) => JSON.parse((await renames.rename(helper, "refuse", from.at, to.at, options)).output);
    assert.deepEqual(await rename(one, moved), { success: true });
    assert.deepEqual(await rename(two, taken), { success: false, code: "EEXIST" });
    assert.deepEqual(await rename(two, last), { success: true });
    assert.equal(await starts(), 1);
    assert.deepEqual(await rename(last, await places.entry(at("later/last"))), { success: true });
    assert.equal(await starts(), 2);
    const { fd, close } = await open(at("later"), "r").then((handle) => ({ fd: handle.fd, close: () => handle.close() }));
    assert.equal(await renames.rename(helper, "refuse", moved.at, `/proc/self/fd/${fd}/x`, options), null, "a folder that is not the call's is not given on");
    await close();
  }));
  assert.deepEqual(await Promise.all(["moved", "taken", "later/last"].map((name) => readFile(at(name), "utf8"))), ["one", "taken", "two"]);
}));
test("while the helper works, a second rename is told to start its own", () => inFolder((directory) => usingPlaces((places) => withRenames(places, async (renames) => {
  for (const name of ["a", "b"]) await writeFile(`${directory}/${name}`, name);
  const first = renames.rename(helperPath, "refuse", `${directory}/a`, `${directory}/a2`, { timeout: 20_000 });
  assert.equal(await renames.rename(helperPath, "refuse", `${directory}/b`, `${directory}/b2`, { timeout: 20_000 }), null);
  assert.equal(JSON.parse((await first).output).success, true);
  assert.ok(await lstat(`${directory}/b`), "nothing was done for it");
}))));
test("a helper that ends in the middle leaves that outcome unknown, and the next rename goes through a new one", () => inFolder((directory) => usingPlaces((places) => withRenames(places, async (renames) => {
  const at = (name) => `${directory}/${name}`, dies = at("dies.py");
  await writeFile(at("a"), "a"); await writeFile(at("b"), "b");
  await writeFile(dies, `import os, runpy, sys\nif not os.path.exists(${JSON.stringify(at("once"))}):\n  open(${JSON.stringify(at("once"))}, "w")\n  print('{"ready":true}', flush=True)\n  sys.stdin.readline()\n  sys.exit(1)\nsys.argv[0] = ${JSON.stringify(helperPath)}\nrunpy.run_path(sys.argv[0], run_name="__main__")\n`);
  await assert.rejects(publishEntry(at("a"), at("a2"), { helperPath: dies, renames }), { code: "OUTCOME_UNKNOWN" });
  assert.deepEqual(JSON.parse((await renames.rename(dies, "refuse", at("b"), at("b2"), { timeout: 20_000 })).output), { success: true });
}))));
test("a helper without this mode is not used, and one that gives no answer leaves the outcome unknown", () => inFolder(async (directory) => {
  const old = `${directory}/old.py`, silent = `${directory}/silent.py`;
  await writeFile(old, 'print(\'{"success":false,"code":"INVALID_ARGUMENT"}\')\n');
  await writeFile(silent, 'import sys, time\nprint(\'{"ready":true}\', flush=True)\nsys.stdin.readline()\ntime.sleep(60)\n');
  await usingPlaces((places) => withRenames(places, async (renames) => assert.equal(await renames.rename(old, "refuse", "/a", "/b", { timeout: 1000 }), null)));
  await usingPlaces((places) => withRenames(places, async (renames) => assert.deepEqual(await renames.rename(silent, "refuse", "/a", "/b", { timeout: 300 }), { output: null })));
}));
test("a helper that can't be ended doesn't hold the call for ever", { timeout: 20_000 }, () => inFolder(async (directory) => {
  const stuck = `${directory}/stuck.py`; // what it started keeps its output open, as a program does that hangs on a dead disk
  await writeFile(stuck, 'import subprocess, sys, time\nsubprocess.Popen(["sleep", "15"])\nprint(\'{"ready":true}\', flush=True)\nsys.stdin.readline()\ntime.sleep(15)\n');
  const before = performance.now();
  await usingPlaces((places) => withRenames(places, async (renames) => assert.deepEqual(await renames.rename(stuck, "refuse", "/a", "/b", { timeout: 300 }), { output: null })));
  assert.ok(performance.now() - before < 12_000);
}));
test("a name that is no valid text is refused before anything starts", async () => {
  await assert.rejects(publishEntry("/one", "/two\ud800", { helperPath: "/not-installed" }), { code: "INVALID_ARGUMENT" });
});
