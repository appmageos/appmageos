// The keyring key must never sit as plain text beside default.db: copying the
// folder (backup, home sync, disk image) would hand over both. It is sealed
// with systemd-creds for this user on this machine. A fake credential runner
// stands in for systemd-creds here; A test VM verified the real one unprivileged.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import KeyringService from "../src/server/services/KeyringService.js";
import { SealedKeyFile } from "../src/server/helpers/sealed-key-file.js";

const quietLog = { info() {}, warn() {}, error() {} };
const MARK = "fake-sealed:";

function fakeCreds({ available = true } = {}) {
  const calls = [];
  const run = async (args, input) => {
    calls.push(args[0]);
    assert.ok(args.includes("--user"), "credentials must be user-scoped");
    if (!available) throw new Error("No TPM2 and no persistent host key");
    if (args[0] === "encrypt") return Buffer.from(MARK + Buffer.from(input).toString("base64"));
    const text = Buffer.from(input).toString("utf8");
    if (!text.startsWith(MARK)) throw Object.assign(new Error("Command failed"), { stderrText: "Decryption failed (incorrect key?)" });
    return Buffer.from(text.slice(MARK.length), "base64");
  };
  return { run, calls };
}

async function fixture(t, creds = fakeCreds()) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keyring-sealed-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const service = Object.create(KeyringService.prototype);
  service.log = quietLog;
  service.keyringDir = dir;
  service.unlockedDatabases = new Map();
  service.databaseKeys = new Map();
  service.keyFile = keyPath => new SealedKeyFile(keyPath, { run: creds.run, log: quietLog, delays: [] });
  const dbPath = path.join(dir, "default.db");
  service.registeredKeyrings = [{ name: "Default Keyring", path: dbPath, isDefault: true }];
  return { dir, dbPath, keyPath: path.join(dir, "default.key"), service, creds };
}

const exists = file => fs.access(file).then(() => true, () => false);

test("a new keyring stores its key only in sealed form and still unlocks", async t => {
  const { keyPath, dbPath, service } = await fixture(t);
  await service.initializeDefault(dbPath, keyPath);
  assert.equal(await exists(keyPath), false, "no plaintext key beside the database");
  const sealed = await fs.readFile(`${keyPath}.cred`, "utf8");
  assert.ok(sealed.startsWith(MARK));
  assert.equal((await fs.stat(`${keyPath}.cred`)).mode & 0o777, 0o600);
  assert.ok(service.unlockedDatabases.has(dbPath));
});

test("an existing plaintext key is sealed, verified, then removed without losing secrets", async t => {
  const { keyPath, dbPath, service } = await fixture(t);
  const hex = crypto.randomBytes(32).toString("hex");
  const data = { version: 1, items: [{ id: "a", secret: "s3cret" }] };
  await fs.writeFile(keyPath, `${hex}\n`, { mode: 0o600 });
  await fs.writeFile(dbPath, JSON.stringify(service.encryptData(data, Buffer.from(hex, "hex"))), { mode: 0o600 });
  await service.initializeDefault(dbPath, keyPath);
  assert.equal(await exists(keyPath), false);
  assert.deepEqual(service.unlockedDatabases.get(dbPath), data);
  // A second start reads only the sealed key.
  service.unlockedDatabases.clear();
  await service.autoUnlockDefault();
  assert.deepEqual(service.unlockedDatabases.get(dbPath), data);
});

test("without a credential key the keyring keeps a private plaintext key and works", async t => {
  const { keyPath, dbPath, service } = await fixture(t, fakeCreds({ available: false }));
  await service.initializeDefault(dbPath, keyPath);
  assert.match((await fs.readFile(keyPath, "utf8")).trim(), /^[0-9a-f]{64}$/);
  assert.equal(await exists(`${keyPath}.cred`), false);
  assert.ok(service.unlockedDatabases.has(dbPath));
});

