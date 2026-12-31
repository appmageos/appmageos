// Install flow, 2026-12-16 (Try or Install and the installer are one app): the first open of
// each live boot is the installer's Try or Install first screen: language and keyboard (applied at
// once), the network only when there is no internet (continue offline allowed), the AppMage Account
// (the ordinary sign-in, personal only) once online, then Try (closes to the desktop) or Install
// (on into the install, same window). Opened from the desktop icon it skips Try or Install and starts
// with Language, region and time unless that was confirmed this live session. Signed
// in, Review's "Comes with you" offers "Keep me signed in on the installed system" (default on) on every path. The page
// never holds a token: AppMageAccountRpc.status has none.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OsInstallerApp, installerStartTab } from "../src/client/components/OsInstallerApp.js";
import { filesCarryable } from "../src/client/components/ComesWithYou.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { resetTimezoneTable } from "@appmage/app-sdk/timezone-picker";

function fixture(t, { search = "?tab=first-run&windowInstanceId=singleton-org.appmage.Installer" } = {}) {
  // The zone table is module state another test file may have loaded: these reviews show the city only.
  resetTimezoneTable();
  const old = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  const controls = [];
  globalThis.window = Object.assign(new EventTarget(), { AppMageWindow: { control(action) { controls.push(action); } } });
  globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: { search } });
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
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "installer-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = { html: "", set innerHTML(value) { this.html = value; }, querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; } };
  app.status = { available: true };
  // The page's TranslationManager fills placeholders; English with them filled is enough here.
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  return { app, controls };
}

const SIGNED_IN = { ok: true, signedIn: true, email: "person@example.invalid", name: "Test Person", pending: false, logins: [{}] };
const SIGNED_OUT = { ok: true, signedIn: false, pending: false, logins: [] };

test("the live boot's first open is Try or Install, starting with language and keyboard", t => {
  assert.equal(installerStartTab("?tab=first-run"), "first-run");
  assert.equal(installerStartTab(""), null);
  const { app } = fixture(t);
  assert.equal(app.firstRun, true);
  assert.equal(app.view, "language");
  assert.match(app.renderAvailable(), /data-next-view="first-network"/);
  // Coordinator, live VM 2026-12-16: the first screen has nothing to go back to.
  assert.doesNotMatch(app.renderNavigation(), /installer-back/);
  assert.match(app.renderNavigation(), /form="installer-language-form"/);
});

test("the window title says Try or Install on the first screen and Install AppMageOS from step 1", t => {
  const { app } = fixture(t);
  const titles = [], bar = [];
  // The shared title bar and the native title, as OsAppShellBase gives them once the shell exists.
  app.titlebar = { update(patch) { bar.push(patch.title.text); }, destroy() {} };
  app.setWindowTitle = title => titles.push(title);
  app.t = key => `T:${key}`;
  for (const view of ["language", "network", "account", "try-or-install"]) {
    app.view = view; app.render();
    assert.equal(app.config.title, "Try or Install", `${view} is the first screen`);
  }
  app.view = "how"; app.render();
  assert.equal(app.config.title, "Install AppMageOS");
  // Change language from the install steps: still the installer, not the first screen.
  app.returnView = "how"; app.view = "language"; app.render();
  assert.equal(app.config.title, "Install AppMageOS");
  assert.deepEqual(bar, ["Try or Install", "Install AppMageOS"], "the title bar changes only when the title does");
  assert.deepEqual(titles, ["T:Try or Install", "T:Install AppMageOS"], "the window title is translated");
  // Opened from the icon (not the live boot's first open) it is the installer from the start.
  app.returnView = null; app.firstRun = false; app.view = "try-or-install"; app.render();
  assert.equal(app.config.title, "Install AppMageOS");
  app.titlebar = null;
});

test("opened from the desktop icon it skips Try or Install and starts with Language, region and time", t => {
  const { app } = fixture(t, { search: "?windowInstanceId=x" });
  assert.equal(app.firstRun, false);
  assert.equal(app.view, "language", "not confirmed yet this live session: the page comes first");
  assert.match(app.renderAvailable(), /data-testid="installer-region-page"/);
  assert.doesNotMatch(app.renderAvailable(), /installer-welcome-hero/, "the brand moment is the live boot's first screen only");
  assert.equal(app.windowTitleKey(), "Install AppMageOS");
  app.view = "how";
  assert.match(app.renderAvailable(), /data-testid="installer-how-step"/);
  assert.match(app.renderAvailable(), /Step 1/);
});

