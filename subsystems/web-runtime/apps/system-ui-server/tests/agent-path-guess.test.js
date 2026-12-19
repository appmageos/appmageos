// "my AppMageTest folder" -- a folder named, not a path. Listing a path that is not
// there finds the folder of that name under home, so a voice turn's few calls are not spent looking.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findByName } from "../src/server/ai/tools/PathGuess.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";

async function home() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pathguess-"));
  await fs.mkdir(path.join(dir, "Documents/AppMageTest/Archive"), { recursive: true });
  await fs.writeFile(path.join(dir, "Documents/AppMageTest/notes.txt"), "x");
  await fs.mkdir(path.join(dir, ".hidden/AppMageTest"), { recursive: true });
  return dir;
}

test("findByName: by name, any case, never inside hidden folders", async () => {
  const dir = await home();
  assert.deepEqual(await findByName(dir, "appmagetest", { kind: "directory" }), [path.join(dir, "Documents/AppMageTest")]);
  assert.deepEqual(await findByName(dir, "~/AppMageTest/", { kind: "directory" }), [path.join(dir, "Documents/AppMageTest")]);
  assert.deepEqual(await findByName(dir, "nothing-here"), []);
  await fs.rm(dir, { recursive: true });
});

test("list_directory on a folder name lists the folder found under home, and says where", async () => {
  const dir = await home();
  const registry = Object.create(AgentToolRegistry.prototype);
  registry._resolveInScope = (p) => ({ resolved: path.isAbsolute(p) ? p : path.join(dir, p.replace(/^~\/?/u, "")) });
  const out = await registry._listDirectory({ path: "~/AppMageTest" }, { homeDir: dir });
  assert.equal(out.path, path.join(dir, "Documents/AppMageTest"));
  assert.deepEqual(out.entries.map((e) => e.name).sort(), ["Archive", "notes.txt"]);
  assert.match(out.note, /folder of that name/u);
  assert.match((await registry._listDirectory({ path: "~/Nope" }, { homeDir: dir })).error, /Failed to list/u);
  await fs.rm(dir, { recursive: true });
});

test("writing into a folder that is not there, when one by that name is elsewhere, names it instead of making a second", async () => {
  const dir = await home();
  const registry = Object.create(AgentToolRegistry.prototype);
  registry._resolveInScope = (p) => ({ resolved: path.isAbsolute(p) ? p : path.join(dir, p.replace(/^~\/?/u, "")) });
  const out = await registry._writeFile({ path: "~/AppMageTest/todo.txt", content: "x" }, { homeDir: dir });
  assert.match(out.error, /Documents\/AppMageTest: use that path/u);
  await assert.rejects(fs.access(path.join(dir, "AppMageTest")), "no second folder");
  const ok = await registry._writeFile({ path: "~/Documents/AppMageTest/todo.txt", content: "x" }, { homeDir: dir });
  assert.equal(ok.error, undefined);
  const fresh = await registry._writeFile({ path: "~/NewPlace/a.txt", content: "x" }, { homeDir: dir });
  assert.equal(fresh.error, undefined, "a genuinely new folder is still created");
  await fs.rm(dir, { recursive: true });
});
