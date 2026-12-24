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
function fixture(t) {
  const old = { window: globalThis.window, document: globalThis.document, location: globalThis.location, Buffer: globalThis.Buffer };
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  const screen = { html: "", appended: 0, listeners: new Map() };
  const element = () => ({ addEventListener(type, fn) { screen.listeners.set(this.sel, fn); }, focus() {}, remove() {}, setAttribute() {}, appendChild() {}, disabled: false, checked: false });
  const root = {
    set innerHTML(value) { screen.html = value; }, get innerHTML() { return screen.html; },
    querySelector(sel) {
      const m = /data-act="(\w+)"/.exec(sel);
      if (m && !screen.html.includes(`data-act="${m[1]}"`)) return null;
      return { ...element(), sel };
    },
    querySelectorAll: () => [], activeElement: null, appendChild() {},
  };
  globalThis.window = new EventTarget();
  globalThis.document = {
    activeElement: null, body: { appendChild() { screen.appended += 1; } }, addEventListener() {}, removeEventListener() {},
    createElement: () => ({ ...element(), attachShadow: () => root }),
  };
  delete globalThis.Buffer;
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: { search: "" } });
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  t.after(() => {
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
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
  assert.deepEqual(calls, ["RecoveryKeyRpc.take"]);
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
  const errors = [];
  app.showError = async message => { errors.push(message); };
  await app.showRecoveryKey(app.plan);
  assert.deepEqual(errors, ["The recovery key for this plan is no longer available. Go back and review the installation again to get a new one."]);
});

test("the key stays out of the component's state, logs and the Assistant", async () => {
  const source = await readFile(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /this\.\w*[rR]ecoveryKey\w* = taken|log\.\w+\([^)]*heldRecoveryKeys/);
  assert.match(source, /id="installer-recovery-key" data-human-only/);
  // The installer's key paths stay out of the Assistant (agent: false).
  const rpc = await readFile(new URL("../src/server/rpc/InstallerRpc.js", import.meta.url), "utf8");
  for (const method of ["listRecoveryKeyDrives", "saveRecoveryKey"]) {
    assert.match(rpc, new RegExp(`@rpcMethod\\(\\{ permission: "system-only", agent: false[^\\n]*\\n(?:[^\\n]*\\n){0,4}\\s*async ${method}\\(`), method);
  }
});
