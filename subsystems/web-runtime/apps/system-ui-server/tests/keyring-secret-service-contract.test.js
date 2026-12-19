// Secret Service behaviour contract: keyring spec §7
// (project/docs/architecture/design/subsystems/web-runtime/apps/keyring-ui-app.md).
// KeyringService side of the D-Bus adapter: transfer algorithms, aliases,
// replace semantics, persistence and log hygiene.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import KeyringService from "../src/server/services/KeyringService.js";

const DH = "dh-ietf1024-sha256-aes128-cbc-pkcs7";
const MODP2 = Buffer.from(
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE65381FFFFFFFFFFFFFFFF",
  "hex"
);
const SECRET = "correct-horse-battery-staple-7f3a";

async function makeService(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keyring-ss-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const service = Object.create(KeyringService.prototype);
  const logs = [];
  const record = level => (...args) => logs.push([level, args.map(String).join(" ")]);
  service.log = { info: record("info"), warn: record("warn"), error: record("error"), debug: record("debug") };
  service.emitKeyringsChanged = () => {};
  service.keyringDir = dir;
  service.activePrompts = new Map();
  service.promptCounter = 1;
  const key = crypto.randomBytes(32);
  const dbPath = path.join(dir, "default.db");
  service.registeredKeyrings = [{ name: "Default Keyring", path: dbPath, isDefault: true }];
  service.unlockedDatabases = new Map([[dbPath, { version: 1, items: [] }]]);
  service.databaseKeys = new Map([[dbPath, key]]);
  await fs.writeFile(dbPath, JSON.stringify(service.encryptData({ version: 1, items: [] }, key)), { mode: 0o600 });
  // Any prompt in these tests is a failure: the default keyring never prompts (spec §7.5).
  service.promptPassphraseCreation = async () => { throw new Error("unexpected passphrase prompt"); };
  service.promptAuthorization = async () => { throw new Error("unexpected authorization prompt"); };
  return { service, dir, dbPath, key, logs };
}

// What libsecret does on its side of dh-ietf1024-sha256-aes128-cbc-pkcs7.
function clientSession() {
  const dh = crypto.createDiffieHellman(MODP2, Buffer.from([2]));
  dh.generateKeys();
  return {
    publicKey: dh.getPublicKey(),
    finish(serverPublic) {
      let shared = dh.computeSecret(serverPublic);
      if (shared.length < 128) shared = Buffer.concat([Buffer.alloc(128 - shared.length), shared]);
      this.key = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.alloc(0), 16));
    },
    encrypt(text) {
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv("aes-128-cbc", this.key, iv);
      return { parameters_b64: iv.toString("base64"), value_b64: Buffer.concat([cipher.update(text, "utf8"), cipher.final()]).toString("base64"), content_type: "text/plain" };
    },
    decrypt(encoded) {
      const decipher = crypto.createDecipheriv("aes-128-cbc", this.key, Buffer.from(encoded.parameters_b64, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(encoded.value_b64, "base64")), decipher.final()]).toString("utf8");
    }
  };
}

async function openDh(service) {
  const client = clientSession();
  const res = await service.handleDbusAction({ action: "open_session", algorithm: DH, input_b64: client.publicKey.toString("base64") });
  assert.equal(res.success, true, res.error);
  client.finish(Buffer.from(res.output_b64, "base64"));
  return { client, transfer: { algorithm: DH, key_b64: res.key_b64 } };
}

const plainTransfer = { algorithm: "plain", key_b64: "" };
const plainSecret = text => ({ parameters_b64: "", value_b64: Buffer.from(text, "utf8").toString("base64"), content_type: "text/plain" });

