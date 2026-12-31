// Two ids never share one file (helpers/file-key.js): a name made by taking characters out of an id, or by putting
// others in their place, is the same for "a.b" and "ab", and for any two names in Tamil or Arabic.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileKey } from "../src/server/helpers/file-key.js";
import { ThreadPermissionStore } from "../src/server/ai/permissions/ThreadPermissionStore.js";
import CreationService from "../src/server/services/CreationService.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";
import * as startup from "../src/server/desktop/StartupEntries.js";

const folder = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "one-file-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const IDS = ["ab", "a.b", "a_b", "a/b", "a b", "../ab", "..", ".", "", ".ab", "~ab", "அம்மா", "அப்பா", "x".repeat(200), "x".repeat(201), "x".repeat(202)];

test("every id has a file name of its own, and a plain id is its own name", () => {
  const names = IDS.map(fileKey);
  assert.equal(new Set(names).size, IDS.length);
  for (const name of names) assert.match(name, /^(?!\.)[\w.~-]{1,200}$/u);
  for (const id of ["ab", "a.b", "a_b", "thread-123"]) assert.equal(fileKey(id), id);
  assert.notEqual(fileKey(fileKey("a b")), fileKey("a b"));
});

test("two conversations never share permissions, and a file written before counts only for its exact id", async (t) => {
  const dir = folder(t), store = new ThreadPermissionStore(dir), file = path.join(dir, "ai-agent", "thread-permissions", "ab.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ shell: "auto", mode: "auto" }));
  for (const id of IDS) assert.deepEqual([(await store.getProfileState(id)).mode, await store.getOverrides(id)], id === "ab" ? ["auto", { shell: "auto" }] : ["assisted", {}], id);
  await store.setProfileState("a.b", { mode: "locked" });
  await store.deleteAll("a/b");
  assert.deepEqual([(await store.getProfileState("ab")).mode, (await store.getProfileState("a.b")).mode], ["auto", "locked"]);
});

test("two creations never share a folder", () => {
  const of = (id) => CreationService.prototype.stateDir.call({ root: () => "/r" }, "app", id);
  assert.equal(new Set(IDS.map(of)).size, IDS.length);
  assert.equal(of("org.me.Water"), "/r/app-org.me.Water");
});

test("two mail folders never share an id, and one made before keeps its own", async () => {
  const folders = new Map([["folder_a_old_name", { id: "folder_a_old_name", accountId: "a", path: "Old Name", role: "custom" }]]);
  const mail = { _known: async () => {}, _hasMailbox: async () => false, storage: { folders, upsertFolder: async (item) => { folders.set(item.id, item); return item; } } };
  const make = async (...args) => (await UnifiedMailService.prototype.createFolder.call(mail, "a", ...args)).id;
  assert.equal(await make("Old Name"), "folder_a_old_name");
  const ids = [await make("அம்மா"), await make("அப்பா"), await make("a b"), await make("a.b"), await make("Bills", "Home"), await make("Bills", "Work"), await make("Bills")];
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(await make("அம்மா"), ids[0]);
});

test("two programs that start at sign-in never share an entry", async (t) => {
  const dir = folder(t), names = ["Text Editor", "Text-Editor", "அம்மா", "அப்பா", "...", "Notes (2)", "Notes 2"];
  const add = async (name) => { const file = await startup.startupFileName(dir, name); fs.writeFileSync(path.join(dir, file), startup.startupEntry({ name, exec: "true" })); return file; };
  fs.writeFileSync(path.join(dir, "text-editor.desktop"), startup.startupEntry({ name: "Text Editor", exec: "old" }));
  const files = [];
  for (const name of names) files.push(await add(name));
  assert.equal(files[0], "text-editor.desktop", "an entry made before is replaced, not doubled");
  assert.equal(new Set(files).size, names.length);
  for (const [at, name] of names.entries()) assert.equal(await add(name), files[at], `${name} again`);
  assert.equal(fs.readdirSync(dir).length, names.length);
});

// A line that shortens an id and uses it as a file. Each one left is here with why two ids can't meet in it.
const KNOWN = {
  "creations/AppStarters.js": "the name inside a new project, which has a folder of its own",
  "services/AssetEngineService.js": "a random part follows",
  "services/OSConfigurationService.js": "the fixed names of our settings groups",
  "services/KeyringService.js": "D-Bus object names of ids we make ourselves (UUIDs)",
  "ai/workflows/WorkflowFormat.js": "a workflow whose id is taken gets another one or is refused",
};
test("no other place makes a file name by shortening an id", () => {
  const root = fileURLToPath(new URL("../src/server/", import.meta.url)), found = new Set();
  for (const name of fs.readdirSync(root, { recursive: true })) {
    if (!name.endsWith(".js") || name.includes("transpiled")) continue;
    for (const line of fs.readFileSync(path.join(root, name), "utf8").split("\n")) {
      if (/\.replace\(\/\[\^/u.test(line) && /path\.join\(|\.json|\bsafe[A-Z]\w* *=|\bslug\w* *=/u.test(line)) found.add(name);
    }
  }
  assert.deepEqual([...found].filter((name) => !KNOWN[name]), []);
});
