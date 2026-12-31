// Disk encryption (disk-encryption-and-home-storage.md D1, §5.1, §5.2 "Reinstall, keep my files", §7
// Installer, §8 wording): Review's "Encrypt this computer" choice, the plain notice
// without a security chip, the USB drive note, the machine recovery key row, and keeping the files
// of an encrypted drive with its recovery key alone (design question Q4). Walked in the small DOM with the
// installer's real markup and events, keyboard only where a control is used.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MiniDocument, tabOrder, pressTab } from "./helpers/mini-dom.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { installerErrorSentence, INSTALLER_ERROR_CODES } from "../src/client/components/installerErrors.js";

const KEY = "cbfhrcvn-hdbrjjgf-ldglbvfe-dfjtbhul-ihtvcrdr-lhlbgjlj-ntgkuvtu-gcdthufe";
const DISK = { stableId: "disk-1", model: "Test SSD", size: 256e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], removable: false,
  children: [], detectedOperatingSystems: [], estimatedFreeBytes: 256e9 };
const ENCRYPTED_APPMAGE = { ...DISK, stableId: "old", eraseWarnings: ["luks"], appmageVarEncrypted: true,
  detectedOperatingSystems: [{ name: "AppMageOS", partition: "/dev/sdb2" }] };
const PLAN = (encryption, extra = {}) => ({ id: "11111111-1111-4111-8111-111111111111", target: { size: 256e9 }, carry: {}, changes: [], encryption, ...extra });