test("§7.2: a DH session round-trips a secret the way libsecret encrypts it", async t => {
  const { service } = await makeService(t);
  const { client, transfer } = await openDh(service);
  const created = await service.handleDbusAction({
    action: "create_item", collection: "default", label: "ss-test", attributes: { "appmage-test": "dh" },
    transfer, secret: client.encrypt(SECRET), replace: true
  });
  assert.equal(created.success, true, created.error);
  const itemId = created.item_path.split("/").pop();
  const stored = service.unlockedDatabases.values().next().value.items[0];
  assert.equal(stored.secret, SECRET, "the stored value is the decrypted text, not ciphertext");
  const read = await service.handleDbusAction({ action: "get_secret", collection: "default", item_id: itemId, transfer });
  assert.equal(read.success, true);
  assert.notEqual(Buffer.from(read.secret.value_b64, "base64").toString("utf8"), SECRET, "DH reads are encrypted on the wire");
  assert.equal(client.decrypt(read.secret), SECRET);
  const bulk = await service.handleDbusAction({ action: "get_secrets", items: [created.item_path], transfer });
  assert.equal(client.decrypt(bulk.secrets[created.item_path]), SECRET);
});

test("§7.2: plain sessions carry raw bytes; unsupported algorithms are NotSupported", async t => {
  const { service } = await makeService(t);
  const plain = await service.handleDbusAction({ action: "open_session", algorithm: "plain", input_b64: "" });
  assert.equal(plain.success, true);
  assert.equal(plain.output_b64, "");
  const created = await service.handleDbusAction({ action: "create_item", collection: "default", label: "p", attributes: { a: "1" }, transfer: plainTransfer, secret: plainSecret(SECRET), replace: false });
  assert.equal(created.success, true);
  const read = await service.handleDbusAction({ action: "get_secret", collection: "default", item_id: created.item_path.split("/").pop(), transfer: plainTransfer });
  assert.equal(Buffer.from(read.secret.value_b64, "base64").toString("utf8"), SECRET);

  const refused = await service.handleDbusAction({ action: "open_session", algorithm: "dh-ietf2048-sha256-aes256-cbc", input_b64: "" });
  assert.equal(refused.success, false);
  assert.equal(refused.error_code, "NotSupported");
  const badKey = await service.handleDbusAction({ action: "open_session", algorithm: DH, input_b64: Buffer.from([1]).toString("base64") });
  assert.equal(badKey.error_code, "InvalidArgs");
});

test("§7.2: non-UTF-8 and undecryptable secrets are refused, never stored mangled", async t => {
  const { service } = await makeService(t);
  const binary = await service.handleDbusAction({ action: "create_item", collection: "default", label: "b", attributes: { a: "1" }, transfer: plainTransfer, secret: { parameters_b64: "", value_b64: Buffer.from([0xff, 0xfe]).toString("base64") }, replace: false });
  assert.equal(binary.error_code, "InvalidArgs");
  const { transfer } = await openDh(service);
  const garbage = await service.handleDbusAction({ action: "create_item", collection: "default", label: "g", attributes: { a: "2" }, transfer, secret: { parameters_b64: crypto.randomBytes(16).toString("base64"), value_b64: crypto.randomBytes(32).toString("base64") }, replace: false });
  assert.equal(garbage.success, false);
  assert.equal(service.unlockedDatabases.values().next().value.items.length, 0);
});

test("§7.4: replace=true only replaces an item with exactly equal attributes; labels never decide", async t => {
  const { service } = await makeService(t);
  const store = (label, attributes, text, replace = true) => service.handleDbusAction({ action: "create_item", collection: "default", label, attributes, transfer: plainTransfer, secret: plainSecret(text), replace });
  const first = await store("Shared label", { service: "a", user: "x" }, "one");
  const second = await store("Shared label", { service: "b", user: "x" }, "two");
  assert.notEqual(first.item_path, second.item_path, "same label, different attributes: a new item");
  const subset = await store("Other", { service: "a" }, "three");
  assert.notEqual(subset.item_path, first.item_path, "a subset of attributes is not equal attributes");
  const again = await store("Renamed", { user: "x", service: "a" }, "four");
  assert.equal(again.item_path, first.item_path, "equal attributes replace in place");
  const items = service.unlockedDatabases.values().next().value.items;
  assert.deepEqual(items.map(i => i.secret).sort(), ["four", "three", "two"]);
});