test("a plaintext copy left by an interrupted migration is removed only if identical", async t => {
  const { keyPath, creds } = await fixture(t);
  const file = new SealedKeyFile(keyPath, { run: creds.run, log: quietLog, delays: [] });
  const hex = crypto.randomBytes(32).toString("hex");
  assert.equal(await file.write(hex), true);
  await fs.writeFile(keyPath, hex, { mode: 0o600 });
  assert.equal(await file.read(), hex);
  assert.equal(await exists(keyPath), false);
  const other = crypto.randomBytes(32).toString("hex");
  await fs.writeFile(keyPath, other, { mode: 0o600 });
  assert.equal(await file.read(), hex);
  assert.equal(await exists(keyPath), true, "a different key is never deleted");
});

test("a key sealed for another user or machine is refused, not guessed", async t => {
  const { keyPath, creds } = await fixture(t);
  await fs.writeFile(`${keyPath}.cred`, "not-ours", { mode: 0o600 });
  await assert.rejects(new SealedKeyFile(keyPath, { run: creds.run, log: quietLog, delays: [] }).read());
});

test("a keyring sealed elsewhere is reported, and a new one starts without deleting it", async t => {
  const { dir, keyPath, dbPath, service } = await fixture(t);
  await fs.writeFile(`${keyPath}.cred`, "sealed-on-another-computer", { mode: 0o600 });
  await fs.writeFile(dbPath, JSON.stringify({ version: 1, iv: "00", tag: "00", ciphertext: "00" }), { mode: 0o600 });
  await service.initializeDefault(dbPath, keyPath);
  const [before] = await service.getDatabases();
  assert.equal(before.unavailableHere, true, "Wallet is told why, not just 'locked'");
  await assert.rejects(service.resetUnavailableDefault({ actor: "assistant" }));
  const result = await service.resetUnavailableDefault();
  assert.equal(result.success, true);
  const kept = (await fs.readdir(dir)).filter(name => name.includes(".not-opened-"));
  assert.equal(kept.length, 2, "old database and sealed key are kept");
  const [after] = await service.getDatabases();
  assert.equal(after.unavailableHere, undefined);
  assert.equal(after.locked, false);
  assert.deepEqual((await service.resetUnavailableDefault()).code, "NOT_UNAVAILABLE");
});

test("a credential service that is not answering yet is retried, never offered as a reset", async t => {
  let down = true;
  const creds = fakeCreds();
  const flaky = async (args, input) => {
    if (args[0] === "decrypt" && down) throw Object.assign(new Error("Command failed"), { stderrText: "Failed to connect to io.systemd.Credentials: Connection refused" });
    return creds.run(args, input);
  };
  const { keyPath, dbPath, service } = await fixture(t, { run: flaky });
  down = false;
  await service.initializeDefault(dbPath, keyPath);   // seals a fresh key
  service.unlockedDatabases.clear();
  down = true;
  const retries = [];
  service.scheduleDefaultUnlockRetry = () => retries.push(true);
  await service.autoUnlockDefault();
  const [entry] = await service.getDatabases();
  assert.equal(entry.unavailableHere, undefined, "a timeout is not 'sealed elsewhere'");
  assert.equal(retries.length, 1);
  down = false;
  await service.autoUnlockDefault();
  assert.ok(service.unlockedDatabases.has(dbPath));
});

test("a credential program that ends before it reads its input is a failure of that call, not of the session", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keyring-creds-")), before = process.env.PATH;
  t.after(() => { process.env.PATH = before; return fs.rm(dir, { recursive: true, force: true }); });
  await fs.writeFile(path.join(dir, "systemd-creds"), "#!/bin/sh\nexec 0<&-\nexit 1\n", { mode: 0o755 });
  process.env.PATH = `${dir}:${before}`;
  const uncaught = [], note = error => uncaught.push(error.code);
  process.on("uncaughtException", note);
  t.after(() => process.off("uncaughtException", note));
  const key = new SealedKeyFile(path.join(dir, "k"), { log: quietLog, delays: [] });
  await assert.rejects(key.run(["encrypt"], Buffer.alloc(300_000)));
  await new Promise(done => setTimeout(done, 50));
  assert.deepEqual(uncaught, []);
});