test("the keyboard is applied at once; online, on to the account; offline, the network step, then on without it", t => {
  const { app } = fixture(t);
  const calls = [];
  app.rpc = async (method, params) => { calls.push({ method, params }); return { ok: true }; };
  app.profile.keyboard = "gb"; app.profile.language = "es_ES.UTF-8";
  app.network = { online: true, refreshWifi() {}, dispose() {}, error: "" };
  app.applyLanguageAndKeyboard();
  app.afterFirstLanguage();
  assert.deepEqual(calls[0], { method: "OSConfigurationRpc.saveSettings", params: { name: "keyboard-layout", settings: { layout: "gb" } } });
  assert.deepEqual(calls[1], { method: "OSConfigurationRpc.setSetting", params: { group: "locale", key: "language", value: "es" } });
  assert.equal(app.view, "account");
  app.network = { online: false, refreshWifi() {}, dispose() {}, error: "", view: () => ({ phase: "offline", networks: [] }) };
  app.view = "language";
  app.afterFirstLanguage();
  assert.equal(app.view, "network");
  assert.equal(app.networkNextView, "account");
  // "Continue without a network" goes straight to Try or Install: sign-in needs the internet.
  app.accountOrChoice();
  assert.equal(app.view, "try-or-install");
});

test("while the browser sign-in is open the page waits for appmage-account-changed, not a 2 s poll; one look at the flow's deadline", async t => {
  const { app } = fixture(t);
  const handlers = new Map();
  Object.defineProperty(app, "socket", { configurable: true, value: { on(name, fn) { handlers.set(name, fn); }, off(name) { handlers.delete(name); } } });
  let status = { ...SIGNED_OUT, pending: true };
  let reads = 0;
  app.rpc = async method => { if (method === "AppMageAccountRpc.status") reads += 1; return status; };
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { timers.push(ms); return realSetTimeout(() => {}, 0); };
  t.after(() => { globalThis.setTimeout = realSetTimeout; clearTimeout(app._accountTimer); });
  app.view = "account";
  app.watchAccount();
  await new Promise(r => realSetTimeout(r, 10));
  assert.equal(reads, 1);
  assert.ok(timers.length && timers.every(ms => ms >= 10 * 60_000), `no short poll while pending (timers: ${timers})`);
  status = SIGNED_IN;
  await handlers.get("appmage-account-changed")();
  assert.equal(reads, 2);
  assert.match(app.renderAvailable(), /Signed in as person@example\.invalid/);
});

test("the account step is the ordinary sign-in, personal only, and says when it worked", async t => {
  const { app } = fixture(t);
  const calls = [];
  let status = SIGNED_OUT;
  app.rpc = async (method, params) => { calls.push({ method, params }); return method === "AppMageAccountRpc.status" ? status : { ok: true, started: true }; };
  app.view = "account";
  await app.loadAccount();
  assert.match(app.renderAvailable(), /installer-account-signin/);
  assert.match(app.renderNavigation(), /Not now/);
  status = { ...SIGNED_OUT, pending: true };
  await app.signInToAccount();
  clearTimeout(app._accountTimer);
  assert.deepEqual(calls.find((c) => c.method === "AppMageAccountRpc.signIn").params, { join: false, joinAtInstall: true });
  assert.match(app.renderAvailable(), /Finish signing in in the browser window/);
  status = SIGNED_IN;
  await app.loadAccount();
  assert.match(app.renderAvailable(), /Signed in as person@example\.invalid/);
  assert.match(app.renderNavigation(), /Continue/);
});

