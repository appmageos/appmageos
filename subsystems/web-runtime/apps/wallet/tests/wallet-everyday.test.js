// docs/usage.md in the window: unlocking, failures that are told, adding and importing logins, the keyboard.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MiniDocument, MiniElement } from "../../installer/tests/helpers/mini-dom.js";
import { allProblemWords, problemWords } from "../src/client/WalletWords.js";
import { WalletImportDialog } from "../src/client/components/WalletImportDialog.js";
import { walletComponent } from "./helpers/wallet-component-fixture.js";

MiniElement.prototype.appendChild ??= function appendChild(child) { this.append(child); return child; };
const VALUE = "typed-value-77", FILE = "/home/ada/Downloads/passwords.csv";
const soon = async () => { for (let at = 0; at < 6; at += 1) await new Promise(resolve => setImmediate(resolve)); };

function shown(t, { locked = false, answers = {} } = {}) {
  const app = walletComponent(), had = Object.getOwnPropertyDescriptor(globalThis, "document"), doc = new MiniDocument();
  globalThis.document = doc;
  t.after(() => { app.destroyed = true; clearTimeout(app._onScreenRefresh); if (had) Object.defineProperty(globalThis, "document", had); else delete globalThis.document; });
  const calls = [], alerts = [], keyrings = [{ name: "Default Keyring", path: "/k/default.db", isDefault: true, opensWithoutPassphrase: true, locked }, { name: "Work", path: "/k/work.db", isDefault: false, locked: true }];
  const part = name => { const made = doc.createElement("div"); made.className = name; doc.body.append(made); return made; };
  Object.assign(app, {
    keyringDir: "/k", log: { info() {}, warn() {}, error() {}, debug() {} }, titlebar: { sync() {} },
    t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_all, name) => values[name]),
    el: (tag, className = "") => { const made = doc.createElement(tag); made.className = className; return made; },
    sidebarEl: part("side"), mainEl: part("main"), modalContainer: part("modals"),
    alertDialog: async text => { alerts.push(text); }, destructiveDialog: async () => true, confirmDialog: async () => true,
    showFileSelector: async () => FILE,
    rpc: async (method, input = {}) => {
      calls.push([method, input]);
      const name = method.split(".")[1], answer = answers[name];
      if (answer !== undefined) return typeof answer === "function" ? answer(input) : answer;
      if (name === "getDatabases") return keyrings.map(item => ({ ...item }));
      if (name === "getSecrets") return { success: true, items: [{ id: "c1", label: "Shop", hasSecret: true, attributes: { kind: "browser-password", origin: "https://shop.example", username: "ada" } }] };
      if (name === "unlockDatabase") { keyrings[0].locked = false; return { success: true }; }
      return { success: true };
    }
  });
  app.initializeCapabilities(); app.markCapabilitiesReady();
  const all = selector => doc.body.querySelectorAll(selector), one = selector => doc.body.querySelector(selector);
  return { app, doc, calls, alerts, keyrings, all, one, text: () => doc.body.textContent, sent: name => calls.filter(([method]) => method === `KeyringRpc.${name}`).map(([, input]) => input), load: () => app.loadDatabases() };
}

test("the locked default keyring asks for no passphrase; a keyring with one still does", async t => {
  const { app, one, text, sent, load } = shown(t, { locked: true });
  await load();
  assert.equal(one("input[type=password]"), null);
  assert.match(text(), /has no passphrase/u);
  assert.ok(one(".btn-unlock-default").closest("[data-human-only]"));
  assert.equal(app.model.renderedPrompt().unlock, true);
  one(".btn-unlock-default").click(); await soon();
  assert.deepEqual(sent("unlockDatabase"), [{ path: "/k/default.db" }]);
  assert.match(text(), /Shop/u);
  await app.model.selectDatabase({ path: "/k/work.db" });
  assert.ok(one(".unlock-passphrase"));
});

