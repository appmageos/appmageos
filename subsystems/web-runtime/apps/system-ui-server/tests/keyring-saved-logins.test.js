// The service behind Wallet (wallet/docs/usage.md): the default keyring without a passphrase, logins the
// Browser offers, changes that are saved or didn't happen, and the import from another password manager.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import KeyringService from "../src/server/services/KeyringService.js";
import { compareLogins, readLogins } from "../src/server/helpers/login-import.js";
import { linkOlderEntries, linkToSite, loginOrigin, plainAddress } from "../src/server/helpers/saved-login.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { BrowserLoginStore } from "../../browser/src/server/BrowserLoginStore.js";

const SECRET = "synthetic-value-1f7", OTHER = "synthetic-value-9c2";
const conn = id => { const on = {}; return { id, on: (name, fn) => { on[name] = fn; }, fire: name => on[name]?.() }; };

async function keyring(t, items = []) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keyring-logins-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const service = Object.create(KeyringService.prototype), logs = [];
  const record = (...args) => logs.push(args);
  const key = crypto.randomBytes(32), dbPath = path.join(dir, "default.db");
  Object.assign(service, { log: { info: record, warn: record, error: record, debug: record }, emitKeyringsChanged() {}, keyringDir: dir, settingsPath: path.join(dir, "settings.json"),
    activePrompts: new Map(), promptCounter: 1, registeredKeyrings: [{ name: "Default Keyring", path: dbPath, isDefault: true }],
    unlockedDatabases: new Map([[dbPath, { version: 1, items }]]), databaseKeys: new Map([[dbPath, key]]) });
  await fs.writeFile(dbPath, JSON.stringify(service.encryptData({ version: 1, items }, key)));
  const onDisk = async () => service.decryptData(JSON.parse(await fs.readFile(dbPath, "utf8")), key).items;
  return { service, dir, dbPath, key, logs, onDisk, shown: () => service.unlockedDatabases.get(dbPath).items };
}
const scope = { profileId: "default" };
const saved = (id, label, attributes, secret = SECRET) => ({ id, label, secret, attributes, created: 1, modified: 1 });

test("the default keyring opens with its own key; the others tell a wrong passphrase from a missing or damaged file", async t => {
  const { service, dbPath, dir, key } = await keyring(t);
  assert.equal((await service.getDatabases())[0].opensWithoutPassphrase, true);
  await service.lockDatabase({ path: dbPath });
  let opens = false;
  service.keyFile = () => ({ exists: async () => true, read: async () => { if (!opens) throw new Error("not yet"); return key.toString("hex"); } });
  service.scheduleDefaultUnlockRetry = () => {};
  assert.equal((await service.unlockDatabase({ path: dbPath })).code, "KEY_NOT_READY");
  opens = true;
  assert.deepEqual(await service.unlockDatabase({ path: dbPath }), { success: true });

  const work = path.join(dir, "work.db");
  assert.equal((await service.createDatabase({ name: "Work", path: work, passphrase: "one two three" })).success, true);
  assert.equal((await service.getDatabases())[1].opensWithoutPassphrase, undefined);
  assert.equal((await service.createDatabase({ name: "Work", path: work, passphrase: "x" })).code, "FILE_EXISTS");
  await service.lockDatabase({ path: work });
  assert.equal((await service.unlockDatabase({ path: work, passphrase: "wrong" })).code, "WRONG_PASSPHRASE");
  assert.equal((await service.unlockDatabase({ path: path.join(dir, "gone.db"), passphrase: "x" })).code, "FILE_MISSING");
  await fs.writeFile(path.join(dir, "text.db"), "{}");
  assert.equal((await service.unlockDatabase({ path: path.join(dir, "text.db"), passphrase: "x" })).code, "FILE_DAMAGED");
});

test("the default keyring stays in the list, open as it was; another one can be taken off and keeps its file", async t => {
  const { service, dbPath, dir } = await keyring(t);
  const refused = await service.removeDatabase({ path: dbPath });
  assert.equal(refused.success, false);
  assert.equal(refused.code, "DEFAULT_KEYRING");
  assert.equal(service.unlockedDatabases.has(dbPath), true, "a refusal doesn't lock it either");
  assert.deepEqual((await service.getDatabases()).map(item => item.path), [dbPath]);

  const work = path.join(dir, "work.db");
  await service.createDatabase({ name: "Work", path: work, passphrase: "one two three" });
  assert.deepEqual(await service.removeDatabase({ path: work }), { success: true });
  assert.deepEqual((await service.getDatabases()).map(item => item.path), [dbPath]);
  await fs.access(work);
});