test("Try or Install: Try closes to the desktop, Install goes on in the same window, and the live note says nothing is kept", async t => {
  const { app, controls } = fixture(t);
  app.view = "try-or-install";
  const page = app.renderAvailable();
  assert.match(page, /installer-choose-try/);
  assert.match(page, /installer-choose-install/);
  assert.match(page, /data-testid="installer-live-note"/);
  assert.match(page, /are gone after a restart/);
  const install = await app.chooseInstall({});
  assert.equal(install.verification.passed, true);
  assert.equal(app.view, "how");
  assert.match(app.renderNavigation(), /data-installer-view="try-or-install"/, "Back from the install choices returns to Try or Install");
  app.view = "try-or-install";
  await app.chooseTry({});
  assert.deepEqual(controls, ["close"]);
  app.view = "language";
  await assert.rejects(app.chooseTry({}), { code: "CONTROL_NOT_ACTIONABLE" });
});

const DISK = { stableId: "d1", model: "Test SSD", size: 256e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], children: [], detectedOperatingSystems: [], estimatedFreeBytes: 256e9 };

test("signed in, step 2 is prefilled from the account and only signs in: Keep me signed in is Review's, not step 2's", async t => {
  const { app } = fixture(t);
  app.rpc = async () => SIGNED_IN;
  await app.loadAccount();
  app.disks = [DISK]; app.status = { available: true, portableSetupAvailable: true }; app.ensureChoice();
  app.view = "who";
  const form = app.renderAvailable();
  assert.match(form, /name="fullName" autocomplete="name" value="Test Person"/);
  assert.match(form, /name="username" autocomplete="username" value="test"/);
  // Homes are no longer encrypted with the password; the drive's encryption is Review's.
  assert.doesNotMatch(form, /Your home folder is encrypted with this password|installer-encryption-line/);
  assert.doesNotMatch(form, /installer-keep-signed-in|keepSignedIn/, "no second copy of the switch on step 2");
});

test("the installer's state for agents never carries the account", async t => {
  const { app } = fixture(t);
  app.rpc = async () => SIGNED_IN;
  await app.loadAccount();
  assert.doesNotMatch(JSON.stringify(app.installerState()), /person@example|Test Person/);
});

// "What comes with you" is no step any more; Review has one "Comes with you" row.
const WINDOWS = { ...DISK, stableId: "win", children: [{ type: "part", path: "/dev/sda1", parttype: "c12a7328-f81f-11d2-ba4b-00a0c93ec93b", size: 512e6 }, { type: "part", path: "/dev/sda3", fstype: "ntfs", size: 200e9 }],
  detectedOperatingSystems: [{ name: "Windows 11", partition: "/dev/sda3" }], estimatedFreeBytes: 300e9 };
const OLD = { ...DISK, stableId: "old", detectedOperatingSystems: [{ name: "AppMageOS", partition: "/dev/sdb2" }] };
const FILES = { folders: [{ name: "Documents", bytes: 2e9 }], totalBytes: 2e9, limitBytes: 8 * 1024 ** 3, fits: true };
const NO_FILES = { folders: [], totalBytes: 0, limitBytes: 8 * 1024 ** 3, fits: true };
const carryLine = html => html.match(/data-testid="installer-carry-line">([^<]*)</)?.[1];

function reviewing(app, { files = FILES, wifi = ["Home-5G"], choice = "erase:d1" } = {}) {
  app.disks = [DISK, WINDOWS, OLD]; app.status = { available: true, portableSetupAvailable: true }; app.ensureChoice();
  app.choiceId = choice;
  Object.assign(app.profile, { fullName: "A", username: "a", computerName: "a-pc", language: "en_US.UTF-8", keyboard: "us", timezone: "Asia/Kolkata" });
  app.carrySummary = { files, settings: { groups: 2 }, wifi: { networks: wifi.length, names: wifi }, apps: [] };
  app.carry = { files: filesCarryable(app.carrySummary), settings: true };
  app.view = "review"; app.plan = { id: "p", target: { size: 256e9 }, changes: [{ action: "create", type: "root", sizeBytes: 21e9 }, { action: "create", type: "var", sizeBytes: 40e9 }] };
}

