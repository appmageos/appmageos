// An id that names a file is a plain name (runtime-kit/PlainId.js): nothing outside the folder is read, written or removed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import RemoteSessionRegistry from "../src/server/services/remote-session/RemoteSessionRegistry.js";
import WhatsAppBridgeManager from "../src/server/services/WhatsAppBridgeManager.js";

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "ids-"));
const OUTSIDE = ["../kept", "../../kept", "a/../../kept", "x/kept"];

test("deleting a conversation removes its own old files and nothing else", async () => {
  const root = folder(), store = new SqliteThreadStore(path.join(root, "config"));
  await store.init();
  const old = store.legacyDir;
  fs.mkdirSync(path.join(old, "x"), { recursive: true });
  const kept = [path.join(old, "../kept.json"), path.join(old, "../../kept.json"), path.join(old, "../kept.archive.jsonl"), path.join(old, "x/kept.json")];
  for (const file of kept) fs.writeFileSync(file, "kept");
  for (const id of OUTSIDE) await store.clear(id);
  for (const file of kept) assert.equal(fs.existsSync(file), true, file);
  for (const id of ["thread-1", "voice", "3f0e:a.b@c"]) {
    fs.writeFileSync(path.join(old, `${id}.json`), "{}");
    fs.writeFileSync(path.join(old, `${id}.archive.jsonl`), "");
    await store.clear(id);
    assert.deepEqual(fs.readdirSync(old), ["x"], id);
  }
  await store.close();
});

test("a conversation with an unusual id is still deleted from the list", async () => {
  const store = new SqliteThreadStore(folder());
  await store.append("../odd", [{ role: "user", content: "hi" }]);
  await store.clear("../odd");
  assert.deepEqual(await store.listThreads(), []);
  await store.close();
});

test("a remote session's folder is inside the registry's", async () => {
  const root = folder(), registry = new RemoteSessionRegistry({ rootDir: path.join(root, "sessions") });
  fs.mkdirSync(path.join(root, "sessions"));
  fs.mkdirSync(path.join(root, "other"));
  fs.writeFileSync(path.join(root, "other/state.json"), "kept");
  await assert.rejects(registry.upsert({ sessionId: "../other" }), { code: "INVALID_ID" });
  await assert.rejects(registry.remove("../other"), { code: "INVALID_ID" });
  assert.equal(fs.readFileSync(path.join(root, "other/state.json"), "utf8"), "kept");
  await registry.upsert({ sessionId: "s-1" });
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "sessions/s-1/state.json"), "utf8")).sessionId, "s-1");
});

test("removing a WhatsApp account removes its own folder and nothing else", async () => {
  const home = folder(), before = [process.env.HOME, process.env.XDG_DATA_HOME, os.homedir];
  process.env.HOME = home; process.env.XDG_DATA_HOME = path.join(home, "data"); os.homedir = () => home;
  try {
    const manager = Object.assign(Object.create(WhatsAppBridgeManager.prototype), { _locallyRemovedAccounts: new Set(), stopBridge: async () => {}, log: { info() {}, warn() {}, debug() {} } });
    const base = path.join(home, "data/appmage/whatsapp");
    for (const name of ["account-1", "account-2"]) fs.mkdirSync(path.join(base, name), { recursive: true });
    fs.mkdirSync(path.join(home, "data/appmage/kept"));
    for (const id of ["../kept", "..", ".", "", "account-1/../account-2"]) await assert.rejects(async () => manager.removeAccount(id), { code: "INVALID_ID" }, id);
    assert.deepEqual([fs.readdirSync(base).sort(), fs.existsSync(path.join(home, "data/appmage/kept"))], [["account-1", "account-2"], true]);
    await manager.removeAccount("account-1");
    assert.deepEqual(fs.readdirSync(base), ["account-2"]);
  } finally { [process.env.HOME, process.env.XDG_DATA_HOME, os.homedir] = before; }
});
