// The default keyring key is sealed with systemd-creds, and one decrypt takes
// about 2 s on a TPM. UserAccountService.getCredentials used to restart the
// keyring (and so decrypt the key) on every call: nine accounts took ~18 s,
// past the 4 s start budget, and every service that waits on accounts (the
// Assistant, Voip, Mail, Contacts, WhatsApp, Calendar) never started. The key
// must be opened once per session, shared by concurrent callers, and opened
// again only after a lock.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import KeyringService from "../src/server/services/KeyringService.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { SealedKeyFile } from "../src/server/helpers/sealed-key-file.js";

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const MARK = "fake-sealed:";
const ACCOUNTS = 9;

function fakeCreds({ sealedElsewhere = false, delayMs = 20 } = {}) {
  const counts = { encrypt: 0, decrypt: 0 };
  const run = async (args, input) => {
    counts[args[0]] += 1;
    await new Promise(done => setTimeout(done, delayMs)); // a slow TPM, so callers overlap
    if (args[0] === "encrypt") return Buffer.from(MARK + Buffer.from(input).toString("base64"));
    if (sealedElsewhere) throw Object.assign(new Error("Command failed"), { stderrText: "Decryption failed (incorrect key?)" });
    return Buffer.from(Buffer.from(input).toString("utf8").slice(MARK.length), "base64");
  };
  return { run, counts };
}

function keyringService(configHome, creds) {
  const service = Object.create(KeyringService.prototype);
  service.log = quietLog;
  service.unlockedDatabases = new Map();
  service.databaseKeys = new Map();
  service.registeredKeyrings = [];
  service.emitKeyringsChanged = () => {};
  service.keyFile = keyPath => new SealedKeyFile(keyPath, { run: creds.run, log: quietLog, delays: [] });
  return service;
}

/** A session whose keyring already holds nine accounts' credentials, as after a reboot. */
async function session(t, options = {}) {
  const configHome = await fs.mkdtemp(path.join(os.tmpdir(), "keyring-once-"));
  t.after(() => fs.rm(configHome, { recursive: true, force: true }));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  t.after(() => { process.env.XDG_CONFIG_HOME = previous; });

  const seeding = keyringService(configHome, fakeCreds());
  await seeding.initKeyrings();
  const dbPath = path.join(seeding.keyringDir, "default.db");
  for (let i = 0; i < ACCOUNTS; i++) {
    await seeding.saveSecret({ path: dbPath, item: { id: `account_acc${i}`, label: `a${i}`, secret: JSON.stringify({ token: `t${i}` }) } });
  }

  const creds = fakeCreds(options);
  const keyring = keyringService(configHome, creds);
  const accounts = Object.create(UserAccountService.prototype);
  accounts.log = quietLog;
  accounts._accounts = new Map(Array.from({ length: ACCOUNTS }, (_, i) => [`acc${i}`, { id: `acc${i}` }]));
  accounts._credentialsStore = new Map();
  accounts.keyringService = keyring;
  return { keyring, accounts, creds, dbPath };
}

const everyAccount = accounts => Promise.all(
  Array.from({ length: ACCOUNTS * 3 }, (_, i) => accounts.getCredentials(`acc${i % ACCOUNTS}`)));

test("many concurrent getCredentials calls open the sealed key exactly once", async t => {
  const { accounts, creds } = await session(t);
  const results = await everyAccount(accounts);
  assert.equal(creds.counts.decrypt, 1, "one systemd-creds decrypt per session");
  assert.deepEqual(results.slice(0, ACCOUNTS).map(r => r?.token), Array.from({ length: ACCOUNTS }, (_, i) => `t${i}`));

  // Later calls that miss the in-memory cache still do not decrypt again.
  accounts._credentialsStore.clear();
  await everyAccount(accounts);
  assert.equal(creds.counts.decrypt, 1);
});

test("a lock clears the key; the next callers open it once more, together", async t => {
  const { keyring, accounts, creds, dbPath } = await session(t);
  await everyAccount(accounts);
  await keyring.lockDatabase({ path: dbPath });
  assert.equal(keyring.unlockedDatabases.has(dbPath), false);
  assert.equal(keyring.databaseKeys.has(dbPath), false);
  accounts._credentialsStore.clear();
  await everyAccount(accounts);
  assert.equal(creds.counts.decrypt, 2);
});

test("a lock while the key is being opened is not undone by that open", async t => {
  const { keyring, creds, dbPath } = await session(t);
  const starting = keyring.initKeyrings();
  await new Promise(done => setTimeout(done, 5));
  await keyring.lockDatabase({ path: dbPath });
  await starting;
  assert.equal(creds.counts.decrypt, 1);
  assert.equal(keyring.unlockedDatabases.has(dbPath), false, "stays locked");
  assert.equal(keyring.databaseKeys.has(dbPath), false);
});

test("pressing Unlock on the default keyring opens the sealed key", async t => {
  const { keyring, dbPath } = await session(t);
  await keyring.initKeyrings();
  await keyring.lockDatabase({ path: dbPath });
  assert.deepEqual(await keyring.unlockDatabase({ path: dbPath }), { success: true });
  assert.ok(keyring.unlockedDatabases.has(dbPath));
});

test("a key sealed on another computer is tried once, not on every call", async t => {
  const { keyring, accounts, creds } = await session(t, { sealedElsewhere: true });
  const results = await everyAccount(accounts);
  assert.ok(results.every(r => r === null));
  assert.equal(creds.counts.decrypt, 1);
  assert.equal(keyring.defaultUnavailable, true);
});

test("a start with no user yet can be tried again", async () => {
  const service = keyringService("/nonexistent", fakeCreds());
  let runs = 0;
  service.setupKeyrings = async () => { runs += 1; if (runs > 1) service.keyringDir = "/k"; };
  await service.initKeyrings();
  await service.initKeyrings();
  await service.initKeyrings();
  assert.equal(runs, 2);
});

test("the key itself is never written in plain text", async t => {
  const { keyring } = await session(t);
  await keyring.initKeyrings();
  const files = await fs.readdir(keyring.keyringDir);
  assert.ok(files.includes("default.key.cred"));
  assert.ok(!files.includes("default.key"));
});