test("the unlock prompt of the default keyring is a yes or no", async t => {
  const { service, dbPath } = await keyring(t);
  let asked;
  service.openPromptSurface = async props => { asked = props; };
  service.unlockDatabase = async () => ({ success: true });
  const answer = service.promptUnlock({ name: "Default Keyring", path: dbPath });
  assert.equal(asked.details.opensWithoutPassphrase, true);
  await service.respondToPrompt({ promptId: asked.promptId, action: "allow", duration: "once", passphrase: "" });
  assert.equal(await answer, true);
  const other = service.promptUnlock({ name: "Work", path: "/k/work.db" });
  assert.equal(asked.details.opensWithoutPassphrase, undefined);
  await service.respondToPrompt({ promptId: asked.promptId, action: "allow", duration: "once", passphrase: "" });
  assert.equal(await other, false, "a passphrase keyring still needs one");
});

test("a login added in Wallet is offered by the Browser; a changed address moves it, an empty one takes it out", async t => {
  const { service, dbPath, shown } = await keyring(t);
  const store = new BrowserLoginStore(service);
  const offered = async () => (await store.list(scope)).items.map(({ username, origin }) => `${username} ${origin}`);
  assert.equal((await service.saveCredential({ path: dbPath, item: { label: "Shop", secret: SECRET, attributes: { username: "ada", url: "shop.example" } } })).success, true);
  assert.deepEqual(await offered(), ["ada https://shop.example"]);
  const [{ id }] = shown();
  const edit = attributes => service.saveCredential({ path: dbPath, keepSecret: true, item: { id, label: "Shop", secret: "", attributes: { ...shown()[0].attributes, ...attributes } } });
  await edit({ url: "https://new.example/login" });
  assert.deepEqual(await offered(), ["ada https://new.example"]);
  assert.equal(shown()[0].secret, SECRET);
  await edit({ url: "" });
  assert.deepEqual([await offered(), shown()[0].attributes], [[], { username: "ada" }]);
});

test("a second login for the same name and site is refused, because the Browser would offer neither", async t => {
  const { service, dbPath, shown } = await keyring(t, [saved("b", "Browser's", { kind: "browser-password", origin: "https://shop.example", username: "ada" })]);
  const again = { label: "Mine", secret: OTHER, attributes: { username: "ada", url: "https://shop.example/account" } };
  assert.equal((await service.saveCredential({ path: dbPath, item: again })).code, "LOGIN_EXISTS");
  assert.equal(shown().length, 1);
  assert.equal((await service.saveCredential({ path: dbPath, item: { ...again, attributes: { ...again.attributes, username: "grace" } } })).success, true);
  assert.equal((await new BrowserLoginStore(service).list(scope)).items.length, 2);
});

test("a Browser or Assistant login that is edited for something else keeps its site", () => {
  const byBrowser = { kind: "browser-password", origin: "https://a.example", username: "ada" };
  assert.deepEqual(linkToSite(byBrowser), byBrowser);
  const byAssistant = { type: "website login", site: "a.example", origin: "https://a.example", username: "ada", createdBy: "org.appmage.Agent" };
  assert.deepEqual(linkToSite(byAssistant), byAssistant);
  const moved = linkToSite({ ...byAssistant, url: "https://b.example" });
  assert.deepEqual([moved.origin, moved.site, moved.kind], ["https://b.example", undefined, "browser-password"]);
});

test("addresses: https by default, plain http only on this computer, no name or password kept in them", () => {
  assert.deepEqual(["shop.example", "http://shop.example", "http://localhost:3000", "ada@shop.example", "Home router", "ftp://a.example", ""].map(loginOrigin), ["https://shop.example", "", "http://localhost:3000", "", "", "", ""]);
  assert.equal(plainAddress("https://ada:pw@shop.example/in?token=1#x"), "https://shop.example/in");
});

test("entries Wallet saved before are linked; other programs' items and doubles stay as they are", () => {
  const items = [saved("1", "A", { username: "ada", url: "a.example" }), saved("2", "A again", { username: "ada", url: "a.example" }), saved("3", "Other", { username: "x", url: "b.example", "xdg:schema": "s" }),
    { ...saved("4", "Program", { username: "x", url: "c.example" }), contentType: "text/plain" }, saved("5", "Note", { username: "x" })];
  const linked = linkOlderEntries(items).map(item => item.attributes.origin);
  assert.equal(linked.filter(Boolean).length, 1);
  assert.ok(linked[0] === "https://a.example" || linked[1] === "https://a.example");
  assert.deepEqual(linkOlderEntries(linkOlderEntries(items)), linkOlderEntries(items));
});

