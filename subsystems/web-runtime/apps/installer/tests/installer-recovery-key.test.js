// Reported 2026-12-16 (installer Review): "nothing is happening if I click Show my recovery key;
// remove the I understand button; showing my recovery key must not block install".
// Root cause: the reveal screen draws a QR code with an encoder that called Node's Buffer, which the
// page (WebKit) does not have, so the screen threw before it opened. Now the key shows on click and
// Hide closes it, with no "I've stored it", and Install now never waits for it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const KEY = "cbfhrcvn-hdbrjjgf-ldglbvfe-dfjtbhul-ihtvcrdr-lhlbgjlj-ntgkuvtu-gcdthufe";
const DISK = { stableId: "d1", model: "Test SSD", size: 512e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], removable: false,
  children: [], detectedOperatingSystems: [], estimatedFreeBytes: 512e9 };

/** The page as the installer runs in it: no Node Buffer, and a document the reveal screen draws into. */
function fixture(t, App = OsInstallerApp) {
  const old = { window: globalThis.window, document: globalThis.document, location: globalThis.location, Buffer: globalThis.Buffer };
  const style = Object.getOwnPropertyDescriptor(App.prototype, "applyStyles");
  const screen = { html: "", appended: 0, listeners: new Map() };
  const element = () => ({ addEventListener(type, fn) { screen.listeners.set(this.sel, fn); }, focus() {}, remove() {}, setAttribute() {}, appendChild() {}, disabled: false, checked: false });
  const root = {
    set innerHTML(value) { screen.html = value; }, get innerHTML() { return screen.html; },
    querySelector(sel) {
      const m = /data-act="(\w+)"/.exec(sel);
      if (m && !screen.html.includes(`data-act="${m[1]}"`)) return null;
      return { ...element(), sel };
    },
    querySelectorAll: () => [], activeElement: null, appendChild() {}, addEventListener() {},
  };
  globalThis.window = new EventTarget();
  globalThis.document = {
    activeElement: null, body: { appendChild() { screen.appended += 1; } }, addEventListener() {}, removeEventListener() {},
    createElement: () => ({ ...element(), attachShadow: () => root }),
  };
  delete globalThis.Buffer;
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: { search: "" } });
  Object.defineProperty(App.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new App({ appClient: null });
  t.after(() => {
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(App.prototype, "applyStyles", style); else delete App.prototype.applyStyles;
      globalThis.window = old.window; globalThis.document = old.document; globalThis.Buffer = old.Buffer;
      Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: old.location });
    }
  });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1, register() {},
    runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = { html: "", set innerHTML(value) { this.html = value; }, querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; }, addEventListener() {}, removeEventListener() {} };
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  app.status = { available: true, portableSetupAvailable: true };
  app.disks = [DISK]; app.ensureChoice(); app.view = "review";
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  app.plan = { id: "11111111-1111-4111-8111-111111111111", target: { size: 512e9 }, carry: {}, recoveryKey: { revealId: "recovery-key-1", mustBeSaved: true } };
  return { app, screen };
}