test("§7.3: alias default names the default keyring; CreateCollection with it never prompts", async t => {
  const { service } = await makeService(t);
  const alias = await service.handleDbusAction({ action: "read_alias", name: "default" });
  assert.equal(alias.collection_path, "/org/freedesktop/secrets/collection/default");
  const created = await service.handleDbusAction({ action: "create_collection", alias: "default", label: "Default keyring" });
  assert.equal(created.success, true, created.error);
  assert.equal(created.collection_path, "/org/freedesktop/secrets/collection/default");
  assert.equal(service.registeredKeyrings.length, 1, "no second keyring was created");
  const unknown = await service.handleDbusAction({ action: "read_alias", name: "nope" });
  assert.equal(unknown.collection_path, "/");
  const sync = await service.syncSecrets();
  assert.deepEqual(sync.aliases, { default: "/org/freedesktop/secrets/collection/default" });
});

test("§7.4: Created and Modified are exported in seconds, as libsecret reads them", async t => {
  const { service } = await makeService(t);
  await service.handleDbusAction({ action: "create_item", collection: "default", label: "t", attributes: { t: "1" }, transfer: plainTransfer, secret: plainSecret("x"), replace: false });
  const sync = await service.syncSecrets();
  const collection = sync.collections["/org/freedesktop/secrets/collection/default"];
  const item = Object.values(collection.items)[0];
  const now = Date.now() / 1000;
  for (const value of [collection.created, collection.modified, item.created, item.modified]) {
    assert.ok(Number.isInteger(value) && Math.abs(value - now) < 3600, `timestamp ${value} is seconds`);
  }
});

test("§7.4/§7.5: set_secret updates, unlock(prompt=false) never prompts, and items survive a restart", async t => {
  const { service, dbPath, key } = await makeService(t);
  const created = await service.handleDbusAction({ action: "create_item", collection: "default", label: "persist", attributes: { k: "v" }, transfer: plainTransfer, secret: plainSecret("before"), replace: true });
  const itemId = created.item_path.split("/").pop();
  const set = await service.handleDbusAction({ action: "set_secret", collection: "default", item_id: itemId, transfer: plainTransfer, secret: plainSecret(SECRET) });
  assert.equal(set.success, true, set.error);
  const onDisk = JSON.parse(await fs.readFile(dbPath, "utf8"));
  assert.doesNotMatch(JSON.stringify(onDisk), new RegExp(SECRET), "the file holds ciphertext only");
  assert.equal((await fs.stat(dbPath)).mode & 0o777, 0o600);
  const reloaded = service.decryptData(onDisk, key);
  assert.equal(reloaded.items.find(i => i.label === "persist").secret, SECRET);

  service.unlockedDatabases.clear();
  service.promptUnlock = async () => { throw new Error("unexpected unlock prompt"); };
  const status = await service.handleDbusAction({ action: "unlock", objects: ["/org/freedesktop/secrets/collection/default"], prompt: false });
  assert.deepEqual(status.unlocked, []);
  assert.deepEqual(status.locked, ["/org/freedesktop/secrets/collection/default"]);
});

test("§7.7: no secret value, label or attribute reaches the KeyringService log", async t => {
  const { service, logs } = await makeService(t);
  const { client, transfer } = await openDh(service);
  const created = await service.handleDbusAction({ action: "create_item", collection: "default", label: "label-must-not-log", attributes: { "attr-must-not-log": "value-must-not-log" }, transfer, secret: client.encrypt(SECRET), replace: true });
  await service.handleDbusAction({ action: "get_secret", collection: "default", item_id: created.item_path.split("/").pop(), transfer });
  await service.handleDbusAction({ action: "create_item", collection: "default", label: "x", attributes: {}, transfer, secret: { parameters_b64: "AA==", value_b64: "AA==" }, replace: false });
  const text = JSON.stringify(logs);
  for (const forbidden of [SECRET, "label-must-not-log", "attr-must-not-log", "value-must-not-log", transfer.key_b64]) {
    assert.equal(text.includes(forbidden), false, `log contains ${forbidden.slice(0, 12)}`);
  }
});