test("a wrong passphrase, a missing file and a keyring that can't be opened are different sentences", async t => {
  let answer = { success: false, code: "WRONG_PASSPHRASE", error: "Incorrect passphrase" };
  const { app, one, load } = shown(t, { answers: { unlockDatabase: () => answer } });
  await load(); await app.model.selectDatabase({ path: "/k/work.db" });
  const told = async () => { one(".btn-unlock-db").click(); await soon(); return one(".unlock-error").textContent; };
  assert.equal(await told(), "That passphrase isn't right.");
  answer = { success: false, code: "FILE_MISSING", error: "ENOENT: /home/ada" };
  assert.match(await told(), /connect it and try again/u);
  answer = { success: false, error: "ENOENT: /home/ada" };
  assert.equal(await told(), "The keyring could not be unlocked. Try again.");
});

test("what can't be read is never shown as empty, and can be tried again", async t => {
  let broken = true;
  const { app, one, text, load } = shown(t, { answers: { getSecrets: () => { if (broken) throw new Error("socket"); return { success: true, items: [] }; } } });
  await load();
  assert.match(text(), /could not be read.*Nothing was deleted/su);
  assert.doesNotMatch(text(), /No credentials found/u);
  assert.deepEqual([app.model.snapshot().loadFailed, app.model.snapshot().credentials], [true, null]);
  assert.throws(() => app.model.list(), /not an empty keyring/u);
  broken = false;
  one(".btn-load-again").click(); await soon();
  assert.match(text(), /No credentials found/u);
  assert.equal(app.model.snapshot().loadFailed, false);
});

test("a keyring list that can't be read isn't 'no database', and one locked meanwhile shows as locked", async t => {
  const failed = shown(t, { answers: { getDatabases: () => { throw new Error("socket"); } } });
  await failed.load();
  assert.match(failed.text(), /Your keyrings could not be read/u);
  assert.doesNotMatch(failed.text(), /No database configured/u);
  const raced = shown(t, { answers: { getSecrets: { success: false, code: "LOCKED" } } });
  await raced.load();
  assert.ok(raced.one(".btn-unlock-default"));
});

test("a delete the service refused is told, and so is a username that wasn't copied", async t => {
  const { one, alerts, load } = shown(t, { answers: { deleteSecret: { success: false, code: "ENOSPC", error: "ENOSPC: /home/ada/x" } } });
  await load();
  one(".btn-delete-secret").click(); await soon();
  assert.deepEqual(alerts, ["The disk is full."]);
  const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async () => { throw new Error("NotAllowedError"); } } } });
  t.after(() => { if (had) Object.defineProperty(globalThis, "navigator", had); else delete globalThis.navigator; });
  one(".btn-copy-username").click(); await soon();
  assert.equal(alerts[1], "The username could not be copied.");
  assert.doesNotMatch(one(".btn-copy-username").textContent, /✓/u);
});

test("the address of a Browser login is shown; what was typed is sent, and an untouched one isn't", async t => {
  const { app, one, sent, load } = shown(t);
  await load();
  assert.equal(one(".osa-wallet-link").textContent, "https://shop.example");
  one(".btn-edit-secret").click();
  assert.equal(one(".sec-url").value, "https://shop.example");
  one(".sec-username").value = "grace";
  one(".btn-save-dialog").click(); await soon();
  assert.deepEqual(sent("saveSecret")[0].item.attributes, { kind: "browser-password", origin: "https://shop.example", username: "grace" });
  one(".btn-edit-secret").click();
  one(".sec-url").value = "https://new.example";
  one(".btn-save-dialog").click(); await soon();
  assert.equal(sent("saveSecret")[1].item.attributes.url, "https://new.example");
  assert.equal(app.showSecretDialog, false);
});