test("a change that can't be written didn't happen, in memory or on the disk; two at once are both kept", async t => {
  const { service, dbPath, shown, onDisk } = await keyring(t, [saved("1", "Mail", {})]);
  const write = service.persistDatabase;
  service.persistDatabase = async () => { throw Object.assign(new Error("ENOSPC: /home/ada"), { code: "ENOSPC" }); };
  assert.equal((await service.deleteSecret({ path: dbPath, itemId: "1" })).success, false);
  assert.equal((await service.saveSecret({ path: dbPath, item: { label: "New", secret: OTHER } })).code, "ENOSPC");
  assert.deepEqual([shown().map(item => item.id), (await onDisk()).map(item => item.id)], [["1"], ["1"]]);
  service.persistDatabase = write;
  await Promise.all([service.saveSecret({ path: dbPath, item: { label: "Two", secret: OTHER } }), service.saveSecret({ path: dbPath, item: { label: "Three", secret: OTHER } }), service.deleteSecret({ path: dbPath, itemId: "1" })]);
  assert.deepEqual([shown().map(item => item.label), (await onDisk()).map(item => item.label)], [["Two", "Three"], ["Two", "Three"]]);
});

test("a passphrase keyring whose disk is gone is not written again without its salt", async t => {
  const { service, dir } = await keyring(t);
  const work = path.join(dir, "work.db");
  await service.createDatabase({ name: "Work", path: work, passphrase: "one two three" });
  await fs.rename(work, `${work}.away`);
  assert.equal((await service.saveSecret({ path: work, item: { label: "X", secret: SECRET } })).code, "FILE_MISSING");
  await assert.rejects(fs.access(work));
  await fs.rename(`${work}.away`, work);
  assert.equal((await service.saveSecret({ path: work, item: { label: "X", secret: SECRET } })).success, true);
  await service.lockDatabase({ path: work });
  assert.equal((await service.unlockDatabase({ path: work, passphrase: "one two three" })).success, true);
});

test("the exports of the usual programs are read", () => {
  const read = text => { const { logins, withoutPassword, leftOut } = readLogins(text); return [logins.map(item => [item.label, item.username, item.url, item.secret].join("|")), withoutPassword, leftOut]; };
  assert.deepEqual(read("name,url,username,password,note\nShop,https://shop.example/in?x=1,ada,\"p,\"\"q\"\"\nr\",hint\n"), [["Shop|ada|https://shop.example/in|p,\"q\"\nr"], 0, 1], "Chrome, Edge");
  assert.deepEqual(read('"url","username","password","httpRealm","formActionOrigin","guid"\r\n"https://shop.example","ada","pw","","",""\r\n'), [["shop.example|ada|https://shop.example|pw"], 0, 0], "Firefox");
  assert.deepEqual(read("folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n,,login,Shop,,,0,\"androidapp://x,https://shop.example\",ada,pw,otp\n,,note,Safe,secret text,,0,,,,\n"), [["Shop|ada|https://shop.example|pw"], 1, 2], "Bitwarden");
  assert.deepEqual(read('"Group","Title","Username","Password","URL","Notes","TOTP"\n"Root","Shop","ada","pw","https://shop.example","",""\n'), [["Shop|ada|https://shop.example|pw"], 0, 0], "KeePassXC");
  assert.deepEqual(read("Title;URL;Username;Password;Notes;OTPAuth\nShop;https://shop.example;ada;pw;;\n"), [["Shop|ada|https://shop.example|pw"], 0, 0], "semicolons");
  assert.deepEqual(read("type,name,url,email,username,password,note\nlogin,Shop,https://shop.example,ada@mail.example,,pw,\n"), [["Shop|ada@mail.example|https://shop.example|pw"], 0, 0], "Proton Pass");
  assert.throws(() => readLogins("a,b\n1,2\n"), { code: "IMPORT_NOT_PASSWORDS" });
  assert.throws(() => readLogins("url,password\nhttps://a.example,\"cut"), { code: "IMPORT_FILE_DAMAGED" });
});