test("there is no step 3 any more: how, who, review, 'Step n of 3', and Back from Review is step 2", t => {
  const { app } = fixture(t);
  app.status = { available: true }; app.view = "review";
  assert.equal(app.stepNumber(), 3);
  assert.match(app.renderStepCount(), /Step 3 of 3/);
  assert.match(app.renderNavigation(), /data-installer-view="who"/);
  assert.doesNotMatch(app.renderSteps(), /What comes with you/);
  app.view = "carry";
  assert.equal(app.isInstallStep(), false, "no carry view");
});

test("Review's Comes with you: one line with real values, and Change opens only the real choices in place", async t => {
  const { app } = fixture(t);
  app.rpc = async () => SIGNED_IN;
  await app.loadAccount();
  reviewing(app);
  let review = app.renderReviewStep();
  assert.equal(carryLine(review), "Your files (2 GB), Your settings, Wi-Fi (Home-5G), English · English (US) · Kolkata, signed in as person@example.invalid");
  assert.doesNotMatch(review, /data-testid="installer-carry-panel"/, "closed until Change");
  assert.doesNotMatch(review, /As shown at the top of this window/);
  app.carryOpen = true;
  review = app.renderReviewStep();
  assert.match(review, /aria-expanded="true"/);
  assert.match(review, /data-carry="files" checked/);
  assert.match(review, /data-carry="settings" checked/);
  assert.match(review, /id="installer-keep-signed-in" data-carry="keepSignedIn" checked/);
  assert.match(review, /Wi-Fi networks<\/strong><small>Home-5G/);
  assert.match(review, /data-installer-change="language"/, "the region values keep their Change");
  // No files saved, no Wi-Fi saved, signed out: those rows are not there at all.
  app.rpc = async () => SIGNED_OUT;
  await app.loadAccount();
  reviewing(app, { files: NO_FILES, wifi: [] });
  app.carryOpen = true;
  review = app.renderReviewStep();
  assert.doesNotMatch(review, /data-carry="files"|Wi-Fi networks|data-carry="keepSignedIn"|signed in as/);
  assert.match(review, /data-carry="settings" checked/);
  assert.equal(carryLine(review), "Your settings, English · English (US) · Kolkata");
  // Files over the limit: off, with the reason, and not in the line.
  reviewing(app, { files: { ...FILES, totalBytes: 9e9, fits: false } });
  app.carryOpen = true;
  review = app.renderReviewStep();
  assert.match(review, /data-carry="files"\s+disabled/);
  assert.match(review, /more than the 8\.6 GB that can be taken along/);
  assert.doesNotMatch(carryLine(review), /Your files/);
});