test("§7.5: the prompt overlay's answer (\"allow\" + passphrase) creates and unlocks a keyring", async t => {
  const { service, dir } = await makeService(t);
  delete service.promptPassphraseCreation;
  service.openPromptSurface = async () => {};
  service.createDatabase = KeyringService.prototype.createDatabase;
  service.settingsPath = path.join(dir, "settings.json");
  // What OsKeyringPrompt.submitResponse sends for the Create and Unlock buttons.
  const answer = () => setImmediate(() => {
    const [promptId] = service.activePrompts.keys();
    service.respondToPrompt({ promptId, action: "allow", duration: "once", passphrase: "test-passphrase" });
  });
  answer();
  const created = await service.handleDbusAction({ action: "create_collection", alias: "", label: "Prompt Test" });
  assert.equal(created.success, true, created.error);
  assert.equal(created.collection_path, "/org/freedesktop/secrets/collection/prompttest");
  const keyring = service.registeredKeyrings.find(k => k.name === "Prompt Test");
  await service.lockDatabase({ path: keyring.path });
  answer();
  const unlocked = await service.handleDbusAction({ action: "unlock", objects: [created.collection_path], prompt: true });
  assert.deepEqual(unlocked.unlocked, [created.collection_path]);
});

test("Box collections isolate identical attributes, persist, lock and delete independently", async t => {
  const { service, dir } = await makeService(t);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  service.boxKeyrings = new Map();
  const create = { action: "create_item", collection: "default", label: "fixture",
    attributes: { app: "test" }, transfer: plainTransfer, secret: plainSecret(SECRET), replace: true };
  const host = await service.handleDbusAction(create);
  const a = await service.boxSecrets(first, create);
  const b = await service.boxSecrets(second, { ...create, secret: plainSecret("other") });
  const read = item => ({ action: "get_secret", collection: "default",
    item_id: item.item_path.split("/").pop(), transfer: plainTransfer });
  assert.equal((await service.boxSecrets(second, read(a))).success, false);
  assert.equal((await service.boxSecrets(first, read(host))).success, false);
  assert.equal((await service.handleDbusAction(read(a))).success, false);
  await assert.rejects(service.boxSecrets("../default", create), /Invalid Box/);
  assert.equal((await service.boxSecrets(first, { action: "create_collection" })).success, false);
  const objects = ["/org/freedesktop/secrets/collection/default"];
  await service.boxSecrets(first, { action: "lock", objects });
  assert.equal((await service.boxSecrets(first, read(a))).success, false);
  assert.equal((await service.boxSecrets(first, create)).success, false);
  assert.equal((await service.boxSecrets(second, read(b))).secret.value_b64, plainSecret("other").value_b64);
  await service.boxSecrets(first, { action: "unlock", objects });
  await service.releaseBoxSecrets(first);
  const restored = await service.boxSecrets(first, read(a));
  assert.equal(restored.secret.value_b64, plainSecret(SECRET).value_b64);
  const folder = path.join(dir, "boxes", first);
  assert.ok(!(await fs.readFile(path.join(folder, "default.db"), "utf8")).includes(SECRET));
  await service.releaseBoxSecrets(first, true);
  await assert.rejects(fs.stat(folder), { code: "ENOENT" });
  assert.equal((await service.boxSecrets(second, read(b))).success, true);
  assert.equal((await service.handleDbusAction(read(host))).success, true);
});