const FILE = `name,url,username,password,note
New,https://new.example/,ada,${SECRET},
Same,https://same.example/,ada,${SECRET},
Different,https://different.example/,ada,${OTHER},remember
New again,https://new.example/other,ada,${OTHER},
`;
const HAVE = () => [saved("s", "Same", { kind: "browser-password", origin: "https://same.example", username: "ada" }), saved("d", "Different", { kind: "browser-password", origin: "https://different.example", username: "ada" })];

test("import: read once, only counts come back, and saved in one write after the person's yes", async t => {
  const { service, dbPath, dir, logs, shown, onDisk } = await keyring(t, HAVE()), socket = conn("a");
  const file = path.join(dir, "passwords.csv");
  await fs.writeFile(file, FILE);
  const read = await service.readLoginImport({ path: dbPath, file, windowId: "w" }, { socket });
  assert.deepEqual({ ...read, importId: "" }, { ok: true, importId: "", fresh: 2, different: 1, same: 1, withoutPassword: 0, leftOut: 1 });
  assert.equal(shown().length, 2, "nothing is saved yet");
  await fs.rm(file); // the file isn't needed again
  assert.equal((await service.finishLoginImport({ importId: read.importId, windowId: "other" }, { socket })).code, "IMPORT_GONE");
  assert.equal((await service.finishLoginImport({ importId: read.importId, windowId: "w" }, { socket: conn("b") })).code, "IMPORT_GONE");
  const done = await service.finishLoginImport({ importId: read.importId, windowId: "w", replace: true }, { socket });
  assert.deepEqual(done, { ok: true, added: 2, replaced: 1, kept: 0, same: 1 });
  assert.equal(service.loginImports.size, 0);
  assert.deepEqual((await onDisk()).map(item => [item.label, item.secret]), [["Same", SECRET], ["Different", OTHER], ["New", SECRET], ["New again (2)", OTHER]], "the second password for one login is kept too");
  assert.deepEqual((await new BrowserLoginStore(service).list(scope)).items.map(item => item.origin).sort(), ["https://different.example", "https://new.example", "https://same.example"]);
  const told = JSON.stringify([logs, read, done]);
  for (const value of [SECRET, OTHER, "remember", "new.example", "ada", file]) assert.ok(!told.includes(value), value);
  await fs.writeFile(file, FILE);
  const again = await service.readLoginImport({ path: dbPath, file, windowId: "w" }, { socket });
  assert.deepEqual([again.fresh, again.different, again.same], [0, 0, 4], "the same file once more adds nothing");
});

test("import: the saved password stays unless the person says otherwise, and a failed write can be tried again", async t => {
  const { service, dbPath, dir, shown } = await keyring(t, HAVE()), socket = conn("a"), file = path.join(dir, "p.csv");
  await fs.writeFile(file, FILE);
  const { importId } = await service.readLoginImport({ path: dbPath, file, windowId: "w" }, { socket });
  const write = service.persistDatabase;
  service.persistDatabase = async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
  assert.deepEqual(await service.finishLoginImport({ importId, windowId: "w" }, { socket }), { ok: false, code: "IMPORT_NOT_SAVED" });
  assert.equal(shown().length, 2);
  service.persistDatabase = write;
  assert.deepEqual(await service.finishLoginImport({ importId, windowId: "w" }, { socket }), { ok: true, added: 2, replaced: 0, kept: 1, same: 1 });
  assert.equal(shown().find(item => item.id === "d").secret, SECRET);
});

test("import: what was read is forgotten on a lock, a closed window, Cancel, a new file and after five minutes", async t => {
  const { service, dbPath, dir } = await keyring(t), file = path.join(dir, "p.csv");
  await fs.writeFile(file, FILE);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ends = {
    lock: () => service.endRevealGrants("session-lock"),
    closed: ({ socket }) => socket.fire("disconnect"),
    cancel: ({ importId, socket }) => service.cancelLoginImport({ importId, windowId: "w" }, { socket }),
    another: ({ socket }) => service.readLoginImport({ path: dbPath, file, windowId: "w" }, { socket }),
    late: () => t.mock.timers.tick(KeyringService.IMPORT_HOLD_MS)
  };
  for (const [name, end] of Object.entries(ends)) {
    const socket = conn(name), { importId } = await service.readLoginImport({ path: dbPath, file, windowId: "w" }, { socket });
    const { logins } = service.loginImports.get(importId);
    assert.ok(logins.length);
    await end({ importId, socket });
    assert.equal(logins.length, 0, name);
    assert.equal((await service.finishLoginImport({ importId, windowId: "w" }, { socket })).code, "IMPORT_GONE", name);
  }
});

