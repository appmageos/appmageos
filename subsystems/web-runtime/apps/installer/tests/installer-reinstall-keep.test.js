// Reinstalling and keeping the files keeps the account on the drive (its password, home
// and recovery key). The recovery key can be saved to a USB drive by the installer daemon.
import test from "node:test";
import assert from "node:assert/strict";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";
import { renderComesWithYou } from "../src/client/components/ComesWithYou.js";
import { renderReinstallReview } from "../src/client/components/CoexistencePanel.js";
import { installerErrorSentence } from "../src/client/components/installerErrors.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const disk = (over = {}) => ({ stableId: "d1", model: "Test SSD", size: 512e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], removable: false,
  children: [], detectedOperatingSystems: [], estimatedFreeBytes: 512e9, ...over });
const APPMAGE = disk({ stableId: "old", detectedOperatingSystems: [{ name: "AppMageOS", partition: "/dev/sdb2" }] });
const SUMMARY = { files: { folders: [{ name: "Documents", bytes: 5 }], totalBytes: 5, limitBytes: 8e9, fits: true }, settings: { groups: 1 }, wifi: { networks: 2 }, apps: [] };

function fixture(t) {
  const old = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  globalThis.window = new EventTarget(); globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: { search: "" } });
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  t.after(() => {
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
      globalThis.window = old.window; globalThis.document = old.document;
      Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: old.location });
    }
  });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1, register() {},
    runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = { html: "", set innerHTML(value) { this.html = value; }, querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; } };
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  app.status = { available: true, portableSetupAvailable: true };
  return app;
}

test("Keeping the files sends no files or settings into the kept account and Review's Comes with you says so", async t => {
  const app = fixture(t);
  app.disks = [APPMAGE]; app.ensureChoice();
  assert.equal(app.selectedOption().kind, "reinstall-keep");
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "old-pw", timezone: "Asia/Kolkata" });
  app.carrySummary = SUMMARY; app.carry = { files: true, settings: true };
  app.account = { signedIn: true, email: "person@example.invalid" };
  app.view = "review"; app.plan = { id: "p0", reinstallMode: "retain", keepsAccount: true, recoveryKey: null }; app.carryOpen = true;
  const step = app.renderAvailable();
  assert.match(step, /data-testid="installer-carry-line">Your account on the drive, as it is/);
  assert.match(step, /data-testid="installer-keep-files-left"/);
  assert.doesNotMatch(step, /data-carry="(files|settings|keepSignedIn)"/, "no switch that would promise to copy them or the sign-in");
  assert.match(step, /this session&#39;s sign-in isn&#39;t added/, "the plain reason instead of a hidden switch");
  app.plan = null;
  const calls = [];
  app.rpc = async (method, params) => { calls.push({ method, params }); return { id: "plan-1", reinstallMode: "retain", keepsAccount: true, recoveryKey: null }; };
  await app.createPlan();
  assert.equal(calls[0].method, "InstallerRpc.createReinstallPlan");
  assert.equal(calls[0].params.mode, "retain");
  assert.deepEqual(calls[0].params.profile.carry, { files: false, settings: false });
  assert.equal(calls[0].params.profile.password, "old-pw", "the existing password, as typed");
  // The kept account keeps its own recovery key: no key to store, and Install now is ready.
  const review = app.renderReviewStep();
  assert.match(review, /data-testid="installer-keeps-account"[\s\S]*Keep your account and its password/);
  assert.doesNotMatch(review, /installer-key-needed|Show recovery key|its recovery key/);
  assert.doesNotMatch(review, /Documents/, "files saved while trying are not listed as coming along");
  assert.doesNotMatch(app.renderNavigation(), /id="installer-install-now"[^>]*disabled/);
});

test("The review only promises the account when the daemon kept it", () => {
  assert.doesNotMatch(renderReinstallReview(APPMAGE, { reinstallMode: "retain", keepsAccount: false }), /installer-keeps-account/);
  assert.doesNotMatch(renderReinstallReview(APPMAGE, { reinstallMode: "reset", keepsAccount: true }), /installer-keeps-account/);
  assert.doesNotMatch(renderComesWithYou({ summary: { ...SUMMARY, files: { folders: [] } }, choice: {}, keep: true }), /installer-keep-files-left/);
});

test("Every new daemon code has its own plain sentence with the next step", () => {
  const generic = installerErrorSentence("SOMETHING_ELSE");
  for (const code of ["ACCOUNT_PASSWORD_WRONG", "KEPT_ACCOUNT_NOT_FOUND", "KEPT_ACCOUNT_DAMAGED", "KEPT_ACCOUNT_UNCHECKED",
    "KEY_DRIVE_UNWRITABLE", "KEY_DRIVE_VERIFY_FAILED", "KEY_DRIVE_GONE"]) {
    assert.notEqual(installerErrorSentence(code), generic, code);
  }
  assert.match(installerErrorSentence("ACCOUNT_PASSWORD_WRONG"), /not the password of the account on this drive/);
});

test("Save to a USB drive asks installerd with the plan id and the file's lines, never the key", async t => {
  const app = fixture(t);
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc" });
  const calls = [];
  app.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "InstallerRpc.listRecoveryKeyDrives") return [{ device: "/dev/sdb1", name: "KEYS", sizeBytes: 1e9 }];
    if (method === "InstallerRpc.saveRecoveryKey") return { saved: true, drive: "KEYS", fileName: "appmageos-recovery-key-meera-pc.txt", released: true };
    throw new Error(method);
  };
  const drives = app.recoveryKeyDrives({ id: "11111111-1111-4111-8111-111111111111" }, "Meera");
  assert.deepEqual(await drives.list(), [{ device: "/dev/sdb1", name: "KEYS", sizeBytes: 1e9 }]);
  assert.deepEqual(await drives.save("/dev/sdb1"), { ok: true, drive: "KEYS", fileName: "appmageos-recovery-key-meera-pc.txt", released: true });
  const save = calls.find(c => c.method === "InstallerRpc.saveRecoveryKey").params;
  assert.equal(save.planId, "11111111-1111-4111-8111-111111111111");
  assert.equal(save.device, "/dev/sdb1");
  assert.ok(save.lines.before.includes("Computer: meera-pc"));
  assert.ok(save.lines.before.some(line => /^Saved on \d{4}-\d{2}-\d{2}$/.test(line)));
  assert.deepEqual(Object.keys(save).sort(), ["device", "lines", "planId"]);
  app.rpc = async () => { throw Object.assign(new Error("KEY_DRIVE_GONE: /dev/sdb1 gone"), { code: "KEY_DRIVE_GONE" }); };
  assert.deepEqual(await drives.save("/dev/sdb1"), { error: installerErrorSentence("KEY_DRIVE_GONE") });
  assert.equal(app.recoveryKeyDrives({}, "Meera"), null, "no plan, no drive option");
});