test("a login that is already there is told in the dialog, which stays with what was typed", async t => {
  const { app, one, load } = shown(t, { answers: { saveSecret: { success: false, code: "LOGIN_EXISTS", error: "raw" } } });
  await load();
  await app.model.requestCompose({ label: "Shop", username: "ada", url: "shop.example" });
  one(".sec-secret").value = VALUE;
  one(".btn-save-dialog").click(); await soon();
  assert.equal(one(".dialog-error").textContent, "This username is already saved for this website. Edit that entry instead.");
  assert.equal(one(".sec-secret").value, VALUE);
});

test("Make a password fills the covered field; for the Assistant too, which never gets it", async t => {
  const { app, one, load } = shown(t);
  await load();
  const answer = await app.applicationContract.execute("wallet.credential.compose.request", { label: "Shop", url: "shop.example", generate: true });
  const made = one(".sec-secret").value;
  assert.equal(made.length, 20);
  assert.equal(one(".sec-secret").type, "password");
  assert.ok(!JSON.stringify([answer, app.model.snapshot(), app.model.requestSnapshot()]).includes(made));
  assert.ok(!one(".made-password").textContent.includes(made));
  one(".btn-make-password").click();
  assert.notEqual(one(".sec-secret").value, made);
});

test("import: the file is chosen, counted, saved after the yes, and the person is told to delete it", async t => {
  const found = { ok: true, importId: "i1", fresh: 3, different: 2, same: 1, withoutPassword: 0, leftOut: 4 };
  const { app, one, text, calls, sent, load } = shown(t, { answers: { readLoginImport: found, finishLoginImport: { ok: true, added: 3, replaced: 2, kept: 0, same: 1 } } });
  await load();
  const asked = await app.applicationContract.execute("wallet.import.request", {});
  assert.equal(asked.result.status, "awaiting-human");
  assert.ok(one(".osa-wallet-import").closest("[data-human-only]"));
  one(".btn-choose-file").click(); await soon();
  assert.deepEqual(sent("readLoginImport"), [{ path: "/k/default.db", file: FILE, windowId: app.revealWindowId }]);
  assert.match(text(), /New: 3.*Already saved: 1.*another password: 2.*two-factor codes: 4/su);
  assert.equal(sent("finishLoginImport").length, 0);
  one(".import-replace").click();
  one(".btn-save-dialog").click(); await soon();
  assert.deepEqual(sent("finishLoginImport"), [{ importId: "i1", windowId: app.revealWindowId, replace: true }]);
  assert.match(text(), /Now delete \/home\/ada\/Downloads\/passwords\.csv, also from the Trash/u);
  await app.model.settled();
  const { request } = app.model.requestSnapshot();
  assert.deepEqual([request.status, request.message], ["completed", "Imported 3, replaced 2, kept 0, already saved 1"]);
  one(".btn-show-file").click(); await soon();
  assert.deepEqual(calls.find(([method]) => method.endsWith("launchApp"))[1], { id: "org.appmage.Files", filePath: "/home/ada/Downloads" });
  one(".btn-close-dialog").click();
  assert.equal(app.importDialog, null);
});