test("import: refused for the Assistant, for a locked keyring and for files that aren't one", async t => {
  const { service, dbPath, dir } = await keyring(t), socket = conn("a"), file = path.join(dir, "p.csv");
  await fs.writeFile(file, FILE);
  await assert.rejects(runAsAgent(() => service.readLoginImport({ path: dbPath, file, windowId: "w" }, { socket })), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => service.finishLoginImport({ importId: "x", windowId: "w" }, { socket })), { code: "HUMAN_ONLY" });
  const code = async (name, text) => { if (text !== undefined) await fs.writeFile(path.join(dir, name), text); return (await service.readLoginImport({ path: dbPath, file: path.join(dir, name), windowId: "w" }, { socket })).code; };
  assert.equal(await code("gone.csv"), "IMPORT_FILE_UNREADABLE");
  assert.equal(await code("."), "IMPORT_NOT_PASSWORDS");
  assert.equal(await code("picture.csv", Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00])), "IMPORT_NOT_PASSWORDS");
  assert.equal(await code("empty.csv", "url,username,password\n"), "IMPORT_EMPTY");
  assert.equal(await code("wide.csv", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(FILE, "utf16le")])), undefined);
  await service.lockDatabase({ path: dbPath });
  assert.equal(await code("p.csv"), "LOCKED");
});

test("only the person moves a login to another site: the Assistant is refused in the service too", async t => {
  const { service, dbPath, shown } = await keyring(t, [saved("b", "Bank", { kind: "browser-password", origin: "https://bank.example", username: "ada" })]);
  const move = { path: dbPath, keepSecret: true, item: { id: "b", label: "Bank", secret: "", attributes: { username: "ada", url: "https://other.example" } } };
  await assert.rejects(runAsAgent(() => service.saveCredential(move)), { code: "HUMAN_ONLY" });
  await assert.rejects(service.saveCredential(move, { actor: "assistant" }), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => service.respondToPrompt({ promptId: "p", action: "allow", duration: "once" })), { code: "HUMAN_ONLY" });
  assert.equal(shown()[0].attributes.origin, "https://bank.example");
});

test("a default keyring that is in the list without its mark gets it back at the start, and nothing else changes", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "keyring-start-")), before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = home;
  t.after(async () => { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; await fs.rm(home, { recursive: true, force: true }); });
  const start = async () => {
    const service = Object.create(KeyringService.prototype);
    Object.assign(service, { log: { info() {}, warn() {}, error() {}, debug() {} }, identity: { getCurrentUser: () => null }, initializeDefault: async () => {} });
    await service.setupKeyrings();
    return service;
  };
  const { settingsPath, keyringDir } = await start();
  const main = path.join(keyringDir, "default.db"), work = { name: "Work", path: "/elsewhere/work.db", isDefault: false };
  await fs.writeFile(settingsPath, JSON.stringify({ keyrings: [work, { name: "Mine", path: main, isDefault: false }] }));
  assert.deepEqual((await start()).registeredKeyrings, [work, { name: "Mine", path: main, isDefault: true }]);
  assert.deepEqual(JSON.parse(await fs.readFile(settingsPath, "utf8")).keyrings[1].isDefault, true);
});

test("a lock while a keyring is being opened with its passphrase stays a lock", async t => {
  const { service, dir } = await keyring(t), work = path.join(dir, "work.db");
  await service.createDatabase({ name: "Work", path: work, passphrase: "one two three" });
  await service.lockDatabase({ path: work });
  let release;
  service.itemChanges = new Map([[work, new Promise(resolve => { release = resolve; })]]); // a change still being written
  const opening = service.unlockDatabase({ path: work, passphrase: "one two three" });
  await new Promise(resolve => setTimeout(resolve, 20));
  await service.lockDatabase({ path: work });
  release();
  assert.equal((await opening).code, "LOCKED");
  assert.equal(service.unlockedDatabases.has(work), false);
  service.itemChanges.clear();
  assert.equal((await service.unlockDatabase({ path: work, passphrase: "one two three" })).success, true);
});