test("Show recovery key opens the key screen in the page, with Hide and no 'I've stored it'", async t => {
  const { app, screen } = fixture(t);
  const calls = [];
  app.rpc = async (method, params) => { calls.push(method); return method === "RecoveryKeyRpc.take" ? { recoveryKey: KEY } : null; };
  app.showError = async message => assert.fail(`unexpected error: ${message}`);
  const hide = () => screen.listeners.get('[data-act="done"]')();
  let shown = app.showRecoveryKey(app.plan);
  for (let i = 0; i < 5 && !screen.appended; i += 1) await new Promise(r => setImmediate(r));
  assert.equal(screen.appended, 1, "the screen is on the page");
  for (const group of KEY.split("-")) assert.match(screen.html, new RegExp(`>${group}<`));
  assert.match(screen.html, /data-testid="recovery-key-qr"[\s\S]*<svg/);
  assert.match(screen.html, /data-act="drives"/, "Save to a USB drive is still offered");
  assert.doesNotMatch(screen.html, /data-act="copy"/, "the home recovery key never goes to the clipboard");
  assert.match(screen.html, /data-act="print"/);
  assert.match(screen.html, /data-act="done" >Hide</);
  assert.doesNotMatch(screen.html, /data-act="ack"|I've stored this recovery key/);
  hide();
  await shown;
  // Shown again later without a second take (the vault gives a key once), and hidden again.
  shown = app.showRecoveryKey(app.plan);
  for (let i = 0; i < 5 && screen.appended < 2; i += 1) await new Promise(r => setImmediate(r));
  assert.equal(screen.appended, 2);
  hide();
  await shown;
  assert.deepEqual(calls.filter((method) => method !== "KeyringRpc.reportSecretOnScreen"), ["RecoveryKeyRpc.take"]);
  assert.equal(calls.filter((method) => method === "KeyringRpc.reportSecretOnScreen").length % 2, 0, "every time it is shown and hidden, no picture of the screen is allowed meanwhile");
  assert.ok(calls.includes("KeyringRpc.reportSecretOnScreen"));
});

test("Review explains the key, offers Show, and Install now does not wait for it", t => {
  const { app } = fixture(t);
  const review = app.renderReviewStep();
  assert.match(review, /data-testid="installer-recovery-key-row"[\s\S]*can't unlock its drive at startup[\s\S]*Settings › Security[\s\S]*id="installer-recovery-key"[^>]*>Show recovery key</);
  assert.doesNotMatch(review, /Settings › My Account|forget your password/);
  assert.doesNotMatch(review, /installer-key-needed|Install now works once|Recovery key stored|I've stored/);
  // No acknowledgement checkbox: a ready plan and a time zone are enough (the dialog confirms).
  assert.doesNotMatch(app.renderNavigation(), /id="installer-install-now"[^>]*disabled/);
  assert.match(app.renderNavigation(), /id="installer-install-now"[^>]*data-human-only/, "Install now is the person's own press");
});

test("Install now goes straight to the install: no recovery key screen in between", async t => {
  const { app, screen } = fixture(t);
  const calls = [];
  app.destructiveDialog = async () => true;
  app.rpc = async method => { calls.push(method); if (method === "InstallerRpc.executePlan") return { success: true }; return null; };
  app.loadOpenWindows = async () => {};
  app.showError = async message => assert.fail(`unexpected error: ${message}`);
  await app.executePlanNow(app.plan.id);
  assert.equal(screen.appended, 0);
  assert.ok(!calls.includes("RecoveryKeyRpc.take"));
  assert.ok(calls.includes("InstallerRpc.executePlan"));
  clearInterval(app.showcaseTimer);
});

test("a key the vault no longer has says so, translated, and never logs a key", async t => {
  const { app } = fixture(t);
  app.plan = { ...app.plan, recoveryKey: { revealId: "recovery-key-expired", mustBeSaved: true } };
  app.rpc = async () => { throw new Error("This recovery key is no longer available."); };
  const asked = [];
  app.confirmDialog = async (message, { labels }) => { asked.push([message, labels.primary]); return false; };
  app.showError = async message => assert.fail(`no way on: ${message}`);
  await app.showRecoveryKey(app.plan);
  assert.deepEqual(asked, [["This computer's recovery key could not be read, so nothing has been installed. Select Check again to check the drive again, then look at the key before you install. If this happens again, restart this computer.", "Check again"]]);
});

/**
 * A window on an encrypted installation with a daemon behind it. `keys`: the key of each plan it makes, in order (the last
 * one from then on). `did` holds what happened, in order: "plan N", "shown N", "confirm", "install N", each with the
 * number of the key, so a key itself is never compared by hand.
 */
function encrypted(t, { keys = [0], changed = false, App } = {}) {
  const { app, screen } = fixture(t, App), did = [], made = new Map();
  const run = encrypted.run = encrypted.run + 1;   // other keys in every test: the window remembers what was seen
  const keyOf = number => KEY.replace("cbfhrcvn", ["cbfhrcvn", "dbfhrcvn", "ebfhrcvn"][number]).replace("hdbrjjgf", `hdbrjj${"cbdefghijklnrtuv"[run]}f`);
  let plans = 0;
  app.encrypt = true; app.plan = null;
  Object.assign(app, { failing: false, broken: false, errors: [], loadOpenWindows: async () => {}, loadCarryOver: async () => {} });
  app.showError = async message => { app.errors.push(message); };
  app.destructiveDialog = async () => { did.push("confirm"); return true; };
  app.confirmDialog = async (_message, { labels }) => { did.push(labels.primary === "Check again" ? "check again" : "confirm"); return true; };
  const number = () => keys[Math.min(plans - 1, keys.length - 1)];
  app.rpc = async (method, params) => {
    if (/^InstallerRpc\.create/.test(method)) {
      plans += 1;
      const enabled = params.profile.encrypt === true, id = `plan-${plans}`;
      made.set(id, enabled ? number() : null); did.push(`plan ${enabled ? number() : "open"}`);
      return { id, target: { size: 512e9 }, carry: {}, expiresAt: Math.floor(Date.now() / 1000) + 600, encryption: { available: true, enabled, reason: enabled ? null : "declined" },
        ...(enabled ? { recoveryKeyChanged: changed, recoveryKey: { revealId: id, mustBeSaved: true } } : {}) };
    }
    if (method === "RecoveryKeyRpc.take") { if (app.broken) throw new Error("gone"); return { recoveryKey: keyOf(made.get(params.revealId)) }; }
    if (method === "InstallerRpc.executePlan") {
      const locked = made.get(params.planId); made.delete(params.planId);   // a plan runs once
      if (locked === undefined) throw Object.assign(new Error("expired"), { code: "PLAN_EXPIRED" });
      did.push(`install ${locked ?? "open"}`);
      if (app.failing) throw Object.assign(new Error("failed"), { code: "WRITE_FAILED" });
      return { success: true };
    }
    return null;
  };
  /** Presses something, and Hide on every key screen that opens meanwhile. */
  const press = async action => {
    let done = false, seen = screen.appended;
    const pressed = Promise.resolve(action()).finally(() => { done = true; });
    for (let i = 0; i < 400 && !done; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
      if (screen.appended > seen) {
        seen = screen.appended;
        did.push(`shown ${[0, 1, 2].find(n => keyOf(n).split("-").every(group => screen.html.includes(`>${group}<`)))}`);
        screen.listeners.get('[data-act="done"]')();
      }
    }
    assert.ok(done, "it ended");
    await pressed;
    clearInterval(app.showcaseTimer);
  };
  return { app, did, press, notice: () => /installer-recovery-key-changed/.test(app.renderReviewStep()) };
}
encrypted.run = 0;

test("trying again after a failed installation: a new key is shown, and said to have replaced the earlier one, before anything is written", async t => {
  const { app, did, press, notice } = encrypted(t, { keys: [0, 1] });   // a daemon that has lost the first key
  await press(() => app.createPlan());
  app.failing = true;
  await press(() => app.installNow());
  assert.deepEqual(did.splice(0), ["plan 0", "shown 0", "confirm", "install 0"]);
  assert.equal(app.errors.length, 1);
  app.failing = false;
  let said = null;
  const show = app.showRecoveryKey;
  app.showRecoveryKey = function (plan) { said = notice(); return show.call(this, plan); };
  await press(() => app.installNow());
  assert.deepEqual(did, ["plan 1", "shown 1", "confirm", "install 1"]);
  assert.equal(said, true, "Review says that the earlier key won't work");
  assert.equal(app.errors.length, 1);
});

test("trying again with the same key asks nothing twice", async t => {
  const { app, did, press, notice } = encrypted(t);
  await press(() => app.createPlan());
  app.failing = true;
  await press(() => app.installNow());
  did.length = 0; app.failing = false;
  await press(() => app.installNow());
  assert.deepEqual([did, notice(), app.planNotice], [["plan 0", "confirm", "install 0"], false, ""]);
  // Neither does a plan that was only renewed because it got old.
  app.plan.expiresAt = 1; did.length = 0;
  app._usedPlanId = null;
  await press(() => app.installNow());
  await press(() => app.installNow());
  assert.deepEqual(did, ["plan 0", "confirm", "install 0"]);
});

for (const failed of [false, true]) {
  test(`going back and changing something, also while encryption is off, never installs with a key nobody saw (failed before: ${failed})`, async t => {
    const { app, did, press, notice } = encrypted(t, { keys: [0, null, 2] });   // the third plan's key is another one
    await press(() => app.createPlan());
    await press(() => app.showRecoveryKey(app.plan));
    if (failed) { app.failing = true; await press(() => app.installNow()); app.failing = false; }
    app.profile.username = "ravi";
    await press(() => app.changeEncryption(false));
    await press(() => app.changeEncryption(true));
    assert.equal(notice(), true);
    did.length = 0;
    await press(() => app.installNow());
    assert.deepEqual(did, ["shown 2", "confirm", "install 2"]);
  });
}

for (const name of ["the key is gone", "the plan came without one"]) {
  test(`a key that can't be read is not installed with: Install now says so and offers to check again (${name})`, async t => {
    const { app, did, press } = encrypted(t);
    if (name === "the key is gone") app.broken = true;
    await press(() => app.createPlan());
    if (name !== "the key is gone") app.plan.recoveryKey = null;
    await press(() => app.installNow());
    assert.deepEqual([did, app.errors], [["plan 0", "check again", "plan 0"], []]);
    // The new plan brings the key: it is shown, and then the installation goes on.
    app.broken = false; did.length = 0;
    await press(() => app.installNow());
    assert.deepEqual(did, ["shown 0", "confirm", "install 0"]);
  });
}

test("a key whose screen doesn't open was not seen, so it is not installed with", async t => {
  const other = encrypted(t);
  await other.press(() => other.app.createPlan());
  const { body } = globalThis.document;
  globalThis.document.body = { appendChild() { throw new Error("no screen"); } };
  await other.press(() => other.app.installNow());
  assert.deepEqual([other.did, other.app.errors.length], [["plan 0"], 1]);
  globalThis.document.body = body;
  await other.press(() => other.app.installNow());
  assert.deepEqual(other.did, ["plan 0", "shown 0", "confirm", "install 0"]);
});

test("a window opened again after a failure shows the new key and says that an earlier one won't work", async t => {
  const { OsInstallerApp: Reopened } = await import("../src/client/components/OsInstallerApp.js?opened-again");
  const { app, did, press, notice } = encrypted(t, { changed: true, App: Reopened });
  await press(() => app.createPlan());
  assert.equal(notice(), true);
  await press(() => app.installNow());
  assert.deepEqual([did, notice()], [["plan 0", "shown 0", "confirm", "install 0"], false]);
});

test("reinstalling with the files kept asks for no other key than the one that was typed, also at a retry", async t => {
  const { app, did, press } = encrypted(t);
  const kept = { kind: "reinstall-keep", id: "keep", stableId: "d1", disk: DISK };
  app.selectedOption = () => kept; app.isKeepChoice = () => true;
  const rpc = app.rpc;
  app.rpc = async (method, params) => {
    const answer = await rpc(method, params);
    return method === "InstallerRpc.createReinstallPlan" ? { ...answer, keepsAccount: true, keptDriveEncrypted: true, encryption: { available: false, enabled: true, reason: "kept" } } : answer;
  };
  await press(() => app.createPlan());
  app.failing = true; await press(() => app.installNow());
  app.failing = false; await press(() => app.installNow());
  assert.deepEqual(did, ["plan open", "confirm", "install open", "plan open", "confirm", "install open"]);
});

test("the key stays out of the component's state, logs and the Assistant", async () => {
  const source = await readFile(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /this\.\w*[rR]ecoveryKey\w* = taken|log\.\w+\([^)]*(?:heldRecoveryKeys|seenRecoveryKey|heldKey)|this\.\w+ = (?:heldKey\([^)]*\)|seenRecoveryKey);|this\.\w*[rR]ecoveryKey\w* = key\b/);
  assert.match(source, /id="installer-recovery-key" data-human-only/);
  // The installer's key paths stay out of the Assistant (agent: false).
  const rpc = await readFile(new URL("../src/server/rpc/InstallerRpc.js", import.meta.url), "utf8");
  for (const method of ["listRecoveryKeyDrives", "saveRecoveryKey"]) {
    assert.match(rpc, new RegExp(`@rpcMethod\\(\\{ permission: "system-only", agent: false[^\\n]*\\n(?:[^\\n]*\\n){0,4}\\s*async ${method}\\(`), method);
  }
});