test("import: a file that isn't one, a cancelled one and one that waited too long", async t => {
  let read = { ok: false, code: "IMPORT_NOT_PASSWORDS" };
  const { app, one, text, sent, load } = shown(t, { answers: { readLoginImport: () => read, finishLoginImport: { ok: false, code: "IMPORT_GONE" } } });
  await load();
  one(".btn-import-trigger").click();
  one(".btn-choose-file").click(); await soon();
  assert.match(text(), /isn't a list of passwords/u);
  read = { ok: true, importId: "i2", fresh: 1, different: 0, same: 0, withoutPassword: 0, leftOut: 0 };
  one(".btn-choose-file").click(); await soon();
  assert.equal(one(".import-replace"), null, "nothing to decide");
  one(".btn-save-dialog").click(); await soon();
  assert.match(text(), /Choose the file again/u);
  one(".btn-choose-file").click(); await soon();
  one(".btn-close-dialog").click(); await soon();
  assert.deepEqual(sent("cancelLoginImport"), [{ importId: "i2", windowId: app.revealWindowId }]);
  assert.equal(new WalletImportDialog(app).step, "choose");
});

test("keyrings, web addresses and dialogs work with the keyboard", async t => {
  const { app, doc, one, all, load } = shown(t);
  await load();
  const rows = all(".osa-wallet-db-info");
  assert.deepEqual(rows.map(row => [row.tagName, row.getAttribute("aria-current")]), [["BUTTON", "true"], ["BUTTON", "false"]]);
  assert.ok(rows.every(row => row.hasAttribute("data-os-adaptive-open")), "choosing one closes the drawer of a narrow window");
  assert.equal(one(".osa-wallet-link").tagName, "BUTTON");
  for (const [open, field] of [[".btn-create-db-trigger", ".db-name"], [".btn-add-db-trigger", ".db-name"], [".btn-edit-secret", ".sec-label"], [".btn-import-trigger", ".btn-close-dialog"]]) {
    const opener = one(open);
    opener.focus(); opener.click();
    assert.equal(doc.activeElement, one(field), open);
    assert.equal(one(".osa-wallet-dialog").getAttribute("role"), "dialog");
    app.onDialogKey({ key: "Escape", preventDefault() {}, stopPropagation() {} }, one(".osa-wallet-dialog-overlay"));
    assert.equal(one(".osa-wallet-dialog-overlay"), null, `${open} closes with Escape`);
    assert.equal(doc.activeElement, opener, `${open} has the focus again`);
  }
  one(".btn-add-db-trigger").click();
  const overlay = one(".osa-wallet-dialog-overlay"), stops = overlay.querySelectorAll("button, input"), key = (target, shiftKey) => app.onDialogKey({ key: "Tab", target, shiftKey, preventDefault() {} }, overlay);
  key(stops.at(-1), false); assert.equal(doc.activeElement, stops[0]);
  key(stops[0], true); assert.equal(doc.activeElement, stops.at(-1));
});

test("a locked keyring waits in its passphrase field, and leaves an open dialog alone", async t => {
  const { app, doc, one, all, load, keyrings } = shown(t);
  // As in a browser: only an element on the page takes the focus.
  const focus = Object.getOwnPropertyDescriptor(MiniElement.prototype, "focus");
  MiniElement.prototype.focus = function onPage() { for (let at = this; at; at = at.parentElement || at.parentNode) if (at === doc.body) return void focus.value.call(this); };
  t.after(() => Object.defineProperty(MiniElement.prototype, "focus", focus));
  keyrings[1].locked = true;
  await load();
  all(".osa-wallet-db-info")[1].click(); await soon();
  assert.equal(doc.activeElement, one(".unlock-passphrase"));
  one(".btn-create-db-trigger").click();
  app.renderMain(); // a keyring was locked or unlocked elsewhere
  assert.equal(doc.activeElement, one(".db-name"));
});

test("the approval question starts on Deny", async t => {
  const { app, doc, one, load } = shown(t);
  await load();
  await app.model.requestApproval("reveal", { id: "c1" });
  assert.equal(doc.activeElement, one(".btn-deny"));
});

test("every sentence for a code is translated, and none shows the code", async () => {
  for (const language of ["es", "ar", "ta", "hi"]) {
    const texts = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    assert.deepEqual(allProblemWords().filter(words => !texts[words]), [], language);
  }
  assert.equal(problemWords("EIO", "The entry could not be saved."), "The entry could not be saved.");
});

test("the dialogs are the person's: the Assistant opens them and can't press or send them", async t => {
  const { app, one, load } = shown(t);
  await load();
  const closed = () => { app.dismissHumanPrompt(); };
  const dialogs = {
    edit: () => app.model.requestCompose({ id: "c1", url: "https://other.example" }),
    create: () => { app.showCreateDialog = true; app.renderModals(); },
    open: () => { app.showAddDialog = true; app.renderModals(); },
    import: () => app.openImport()
  };
  for (const [name, open] of Object.entries(dialogs)) {
    await open();
    assert.ok(one(".osa-wallet-dialog-overlay").closest("[data-human-only]"), name);
    for (const field of app.modalContainer.querySelectorAll("input")) assert.ok(field.closest("[data-human-only]"), `${name}: Enter in a field`);
    app.showAddDialog = false; closed();
  }
});

test("an edit that keeps the password says to which site it moves, also when the address was filled in", async t => {
  const { app, one, load } = shown(t);
  await load();
  one(".btn-edit-secret").click();
  assert.equal(one(".site-change").textContent, "");
  app.dismissHumanPrompt();
  await app.model.requestCompose({ id: "c1", url: "https://other.example/login" });
  const told = () => { one(".sec-url").dispatchEvent({ type: "input" }); return one(".site-change").textContent; };
  assert.equal(one(".site-change").textContent, "This password will be offered on https://other.example instead of https://shop.example.");
  one(".sec-url").value = "";
  assert.equal(told(), "This password will no longer be offered on https://shop.example.");
  one(".sec-url").value = "https://shop.example/account";
  assert.equal(told(), "");
  one(".sec-url").value = "https://other.example";
  one(".sec-secret").value = VALUE;
  assert.equal(told(), "", "a new password is no move of the old one");
  // An address changed by an older Wallet, which left the site as it was: any save moves the login, so it is said.
  app.dismissHumanPrompt();
  const entry = app.secrets.find(item => item.id === "c1");
  entry.attributes.url = "https://new.example";
  one(".btn-edit-secret").click();
  assert.equal(one(".site-change").textContent, "This password will be offered on https://new.example instead of https://shop.example.");
  app.dismissHumanPrompt();
  entry.contentType = "text/plain";
  one(".btn-edit-secret").click();
  assert.equal(one(".site-change").textContent, "", "another program's item keeps its attributes");
});

test("a login that the Browser saved has its site as its address, for the Assistant as on its card", async t => {
  const { app, load } = shown(t);
  await load();
  assert.equal(app.model.list().rows[0].hasUrl, true);
  await app.model.requestApproval("open-url", { id: "c1" });
  assert.equal(app.approvalPrompt.kind, "open-url");
  app.approveRequestedAction(false);
  await app.model.requestCompose({ id: "c1", url: "" });
  assert.equal(app.modalContainer.querySelector(".sec-url").value, "", "an emptied address is empty in the dialog too");
  assert.match(app.modalContainer.querySelector(".site-change").textContent, /no longer be offered on https:\/\/shop\.example/u);
});

test("a keyring that can't be opened on this computer is told as such, and no unlock is asked for", async t => {
  const { app, load } = shown(t, { answers: { getDatabases: [{ name: "Default Keyring", path: "/k/default.db", isDefault: true, opensWithoutPassphrase: true, locked: true, unavailableHere: true }] } });
  await load();
  assert.equal(app.model.snapshot().databases[0].unavailableHere, true);
  await assert.rejects(app.model.requestUnlock({ path: "/k/default.db" }), /can't be opened on this computer/u);
  assert.equal(app.model.requestSnapshot().request, null, "nothing waits for two minutes");
});

test("a password that can't be read is told, and an allowed request ends as failed, not as the person's No", async t => {
  const { app, alerts, load } = shown(t, { answers: { revealSecret: { ok: false, code: "NOT_FOUND" } } });
  await load();
  app.revealGrant = { grant: "g", expiresAt: Date.now() + 60_000 };
  for (const kind of ["reveal", "copy"]) {
    await app.model.requestApproval(kind, { id: "c1" });
    app.approveRequestedAction(true); await soon();
    const { request } = app.model.requestSnapshot();
    assert.deepEqual([request.kind, request.status, request.message], [kind, "failed", "This entry is no longer there."]);
  }
  assert.deepEqual(alerts, ["This entry is no longer there.", "This entry is no longer there."]);
});

test("only a wrong password is called wrong", async t => {
  let answer = { ok: false, code: "PASSWORD_CHECK_UNAVAILABLE" };
  const { app, load } = shown(t, { answers: { confirmOwnPassword: () => { if (!answer) throw new Error("gone"); return answer; } } });
  await load();
  void app.toggleReveal("c1", true);
  await app.submitReauth(VALUE);
  assert.equal(app.reauthPrompt.error, "The password couldn't be checked. Try again.");
  answer = null; await app.submitReauth(VALUE);
  assert.equal(app.reauthPrompt.error, "The password couldn't be checked. Try again.");
  answer = { ok: false, code: "PASSWORD_WRONG" }; await app.submitReauth(VALUE);
  assert.equal(app.reauthPrompt.error, "That password isn't right.");
  app.cancelReauth();
});

test("an import takes the time the person needs; an allowed request left at the login password is closed", async t => {
  const found = { ok: true, importId: "i1", fresh: 1, different: 0, same: 0, withoutPassword: 0, leftOut: 0 };
  const { app, one, load } = shown(t, { answers: { readLoginImport: found, finishLoginImport: { ok: true, added: 1, replaced: 0, kept: 0, same: 0 } } });
  await load();
  await app.model.requestImport();
  one(".btn-choose-file").click(); await soon();
  app.model.request.openedAt -= 200_000;
  assert.equal(app.model.requestSnapshot().request.status, "awaiting-human");
  one(".btn-save-dialog").click(); await soon(); await app.model.settled();
  assert.equal(app.model.requestSnapshot().request.status, "completed");
  one(".btn-close-dialog").click();
  await app.model.requestImport();
  app.model.request.openedAt -= 200_000;
  assert.equal(app.model.requestSnapshot().request.status, "timed-out", "no file was chosen");
  assert.equal(app.importDialog, null);
  await app.model.requestApproval("reveal", { id: "c1" });
  app.approveRequestedAction(true); await soon();
  assert.ok(app.reauthPrompt);
  app.model.request.openedAt -= 200_000;
  assert.equal(app.model.requestSnapshot().request.status, "timed-out");
  assert.equal(app.reauthPrompt, null);
});

const leftAtPassword = async (app, kind) => {
  await app.model.requestApproval(kind, { id: "c1" });
  app.approveRequestedAction(true); await soon();
  assert.ok(app.reauthPrompt, "waits at the login password");
};

test("the late end of an old request never ends the next one", async t => {
  const saves = [];
  const { app, one, load } = shown(t, { answers: { saveSecret: () => new Promise(resolve => saves.push(resolve)) } });
  await load();
  for (const kind of ["reveal", "copy"]) {
    await leftAtPassword(app, kind);
    app.model.request.openedAt -= 200_000;   // nobody reads the state between the two
    await app.model.requestApproval(kind, { id: "c1" }); await soon();
    assert.equal(app.model.requestSnapshot().request.status, "awaiting-human", kind);
    assert.ok(app.approvalPrompt, "its question is still open");
    app.approveRequestedAction(false);
  }
  await app.model.requestCompose({ id: "c1", label: "First" });
  one(".btn-save-dialog").click(); await soon();
  app.model.request.openedAt -= 200_000;
  await app.model.requestCompose({ id: "c1", label: "Second" });
  saves[0]({ success: true }); await soon();
  assert.equal(app.model.requestSnapshot().request.status, "awaiting-human", "compose");
  assert.equal(one(".sec-label")?.value, "Second", "the new dialog stays open");
});

test("while the person saves by hand, no request of the Assistant gets in between, so nothing is stored twice", async t => {
  const answers = [], later = () => new Promise(resolve => answers.push(resolve));
  const { app, one, sent, load } = shown(t, { answers: { saveSecret: later, createDatabase: later } });
  await load();
  const refused = async () => {
    for (const ask of [() => app.model.requestApproval("reveal", { id: "c1" }), () => app.model.requestCompose({ label: "Other" }), () => app.model.requestCreate({ name: "Other", path: "/k/other.db" })])
      await assert.rejects(ask(), { code: "CONTROL_NOT_ACTIONABLE" });
  };
  app.editingSecret = { label: "Mine", attributes: {} }; app.showSecretDialog = true; app.renderModals();
  one(".sec-secret").value = VALUE;
  one(".btn-save-dialog").click(); await soon();
  await refused();
  answers[0]({ success: true }); await soon();
  assert.deepEqual([one(".sec-label"), app.showSecretDialog, sent("saveSecret").length], [null, false, 1], "the dialog is closed: no second Save");

  app.showCreateDialog = true; app.renderModals();
  for (const [field, value] of [[".db-name", "Trip"], [".db-path", "/k/trip.db"], [".db-passphrase", "p"], [".db-confirm", "p"]]) one(field).value = value;
  one(".btn-save-dialog").click(); await soon();
  await refused();
  answers[1]({ success: true }); await soon();
  assert.deepEqual([one(".db-name"), app.showCreateDialog], [null, false]);
});

test("an import that needs its file again gets the full time again", async t => {
  const found = { ok: true, importId: "i1", fresh: 1, different: 0, same: 0, withoutPassword: 0, leftOut: 0 };
  const { app, one, load } = shown(t, { answers: { readLoginImport: found, finishLoginImport: { ok: false, code: "IMPORT_GONE" } } });
  await load();
  await app.model.requestImport();
  one(".btn-choose-file").click(); await soon();
  app.model.request.openedAt -= 400_000;
  one(".btn-save-dialog").click(); await soon();
  assert.equal(app.model.requestSnapshot().request.status, "awaiting-human");
  assert.equal(app.importDialog?.step, "choose");
  app.model.request.openedAt -= 200_000;
  assert.equal(app.model.requestSnapshot().request.status, "timed-out", "and then no longer");
});

test("a failure is reported while its message is still open; a lock at the password is no No of the person", async t => {
  let answer = { ok: false, code: "NOT_FOUND" };
  const { app, load } = shown(t, { answers: { revealSecret: () => answer } });
  await load();
  app.alertDialog = () => new Promise(() => {});   // the person leaves the message open
  app.revealGrant = { grant: "g", expiresAt: Date.now() + 60_000 };
  await app.model.requestApproval("reveal", { id: "c1" });
  app.approveRequestedAction(true); await soon();
  assert.equal(app.model.requestSnapshot().request.status, "failed");
  app.revealGrant = null;
  await leftAtPassword(app, "reveal");
  app.onRevealGrantsEnded({ reason: "locked" }); await soon();
  let { request } = app.model.requestSnapshot();
  assert.deepEqual([request.status, request.message], ["failed", "The keyring was locked or changed before the password was read"]);
  answer = { ok: false, code: "REAUTH_REQUIRED" };
  await leftAtPassword(app, "copy");
  for (const grant of ["a", "b"]) { const prompt = app.reauthPrompt; app.reauthPrompt = null; prompt.resolve(grant); await soon(); }
  ({ request } = app.model.requestSnapshot());
  assert.deepEqual([request.status, request.message], ["failed", "The password could not be read. Try again."]);
  await leftAtPassword(app, "copy");
  app.cancelReauth(); await soon();
  assert.equal(app.model.requestSnapshot().request.status, "cancelled", "their own Cancel stays a No");
});

test("every job has a host check and a live check, and the live script knows it", async () => {
  const { JOBS } = await import("../../../../../scripts/test/wallet-live-contract.mjs");
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  assert.deepEqual([...JOBS].sort(), jobs);
});

test("what the live script prints holds none of its made-up passwords", async () => {
  const { cleaner } = await import("../../../../../scripts/test/wallet-live-contract.mjs");
  assert.equal(cleaner("pass-1", "word-2")('Command failed: x {"a":"pass-1","b":"word-2","c":"pass-1"}'), 'Command failed: x {"a":"[made-up secret]","b":"[made-up secret]","c":"[made-up secret]"}');
});