test("a keyring locked and opened while a change is being written keeps that change", async t => {
  const { service, dir, dbPath, key, onDisk } = await keyring(t);
  service.keyFile = () => ({ exists: async () => true, read: async () => key.toString("hex") });
  const work = path.join(dir, "work.db");
  await service.createDatabase({ name: "Work", path: work, passphrase: "one two three" });
  for (const [file, passphrase] of [[dbPath], [work, "one two three"]]) {
    const write = service.persistDatabase;
    let release, begun;
    const held = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { begun = resolve; });
    service.persistDatabase = async function slow(...args) {
      const [, db] = args, keyNow = this.databaseKeys.get(file), old = JSON.parse(await fs.readFile(file, "utf8"));
      begun(); await held;
      await fs.writeFile(file, JSON.stringify({ ...this.encryptData(db, keyNow), ...(old.salt ? { salt: old.salt } : {}) }));
    };
    const first = service.saveSecret({ path: file, item: { label: "One", secret: SECRET } });
    await started;
    await service.lockDatabase({ path: file });
    const opened = service.unlockDatabase({ path: file, passphrase });
    await new Promise(resolve => setTimeout(resolve, 60));
    release();
    assert.deepEqual([(await first).success, (await opened).success], [true, true]);
    service.persistDatabase = write;
    assert.equal((await service.saveSecret({ path: file, item: { label: "Two", secret: SECRET } })).success, true);
    assert.deepEqual(service.unlockedDatabases.get(file).items.map(item => item.label), ["One", "Two"]);
  }
  assert.deepEqual((await onDisk()).map(item => item.label), ["One", "Two"]);
});

test("import: one that ended while it waited for another change says so, and is no success", async t => {
  const { service, dbPath, dir, shown } = await keyring(t), socket = conn("a"), file = path.join(dir, "p.csv");
  await fs.writeFile(file, FILE);
  const { importId } = await service.readLoginImport({ path: dbPath, file, windowId: "w" }, { socket });
  const other = service.saveSecret({ path: dbPath, item: { label: "Other", secret: OTHER } });
  const done = service.finishLoginImport({ importId, windowId: "w" }, { socket });
  service.endRevealGrants("session-lock");
  assert.deepEqual([(await other).success, await done], [true, { ok: false, code: "IMPORT_GONE" }]);
  assert.deepEqual(shown().map(item => item.label), ["Other"]);
});

test("the same login saved twice at once is saved once", async t => {
  const { service, dbPath, shown } = await keyring(t);
  const save = () => service.saveCredential({ path: dbPath, item: { label: "Shop", secret: SECRET, attributes: { username: "ada", url: "shop.example" } } });
  assert.deepEqual((await Promise.all([save(), save()])).map(result => result.code), [undefined, "LOGIN_EXISTS"]);
  assert.equal(shown().length, 1);
});

test("another program's item: a new title changes nothing the program looks for; a new address links it", async t => {
  const attributes = { url: "https://git.example", "xdg:schema": "s" };
  const { service, dbPath, shown } = await keyring(t, [{ ...saved("g", "Git", attributes), contentType: "text/utf8" }]);
  const edit = (label, more = {}) => service.saveCredential({ path: dbPath, keepSecret: true, item: { id: "g", label, secret: "", attributes: { ...attributes, ...more } } });
  await edit("My Git");
  assert.deepEqual([shown()[0].label, shown()[0].attributes, shown()[0].contentType], ["My Git", attributes, "text/utf8"]);
  await edit("My Git", { url: "https://code.example" });
  assert.deepEqual([shown()[0].attributes.origin, shown()[0].contentType], ["https://code.example", "text/utf8"]);
});

test("a program that sets the value of an item deleted meanwhile is told", async t => {
  const { service, dbPath } = await keyring(t, [saved("1", "Mail", {})]);
  service.decodeIncomingSecret = () => OTHER;
  const gone = service.deleteSecret({ path: dbPath, itemId: "1" });
  const set = service.handleDbusAction({ action: "set_secret", collection: "default", item_id: "1", secret: {} });
  assert.deepEqual([(await gone).success, (await set).success], [true, false]);
});

test("a large import is compared without holding up the session", () => {
  const logins = Array.from({ length: 20000 }, (_, at) => ({ label: `L${at}`, username: "ada", url: `https://s${at}.example`, secret: SECRET }));
  const items = logins.map((login, at) => saved(`i${at}`, login.label, linkToSite({ username: "ada", url: login.url }), at % 2 ? SECRET : OTHER));
  const began = performance.now(), { fresh, different, same } = compareLogins(logins, items);
  assert.deepEqual([fresh.length, different.length, same], [0, 10000, 10000]);
  assert.ok(performance.now() - began < 3000);
});