async function setup(t, { disks = [DISK], view = "review" } = {}) {
  const saved = { document: globalThis.document, window: globalThis.window, FormData: globalThis.FormData, getComputedStyle: globalThis.getComputedStyle, localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage") };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  globalThis.window = Object.assign(new EventTarget(), { addEventListener() {}, removeEventListener() {} });
  globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  const kept = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: k => kept.delete(k) } });
  globalThis.FormData = class { constructor(form) { this.m = new Map((form?.elements || []).filter(e => e.name).map(e => [e.name, e.value])); } get(k) { return this.m.get(k) ?? null; } };
  const { OsInstallerApp } = await import("../src/client/components/OsInstallerApp.js");
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  const doc = new MiniDocument();
  globalThis.document = doc;
  const host = doc.createElement("div");
  host.parentNode = doc.body; doc.body.children.push(host);
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = host;
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  app.calls = [];
  app.rpc = async (method, params) => { app.calls.push({ method, params }); return null; };
  app.showError = async message => { app.calls.push({ error: message }); };
  app.status = { available: true, portableSetupAvailable: true };
  app.disks = disks; app.ensureChoice();
  app.carrySummary = { files: { folders: [], totalBytes: 0, fits: true }, settings: { groups: 0 }, wifi: { networks: 0, names: [] }, apps: [] };
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  app.view = view;
  t.after(() => {
    try { app.destroy(); } catch { /* already gone */ }
    if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
    Object.assign(globalThis, { document: saved.document, window: saved.window, FormData: saved.FormData, getComputedStyle: saved.getComputedStyle });
    if (saved.localStorage) Object.defineProperty(globalThis, "localStorage", saved.localStorage); else delete globalThis.localStorage;
  });
  return { app, doc, host };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test("a machine with a security chip: the switch is on, says what it does, and the machine key row follows", async t => {
  const { app } = await setup(t);
  app.plan = PLAN({ available: true, enabled: true, reason: null }, { recoveryKey: { revealId: "encryption-1", mustBeSaved: true } });
  const review = app.renderReviewStep();
  assert.match(review, /data-testid="installer-review-encryption"><dt>Encryption<\/dt><dd>Encrypted \(unlocks automatically\)<\/dd>/);
  assert.match(review, /<label class="installer-encryption-switch" for="installer-encrypt"><strong>Encrypt this computer<\/strong>/);
  assert.match(review, /<input type="checkbox" role="switch"[^>]*id="installer-encrypt"[^>]*checked/);
  assert.match(review, /It opens by itself when the computer starts\. If the chip ever can&#39;t open it, you&#39;ll need the recovery key\./);
  assert.match(review, /data-testid="installer-recovery-key-row"[\s\S]*If this computer can't unlock its drive at startup \(for example after a repair\), type this key\. Keep it somewhere other than this computer\. Administrators can see it again in Settings › Security\.[\s\S]*>Show recovery key</);
  assert.doesNotMatch(review, /LUKS|TPM|PCR|keyslot|btrfs|GiB/u, "no technical words (First-Run §4)");
  assert.doesNotMatch(review, /installer-old-key-stops/);
});

test("turned off: the plain warning, no key row; erasing an encrypted drive says the old key stops working", async t => {
  const { app } = await setup(t);
  app.plan = PLAN({ available: true, enabled: false, reason: "declined" });
  let review = app.renderReviewStep();
  assert.match(review, /<dd>Not encrypted<\/dd>/);
  assert.match(review, /role="switch"[^>]*id="installer-encrypt"/);
  assert.doesNotMatch(review, /id="installer-encrypt"[^>]*checked/);
  assert.match(review, /Recommended for laptops\. Your files won&#39;t be encrypted, so anyone who takes the drive out of this computer can read them\. Turn this on to lock them to this computer; you&#39;ll then need to keep a recovery key safe\./);
  assert.doesNotMatch(review, /installer-recovery-key-row/);
  app.plan = PLAN({ available: true, enabled: true, reason: null }, { recoveryKey: { revealId: "encryption-2" }, replacesEncryptedDrive: true });
  review = app.renderReviewStep();
  assert.match(review, /data-testid="installer-old-key-stops">The old recovery key for this drive stops working\./);
});

test("no security chip, or one that isn't working: nothing is asked, the page says so plainly", async t => {
  const { app } = await setup(t);
  app.plan = PLAN({ available: false, enabled: false, reason: "no-tpm" });
  let review = app.renderReviewStep();
  assert.doesNotMatch(review, /role="switch"|installer-recovery-key-row/);
  assert.match(review, /<dd>Not encrypted \(this computer has no security chip\)<\/dd>/);
  assert.match(review, /This computer has no security chip, so AppMageOS won&#39;t encrypt its drive\. Your files are protected by your password while AppMageOS is running\./);
  app.plan = PLAN({ available: false, enabled: false, reason: "tpm-not-working" });
  review = app.renderReviewStep();
  assert.match(review, /This computer&#39;s security chip isn&#39;t working, so AppMageOS won&#39;t encrypt its drive\./);
});

test("a USB drive is never encrypted and a kept drive only shows its state", async t => {
  const { app } = await setup(t);
  app.choiceId = "portable";
  app.plan = PLAN({ available: false, enabled: false, reason: "portable" });
  let review = app.renderReviewStep();
  assert.match(review, /<dd>Not encrypted \(USB drive\)<\/dd>/);
  assert.match(review, /A USB drive is not encrypted\./);
  assert.doesNotMatch(review, /role="switch"|installer-recovery-key-row|encrypted home/);
  assert.equal(app.planProfile().encrypt, undefined, "a USB drive's plan never carries the choice");
  const kept = await setup(t, { disks: [ENCRYPTED_APPMAGE] });
  assert.equal(kept.app.selectedOption().kind, "reinstall-keep");
  kept.app.plan = PLAN({ available: false, enabled: true, reason: "kept" }, { reinstallMode: "retain", keepsAccount: true, keptDriveEncrypted: true });
  review = kept.app.renderReviewStep();
  assert.match(review, /<dd>Encrypted \(unlocks automatically\)<\/dd>/);
  assert.doesNotMatch(review, /role="switch"|installer-recovery-key-row|data-testid="installer-encryption-row"/);
});

test("the switch with the keyboard alone: Tab reaches it, Space turns it off, and the new plan opts out with the same lineage", async t => {
  const { app, doc, host } = await setup(t);
  app.plan = PLAN({ available: true, enabled: true, reason: null }, { recoveryKey: { revealId: "encryption-3" } });
  app._lastPlanId = app.plan.id;
  app.rpc = async (method, params) => {
    app.calls.push({ method, params });
    return method === "InstallerRpc.createErasePlan" ? PLAN({ available: true, enabled: params.profile.encrypt !== false, reason: params.profile.encrypt === false ? "declined" : null }, { id: "22222222-2222-4222-8222-222222222222" }) : null;
  };
  app.render();
  const order = tabOrder(host);
  const sw = host.querySelector("#installer-encrypt");
  assert.ok(sw && order.includes(sw), "the switch is a tab stop");
  assert.equal(sw.getAttribute("role"), "switch");
  while (doc.activeElement !== sw) pressTab(doc, host);
  sw.key(" ");
  for (let i = 0; i < 5; i += 1) await settle();
  const plans = app.calls.filter(c => c.method === "InstallerRpc.createErasePlan");
  assert.equal(plans.length, 1);
  assert.equal(plans[0].params.profile.encrypt, false);
  assert.equal(plans[0].params.profile.previousPlan, "11111111-1111-4111-8111-111111111111", "the key lineage goes with the new plan");
  assert.equal(app.plan.encryption.enabled, false);
  // Back on: the plan says so.
  await app.changeEncryption(true);
  const last = app.calls.filter(c => c.method === "InstallerRpc.createErasePlan").at(-1);
  assert.equal(last.params.profile.encrypt, true);
  assert.equal(last.params.profile.previousPlan, "22222222-2222-4222-8222-222222222222");
});

test("keeping the files of an encrypted drive asks for its recovery key alone and sends no password", async t => {
  const { app, host } = await setup(t, { disks: [ENCRYPTED_APPMAGE], view: "who" });
  app.profile.password = "";
  app.render();
  const form = host.querySelector("#installer-profile-form");
  const keyInput = host.querySelector("#installer-recovery-key-input");
  assert.ok(keyInput, "a recovery key field");
  assert.equal(keyInput.getAttribute("autocomplete"), "off");
  assert.equal(keyInput.getAttribute("spellcheck"), "false");
  assert.equal(host.querySelector("input[name='password']"), null, "no password field");
  assert.equal(host.querySelector("input[name='passwordConfirmation']"), null);
  assert.ok(host.querySelectorAll("p").some(p => /This drive is encrypted\. Enter its recovery key to keep your files\./.test(p.textContent)));
  // Not a key: said in the person's words, nothing sent.
  keyInput.value = "hunter2";
  form.requestSubmit();
  await settle();
  assert.deepEqual(app.calls.filter(c => c.error).map(c => c.error), ["That isn't a recovery key."]);
  assert.equal(app.calls.filter(c => c.method?.startsWith("InstallerRpc.create")).length, 0);
  // The key, typed with spaces and capitals: the plan carries it, and no password.
  app.calls.length = 0;
  host.querySelector("#installer-recovery-key-input").value = KEY.toUpperCase().replaceAll("-", " ");
  host.querySelector("#installer-profile-form").requestSubmit();
  for (let i = 0; i < 10; i += 1) await settle();
  const plan = app.calls.find(c => c.method === "InstallerRpc.createReinstallPlan");
  assert.ok(plan, "the plan was made");
  assert.equal(plan.params.mode, "retain");
  assert.equal(plan.params.profile.recoveryKey, KEY.toUpperCase().replaceAll("-", " "));
  assert.equal(plan.params.profile.password, undefined);
});

test("a kept drive that is not encrypted still asks for the account password", async t => {
  const { app, host } = await setup(t, { disks: [{ ...ENCRYPTED_APPMAGE, appmageVarEncrypted: false, eraseWarnings: [] }], view: "who" });
  app.render();
  assert.equal(host.querySelector("#installer-recovery-key-input"), null);
  assert.ok(host.querySelector("input[name='password']"));
});

test("the drive's encryption and recovery key errors have their own sentences; the first-home space check is gone", () => {
  assert.equal(installerErrorSentence("ENCRYPTION_SETUP_FAILED"), "Encryption could not be set up on this drive. Nothing was installed. Try again, or go back and turn off encryption.");
  assert.equal(installerErrorSentence("RECOVERY_KEY_REQUIRED"), "This drive is encrypted. Enter its recovery key to keep your files.");
  assert.equal(installerErrorSentence("RECOVERY_KEY_INVALID"), "That isn't a recovery key.");
  assert.equal(installerErrorSentence("RECOVERY_KEY_WRONG"), "That recovery key doesn't open this drive.");
  assert.ok(!INSTALLER_ERROR_CODES.includes("HOME_SPACE_TOO_SMALL"));
});

test("the install's 'Protecting your data' step is translated, and the RPCs carry the choice and the kept drive's key", async t => {
  const { app } = await setup(t);
  assert.equal(app.stepLabel("Protecting your data"), "Protecting your data");
  const rpc = await readFile(new URL("../src/server/rpc/InstallerRpc.js", import.meta.url), "utf8");
  assert.equal((rpc.match(/encrypt: z\.boolean\(\)\.optional\(\)/gu) || []).length, 4, "erase, coexist, manual and reinstall plans (zod strips unknown keys)");
  assert.match(rpc, /recoveryKey: z\.string\(\)\.min\(1\)\.max\(200\)\.optional\(\)/u);
  assert.match(rpc, /password: z\.string\(\)\.min\(1\)\.max\(1024\)\.optional\(\),/u);
  const source = await readFile(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Your home folder is encrypted with this password|Forgot password\?|Settings › My Account/u, "no per-home encryption wording");
});

// Encryption is off by default until the key can be saved to the account. On the 0.3.0 test laptop the
// drive asked for its recovery key on the first boots, and the key had only been shown on Review.
test("encryption is off unless the person turns it on, and the plan says so", async t => {
  const { app } = await setup(t);
  assert.equal(app.encrypt, false);
  assert.equal(app.planProfile().encrypt, false, "the daemon is told, not left to its default");
  app.encrypt = true;
  assert.equal(app.planProfile().encrypt, true);
});

test("installing encrypted opens the recovery key first when it was never shown, and the confirmation names it", async t => {
  const { app } = await setup(t);
  app.plan = PLAN({ available: true, enabled: true, reason: null }, { recoveryKey: { revealId: "encryption-4" } });
  const order = [];
  let seen = false;
  app.recoveryKeySeen = async () => seen;
  app.showRecoveryKey = async () => { order.push("key"); seen = true; };
  app.confirmInstall = async confirmation => { order.push("confirm"); app._lastConfirmation = confirmation; return false; };
  await app.installNow();
  assert.deepEqual(order, ["key", "confirm"]);
  assert.ok(app._lastConfirmation.items.some(item => /only the recovery key you saved opens it/.test(item)));
  // Closed without looking: nothing is installed and no confirmation follows.
  order.length = 0; seen = false;
  app.showRecoveryKey = async () => { order.push("key"); };
  await app.installNow();
  assert.deepEqual(order, ["key"]);
  // Not encrypting: no key step, no key line.
  order.length = 0;
  app.plan = PLAN({ available: true, enabled: false, reason: "declined" }, { recoveryKey: null });
  await app.installNow();
  assert.deepEqual(order, ["confirm"]);
  assert.ok(!(app._lastConfirmation.items || []).some(item => /recovery key/.test(item)));
});
