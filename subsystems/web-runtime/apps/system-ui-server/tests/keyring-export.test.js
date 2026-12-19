// The default keyring's key is sealed for one installation, so a home backup restored on
// another computer (or after a reinstall) cannot open it. Wallet's Export Keyring writes a copy
// locked with a passphrase the person chooses; Open Keyring opens it anywhere. Human-only, after
// the person's own login password (the reveal grant), never over an existing file, only in the home.
// On the old code there was no export: a backup was the only copy, and it opens only where it was sealed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import KeyringService from "../src/server/services/KeyringService.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

const DB = "/k/default.db";
const SECRET = "export-me-secret";

function service() {
  const s = Object.create(KeyringService.prototype);
  Object.assign(s, {
    unlockedDatabases: new Map([[DB, { version: 1, items: [{ id: "c1", label: "Mail", secret: SECRET, attributes: { username: "ada" } }] }]]),
    databaseKeys: new Map(),
    registeredKeyrings: [{ name: "Default", path: DB, isDefault: true }],
    appServer: { io: { emit() {} } },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    passwordCheck: async (pw) => pw === "login",
    emitKeyringsChanged() {},
  });
  return s;
}
const socket = { id: "conn-1", on() {} };
const W = "w1";

async function granted(s) {
  const r = await s.confirmOwnPassword({ password: "login", windowId: W }, { socket });
  assert.equal(r.ok, true);
  return r.grant;
}

test("export writes a passphrase file that Open Keyring unlocks, with the same items", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "keyring-export-"));
  const realHome = os.homedir;
  os.homedir = () => home;
  try {
    const s = service();
    const grant = await granted(s);
    const destination = path.join(home, "Documents", "default.keyring.json");
    const out = await s.exportDatabase({ path: DB, destination, passphrase: "correct horse battery", grant, windowId: W }, { socket });
    assert.deepEqual(out, { ok: true, path: destination, count: 1 });
    const raw = fs.readFileSync(destination, "utf8");
    assert.ok(!raw.includes(SECRET), "the file is encrypted");
    assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
    // Another computer: a fresh service opens it with the passphrase.
    const other = service();
    other.unlockedDatabases = new Map();
    other.registeredKeyrings = [];
    other.settingsPath = path.join(home, "other-settings.json");
    assert.equal((await other.addDatabase({ name: "Moved", path: destination })).success, true);
    assert.equal((await other.unlockDatabase({ path: destination, passphrase: "correct horse battery" })).success, true);
    assert.equal(other.unlockedDatabases.get(destination).items[0].secret, SECRET);
    // Never over an existing file, never outside the home.
    assert.equal((await s.exportDatabase({ path: DB, destination, passphrase: "correct horse battery", grant, windowId: W }, { socket })).code, "EXISTS");
    assert.equal((await s.exportDatabase({ path: DB, destination: "/tmp/x.json", passphrase: "correct horse battery", grant, windowId: W }, { socket })).code, "OUTSIDE_HOME");
    assert.equal((await s.exportDatabase({ path: DB, destination: path.join(home, "y.json"), passphrase: "short", grant, windowId: W }, { socket })).code, "PASSPHRASE_TOO_SHORT");
  } finally {
    os.homedir = realHome;
  }
});

test("export needs the person's login password and is refused to the Assistant", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "keyring-export-"));
  const s = service();
  const realHome = os.homedir;
  os.homedir = () => home;
  try {
    const args = { path: DB, destination: path.join(home, "a.json"), passphrase: "correct horse battery", windowId: W };
    assert.equal((await s.exportDatabase({ ...args, grant: "made-up" }, { socket })).code, "REAUTH_REQUIRED");
    const grant = await granted(s);
    await assert.rejects(() => runAsAgent(() => s.exportDatabase({ ...args, grant }, { socket })));
    assert.equal(fs.existsSync(args.destination), false);
  } finally {
    os.homedir = realHome;
  }
});
