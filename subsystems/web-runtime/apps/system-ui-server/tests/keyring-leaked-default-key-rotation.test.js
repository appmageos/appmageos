// v0.1.0 shipped a fixed /etc/skel default.key, so accounts created on 0.1.0
// share a publicly known default-keyring key. KeyringService must rotate it to
// a fresh random key without losing stored secrets, and must survive a crash
// in the middle of that rotation.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import KeyringService, { LEAKED_DEFAULT_KEY_SHA256 } from "../src/server/services/KeyringService.js";

function makeService() {
  const service = Object.create(KeyringService.prototype);
  const messages = [];
  service.log = {
    info: msg => messages.push(["info", msg]),
    warn: msg => messages.push(["warn", msg]),
    error: msg => messages.push(["error", msg])
  };
  return { service, messages };
}

async function fixture(t, { keyHex, data = { version: 1, items: [{ id: "a", secret: "hunter2" }] }, leaked = true }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keyring-rotate-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const digest = crypto.createHash("sha256").update(keyHex).digest("hex");
  if (leaked) {
    LEAKED_DEFAULT_KEY_SHA256.add(digest);
    t.after(() => LEAKED_DEFAULT_KEY_SHA256.delete(digest));
  }
  const keyPath = path.join(dir, "default.key");
  const dbPath = path.join(dir, "default.db");
  const { service, messages } = makeService();
  await fs.writeFile(keyPath, `${keyHex}\n`, { mode: 0o600 });
  if (data) {
    await fs.writeFile(dbPath, JSON.stringify(service.encryptData(data, Buffer.from(keyHex, "hex"))), { mode: 0o600 });
  }
  return { dir, keyPath, dbPath, service, messages, data };
}

const decryptWith = async (service, dbPath, keyHex) =>
  service.decryptData(JSON.parse(await fs.readFile(dbPath, "utf8")), Buffer.from(keyHex, "hex"));

test("the shipped v0.1.0 key digest is registered", () => {
  assert.ok(LEAKED_DEFAULT_KEY_SHA256.has("d702764c7e2775e126a6327c904beaabb77fd9b3e995b8af3538e64bcc26577c"));
});

test("a leaked default key is replaced and default.db re-encrypted without losing secrets", async t => {
  const leakedHex = crypto.randomBytes(32).toString("hex");
  const { keyPath, dbPath, service, data } = await fixture(t, { keyHex: leakedHex });

  assert.equal(await service.rotateLeakedDefaultKey(keyPath, dbPath), true);

  const newHex = (await fs.readFile(keyPath, "utf8")).trim();
  assert.match(newHex, /^[0-9a-f]{64}$/);
  assert.notEqual(newHex, leakedHex);
  assert.deepEqual(await decryptWith(service, dbPath, newHex), data);
  await assert.rejects(decryptWith(service, dbPath, leakedHex));
  assert.equal((await fs.stat(keyPath)).mode & 0o777, 0o600);
  await assert.rejects(fs.access(`${keyPath}.rotating`));
});

test("a leaked key with no default.db yet is still replaced", async t => {
  const leakedHex = crypto.randomBytes(32).toString("hex");
  const { keyPath, dbPath, service } = await fixture(t, { keyHex: leakedHex, data: null });
  assert.equal(await service.rotateLeakedDefaultKey(keyPath, dbPath), true);
  assert.notEqual((await fs.readFile(keyPath, "utf8")).trim(), leakedHex);
});

test("a per-user random key is left untouched", async t => {
  const ownHex = crypto.randomBytes(32).toString("hex");
  const { keyPath, dbPath, service, data } = await fixture(t, { keyHex: ownHex, leaked: false });
  assert.equal(await service.rotateLeakedDefaultKey(keyPath, dbPath), false);
  assert.equal((await fs.readFile(keyPath, "utf8")).trim(), ownHex);
  assert.deepEqual(await decryptWith(service, dbPath, ownHex), data);
});

test("a leaked key whose database does not decrypt is left unchanged, not destroyed", async t => {
  const leakedHex = crypto.randomBytes(32).toString("hex");
  const { keyPath, dbPath, service, messages } = await fixture(t, { keyHex: leakedHex });
  const otherHex = crypto.randomBytes(32).toString("hex");
  const foreign = JSON.stringify(service.encryptData({ version: 1, items: [] }, Buffer.from(otherHex, "hex")));
  await fs.writeFile(dbPath, foreign);

  assert.equal(await service.rotateLeakedDefaultKey(keyPath, dbPath), false);
  assert.equal((await fs.readFile(keyPath, "utf8")).trim(), leakedHex);
  assert.equal(await fs.readFile(dbPath, "utf8"), foreign);
  assert.ok(messages.some(([level]) => level === "error"));
});

test("an interrupted rotation (db already re-encrypted) is completed on next start", async t => {
  const leakedHex = crypto.randomBytes(32).toString("hex");
  const { keyPath, dbPath, service, data } = await fixture(t, { keyHex: leakedHex });
  const stagedHex = crypto.randomBytes(32).toString("hex");
  await fs.writeFile(`${keyPath}.rotating`, stagedHex, { mode: 0o600 });
  await fs.writeFile(dbPath, JSON.stringify(service.encryptData(data, Buffer.from(stagedHex, "hex"))));

  assert.equal(await service.rotateLeakedDefaultKey(keyPath, dbPath), true);
  assert.equal((await fs.readFile(keyPath, "utf8")).trim(), stagedHex);
  assert.deepEqual(await decryptWith(service, dbPath, stagedHex), data);
  await assert.rejects(fs.access(`${keyPath}.rotating`));
});

test("an interrupted rotation (db not yet rewritten) discards the staged key and rotates afresh", async t => {
  const leakedHex = crypto.randomBytes(32).toString("hex");
  const { keyPath, dbPath, service, data } = await fixture(t, { keyHex: leakedHex });
  const stagedHex = crypto.randomBytes(32).toString("hex");
  await fs.writeFile(`${keyPath}.rotating`, stagedHex, { mode: 0o600 });

  assert.equal(await service.rotateLeakedDefaultKey(keyPath, dbPath), true);
  const newHex = (await fs.readFile(keyPath, "utf8")).trim();
  assert.notEqual(newHex, leakedHex);
  assert.notEqual(newHex, stagedHex);
  assert.deepEqual(await decryptWith(service, dbPath, newHex), data);
  await assert.rejects(fs.access(`${keyPath}.rotating`));
});