test("Keep me signed in is on Review on every install path through one switch; a kept account says why instead", async t => {
  const { app } = fixture(t);
  app.rpc = async () => SIGNED_IN;
  await app.loadAccount();
  for (const choice of ["erase:d1", "coexist:win", "reinstall-reset:old", "portable"]) {
    reviewing(app, { choice });
    app.carryOpen = true;
    assert.equal(app.selectedOption()?.id, choice);
    assert.equal((app.renderReviewStep().match(/data-carry="keepSignedIn"/g) || []).length, 1, choice);
    app.keepSignedIn = true;
    assert.equal(app.planProfile().keepSignedIn, true, choice);
    app.keepSignedIn = false;
    assert.equal(app.planProfile().keepSignedIn, false, choice);
    assert.match(carryLine(app.renderReviewStep()), /sign back in as person@example\.invalid/, choice);
    app.keepSignedIn = true;
  }
  reviewing(app, { choice: "reinstall-keep:old" });
  app.carryOpen = true;
  const kept = app.renderReviewStep();
  assert.doesNotMatch(kept, /data-carry="keepSignedIn"/);
  assert.match(kept, /this session&#39;s sign-in isn&#39;t added/);
  assert.equal(app.planProfile().keepSignedIn, undefined);
  // Signed out, no path sends it.
  app.rpc = async () => SIGNED_OUT;
  await app.loadAccount();
  reviewing(app, { choice: "portable" });
  assert.equal(app.planProfile().keepSignedIn, undefined);
});

test("a Comes with you switch makes a new plan with the choice; step 2's Continue goes straight to Review", async t => {
  const { app } = fixture(t);
  app.rpc = async () => SIGNED_IN;
  await app.loadAccount();
  reviewing(app);
  const calls = [];
  app.rpc = async (method, params) => { calls.push({ method, params }); return { id: `plan-${calls.length}`, target: { size: 256e9 }, recoveryKey: null }; };
  await app.changeCarry("keepSignedIn", false);
  assert.equal(calls.at(-1).params.profile.keepSignedIn, false);
  await app.changeCarry("settings", false);
  assert.deepEqual(calls.at(-1).params.profile.carry, { files: true, settings: false });
  assert.equal(app.view, "review");
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.match(text, /this\.view = "review";\s*this\.render\(\);\s*await this\.loadCarryOver\(\);/, "step 2's Continue reads what comes along, then makes the plan");
});

test("the USB drive's Review says exactly what happens: a new account there, the trial's files stay behind, the sign-in only when kept", async t => {
  const { app } = fixture(t);
  app.rpc = async () => SIGNED_IN;
  await app.loadAccount();
  reviewing(app, { choice: "portable" });
  let review = app.renderReviewStep();
  assert.match(carryLine(review), /^A new account on this USB drive, Wi-Fi \(Home-5G\), English · English \(US\) · Kolkata, signed in as person@example\.invalid$/);
  assert.match(review, /This USB drive gets a new account for you, with your files in its free space; the trial account is turned off\./);
  assert.match(review, /data-testid="installer-keep-files-left"[\s\S]*stay in the trial account, which is turned off on this USB drive/);
  assert.doesNotMatch(review, /sign-ins from this session are kept|Your files, apps and settings are saved/);
  app.keepSignedIn = false;
  assert.match(carryLine(app.renderReviewStep()), /sign back in as person@example\.invalid$/);
  reviewing(app, { choice: "portable", files: NO_FILES });
  assert.doesNotMatch(app.renderReviewStep(), /installer-keep-files-left/);
});

/** The key screen opened and closed with Hide. */
async function looked(app) {
  const old = globalThis.document, pressed = new Map();
  const node = sel => ({ sel, addEventListener(type, run) { if (type === "click") pressed.set(sel, run); }, focus() {}, remove() {}, setAttribute() {}, appendChild() {}, querySelectorAll: () => [], hidden: false });
  const root = { innerHTML: "", activeElement: null, querySelector: node, querySelectorAll: () => [], appendChild() {}, addEventListener() {} };
  globalThis.document = { activeElement: null, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, createElement: () => ({ ...node("host"), attachShadow: () => root }) };
  try {
    const shown = app.showRecoveryKey(app.plan);
    for (let i = 0; i < 20 && !pressed.has('[data-act="done"]'); i += 1) await new Promise(resolve => setImmediate(resolve));
    pressed.get('[data-act="done"]')();
    await shown;
  } finally { globalThis.document = old; }
}

test("a re-plan names the plan it replaces, so the daemon keeps its recovery key; a changed key is said only to someone who saw the earlier one", async t => {
  const { app } = fixture(t);
  app.rpc = async () => SIGNED_IN;
  await app.loadAccount();
  reviewing(app);
  const calls = [];
  const KEYS = ["cbfhrcvn", "dbfhrcvn", "ebfhrcvn"].map(first => `${first}-hdbrjjgf-ldglbvfe-dfjtbhul-ihtvcrdr-lhlbgjlj-ntgkuvtu-gcdthufe`);
  let next = { recoveryKeyChanged: false }, key = KEYS[0];
  app.rpc = async (method, params) => {
    if (method === "RecoveryKeyRpc.take") return { recoveryKey: key };
    if (!method.startsWith("InstallerRpc.")) return null; // the key's reveal is not this test's
    calls.push({ method, params });
    return { id: `plan-${calls.length}`, target: { size: 256e9 }, recoveryKey: { revealId: `r${calls.length}` }, ...next };
  };
  await app.createPlan();
  assert.equal(calls[0].params.profile.previousPlan, undefined, "the first plan replaces nothing");
  await app.changeCarry("settings", false);
  assert.equal(calls[1].params.profile.previousPlan, "plan-1");
  assert.ok(!JSON.stringify(calls[1].params).includes("r1"), "only the plan id goes back, never the key or its reveal id");
  assert.doesNotMatch(app.renderReviewStep(), /installer-recovery-key-changed/);
  // Another drive, a new key, but the earlier one was never shown: nothing to say.
  next = { recoveryKeyChanged: true }; key = KEYS[1];
  await app.changeCarry("settings", true);
  assert.equal(calls[2].params.profile.previousPlan, "plan-2");
  assert.doesNotMatch(app.renderReviewStep(), /installer-recovery-key-changed|Your recovery key changed/);
  // Shown (and so maybe saved to a USB drive), then a new key: Review says the earlier one won't work.
  await looked(app);
  next = { recoveryKeyChanged: true }; key = KEYS[2];
  await app.changeCarry("settings", false);
  assert.match(app.renderReviewStep(), /data-testid="installer-recovery-key-row"[\s\S]*data-testid="installer-recovery-key-changed"[^>]*>[\s\S]*Your recovery key changed — the earlier one won't work\./);
  // A key-keeping re-plan leaves the notice; looking at the new key ends it.
  next = { recoveryKeyChanged: false };
  await app.changeCarry("settings", true);
  assert.match(app.renderReviewStep(), /installer-recovery-key-changed/);
  await looked(app);
  assert.doesNotMatch(app.renderReviewStep(), /installer-recovery-key-changed/);
  // A refused re-plan keeps the lineage: the next one still names the last plan made.
  app.rpc = async () => { throw Object.assign(new Error("x"), { code: "TARGET_TOO_SMALL" }); };
  app.showError = async () => {};
  await app.createPlan();
  assert.equal(app.planProfile().previousPlan, "plan-5");
});

test("Comes with you opened: the page scrolls, not a box inside the row, and the choices are brought into view", t => {
  const { app } = fixture(t);
  assert.equal(typeof app.fitCarryPanel, "undefined", "no bounded panel");
  const scrolled = [];
  const panel = { scrollIntoView: options => scrolled.push(options), style: {} };
  app.workspaceHost = { ...app.workspaceHost, querySelector: sel => (sel === "#installer-carry-panel" ? panel : null) };
  const media = { matches: false };
  const oldWindow = globalThis.window;
  globalThis.window = { ...(oldWindow || {}), matchMedia: () => media };
  t.after(() => { globalThis.window = oldWindow; });
  app.revealCarryPanel();
  media.matches = true; // reduced motion: no animation
  app.revealCarryPanel();
  assert.deepEqual(scrolled, [{ block: "nearest", behavior: "smooth" }, { block: "nearest", behavior: "auto" }]);
  assert.equal(panel.style.maxBlockSize, undefined, "never capped");
  const source = readFileSync(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8"); // toString() is reformatted by the runtime
  assert.match(source, /onToggle: \(\) => \{ this\.carryOpen = !this\.carryOpen; this\.render\(\); if \(this\.carryOpen\) this\.revealCarryPanel\(\); \}/);
  // WebKitGTK drew the opened panel blank: its nested grid rows were sized from a near-zero width
  // (rows 463 to 798 px tall, text at the top) inside the capped box. Flex from the row down.
  const css = OsInstallerApp.styles;
  for (const rule of ["div.installer-carry-panel", ".installer-carry-list", ".installer-carry-row", ".installer-carry-region", "div.installer-summary-carry.is-open"]) {
    const body = css.match(new RegExp(`${rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`))?.[1];
    assert.ok(body, rule);
    assert.match(body, /display: flex/, `${rule} is flex`);
    assert.doesNotMatch(body, /display: grid|grid-template|overflow-y|max-block-size/, `${rule}: no grid, no scroll box of its own`);
  }
});

test("Review stays compact with Comes with you open (measured live by tests/ui/eval/installer-account-step-fit.js)", () => {
  const css = OsInstallerApp.styles;
  assert.match(css, /\.installer-carry-row \{[^}]*padding: 3px 12px/);
  assert.match(css, /\.installer-summary-carry\.is-open > dd > span \{[^}]*clip-path/, "open, the line is for assistive technology only");
  assert.match(css, /\.installer-carry-list \{[^}]*list-style: none/);
  assert.doesNotMatch(css, /\.installer-keep-signed-in/, "the step 2 row is gone");
});
