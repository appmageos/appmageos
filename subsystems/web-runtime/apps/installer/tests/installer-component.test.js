import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

const originals = new WeakMap();
function fixture(t) {
  // A test may build several windows: each is torn down with its own globals, then the real ones return.
  if (!originals.has(t)) originals.set(t, { window: globalThis.window, document: globalThis.document, style: Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles") });
  const { window: oldWindow, document: oldDocument, style } = originals.get(t);
  const ownWindow = new EventTarget(), ownDocument = { removeEventListener() {}, createElement() { return {}; } };
  globalThis.window = ownWindow; globalThis.document = ownDocument;
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  t.after(() => {
    globalThis.window = ownWindow; globalThis.document = ownDocument;
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
      globalThis.window = oldWindow; globalThis.document = oldDocument;
    }
  });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "installer-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  let button;
  app.workspaceHost = { html: "", set innerHTML(value) {
    this.html = value;
    button = new EventTarget(); Object.assign(button, { dataset: { installerView: "language" }, setAttribute() {}, removeAttribute() {}, isConnected: true });
  }, querySelector() { return null; }, querySelectorAll(selector) {
    return selector === "[data-installer-view]" && app.status?.available && app.view === "welcome" ? [button] : [];
  }, contains(element) { return element === button; } };
  return { app, button: () => button };
}

const ERASE_DISK = { stableId: "disk-1", model: "Test SSD", size: 256e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], children: [], detectedOperatingSystems: [], estimatedFreeBytes: 256e9 };

test("Opened from its icon after Language, region and time was confirmed, the installer starts at step 1 with the recommended way preselected; state holds no secrets", async t => {
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const kept = new Map([["appmage.installer.region-confirmed", "1"]]);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, String(value)) } });
  t.after(() => { if (oldStorage) Object.defineProperty(globalThis, "localStorage", oldStorage); else delete globalThis.localStorage; });
  const { app } = fixture(t); app.status = { available: true, portableSetupAvailable: true };
  app.disks = [ERASE_DISK]; app.ensureChoice();
  assert.equal(app.view, "how");
  assert.equal(app.choiceId, "erase:disk-1", "a drive install is recommended over the USB drive");
  assert.match(app.renderAvailable(), /data-testid="installer-how-step"[\s\S]*value="erase:disk-1" checked/);
  assert.match(app.renderNavigation(), /id="installer-how-continue"/);
  assert.match(app.renderNavigation(), /data-installer-view="language"/, "Back from step 1 opens Language, region and time");
  Object.assign(app.profile, { password: "synthetic-secret", fullName: "Synthetic Name" });
  const summary = JSON.stringify(app.installerState());
  for (const secret of ["synthetic-secret", "Synthetic Name"]) assert.equal(summary.includes(secret), false);
  assert.equal(app.installerState().step, 1); assert.equal(app.installerState().choice, "erase");
  await assert.rejects(app.chooseInstall({}), { code: "CONTROL_NOT_ACTIONABLE" });
});

test("Installer helpers extract without execution and disposal closes state/timers/bindings", async t => {
  const { app } = fixture(t);
  const extracted = await extractComponentCapabilities(fileURLToPath(new URL("../src/client/components/OsInstallerApp.js", import.meta.url)),
    fileURLToPath(new URL("../../../../../", import.meta.url)), { packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url)) });
  assert.deepEqual(extracted.gaps, []); assert.deepEqual(extracted.commands.map(item => item.id).sort(), ["installer.carry.set", "installer.first-run.install", "installer.first-run.try", "installer.page.back", "installer.page.continue", "installer.refresh", "installer.region.set"]); assert.equal(extracted.states.length, 1);
  assert.equal(app._installerObservers.size, 1);
  app.showcaseTimer = setInterval(() => assert.fail("disposed showcase must not tick"), 1000);
  const retained = app.chooseInstall; app.destroy();
  assert.equal(app.showcaseTimer, null); assert.equal(app._installerObservers.size, 0);
  assert.throws(() => retained.call(app, {}), { code: "CONTRACT_CLOSED" });
  app.workspaceHost = null; app.createShell = () => assert.fail("late render must not recreate UI");
  app.render();
});

test("Back is disabled while the plan is being made, and nothing navigates over a running install", t => {
  const { app } = fixture(t); app.status = { available: true };
  app.view = "review";
  app.busy = false; assert.doesNotMatch(app.renderNavigation(), /class="installer-back"[^>]*disabled/);
  app.busy = true; assert.match(app.renderNavigation(), /class="installer-back"[^>]*disabled/);
  app.view = "review"; app.plan = { id: "p" }; app.showcaseTimer = 1;
  assert.equal(app.isShowingInstallProgress(), true); assert.equal(app.renderNavigation(), "");
  app.showcaseTimer = null;
});

test("A reopened installer returns to the progress of a running installation", async t => {
  const { app } = fixture(t); app.status = { available: true }; app.view = "how";
  const progress = { running: true, complete: false, stepIndex: 2, stepTotal: 7, label: "Copying the system", percent: 30 };
  let polls = 0;
  const methods = [];
  app.rpc = async method => {
    methods.push(method);
    assert.equal(method, "InstallerRpc.getExecutionProgress");
    polls += 1;
    return polls < 2 ? progress : { ...progress, running: false, complete: true, success: true, result: { rebootRequired: true } };
  };
  const running = app.resumeRunningExecution();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.busy, true); assert.equal(app.resumedExecution, true);
  assert.equal(app.isShowingInstallProgress(), true);
  assert.doesNotMatch(app.renderNavigation(), /installer-back|installer-button/, "no Back or forward navigation over a running install");
  app.view = "who"; assert.doesNotMatch(app.renderNavigation(), /installer-back/); app.view = "how";
  assert.match(app.renderAvailable(), /installer-progress/);
  await running;
  assert.equal(app.installComplete, true); assert.equal(app.busy, false); assert.equal(app.resumedExecution, false);
  // Completion never unmounts or powers off the stick the live system runs from.
  // The Done screen lists the open windows (DesktopWindowRpc.listWindows); nothing else is called.
  assert.deepEqual([...new Set(methods)].filter(method => method !== "DesktopWindowRpc.listWindows"), ["InstallerRpc.getExecutionProgress"]);
});

test("The progress is the daemon's one number, capped at 100, and a standstill is explained", async t => {
  const { app } = fixture(t); app.status = { available: true };
  const show = progress => { app.installProgress = { running: true, complete: false, stepIndex: 2, stepTotal: 6, label: "Writing system image", percent: 41, ...progress }; return app.renderInstallProgress(); };
  const moving = show({ idleSeconds: 3, activity: "writing" });
  assert.match(moving, /inline-size:41%/); assert.match(moving, /— 41%/);
  assert.doesNotMatch(moving, /installer-standstill/);
  assert.match(show({ percent: 120 }), /inline-size:100%/);
  assert.match(show({ idleSeconds: 9, activity: "writing" }), /installer-standstill[\s\S]*take more data/);
  assert.match(show({ idleSeconds: 9, activity: "flushing" }), /finish writing/);
  const long = show({ idleSeconds: 185, activity: "working" });
  assert.match(long, /Its progress can(&#39;|'|&apos;)t be measured/); assert.match(long, /No change for (3|\{minutes\}) minutes/);
  assert.match(long, /— 41%/, "the number itself never moves on its own");
  // Before the work is known there is no number at all.
  assert.doesNotMatch(show({ stepIndex: 0, stepTotal: 0, percent: 0 }), /installer-progress-bar-fill/);
});

test("A window opened during an installation never draws a setup page first (test VM, 2026-12-17)", async t => {
  const { app } = fixture(t); app.status = null; app.firstRun = true; app.view = "language";
  const drawn = [];
  const render = app.render.bind(app);
  app.render = () => { if (app.status?.available) drawn.push(app.renderAvailable()); return render(); };
  app.rpc = async method => {
    if (method === "InstallerRpc.getStatus") return { available: true };
    if (method === "InstallerRpc.getExecutionProgress") return { running: true, complete: false, stepIndex: 2, stepTotal: 7, label: "Writing system image", percent: 42 };
    return [];
  };
  await app.refresh();
  assert.ok(drawn.length > 0);
  for (const html of drawn) {
    assert.match(html, /— 42%/, "the installer's own number from the first draw");
    assert.doesNotMatch(html, /installer-language-form/);
  }
  assert.equal(app.renderNavigation(), "", "no live Continue button");
});

test("No answer about a running installation says it is checking, never a setup page or Continue", async t => {
  const { app } = fixture(t); app.status = null; app.firstRun = true; app.view = "language";
  const drawn = []; let asked = 0;
  const render = app.render.bind(app);
  app.render = () => { drawn.push({ ready: Boolean(app.status), checking: app.checkingInstall }); return render(); };
  app.rpc = async method => {
    if (method === "InstallerRpc.getStatus") return { available: true };
    if (method === "InstallerRpc.getExecutionProgress") {
      asked += 1;
      if (asked <= 3) throw new Error("The installer could not finish this step.");
      return { running: true, complete: false, stepIndex: 2, stepTotal: 7, label: "Writing system image", percent: 42 };
    }
    return [];
  };
  const ask = app.runningExecution.bind(app);
  app.runningExecution = () => ask({ intervalMs: 1, deadlineMs: 60000 });
  await app.refresh();
  assert.equal(asked, 4);
  assert.ok(drawn.some(d => d.checking === "checking"));
  // render() draws a page and its navigation only once the status is set: never before the answer.
  assert.ok(drawn.slice(0, -1).every(d => !d.ready || app.resumedExecution));
  assert.equal(app.resumedExecution, true); assert.match(app.renderAvailable(), /— 42%/); assert.equal(app.renderNavigation(), "");
  app.checkingInstall = "checking"; assert.match(app.renderCheckingInstall(), /Checking whether an installation/);
  assert.doesNotMatch(app.renderCheckingInstall(), /Continue|Check again/);
  app.checkingInstall = "late"; assert.match(app.renderCheckingInstall(), /isn(&#39;|'|&apos;)t answering yet[\s\S]*Check again/);
});

test("A window reopened while the installer doesn't answer is shown and says it is checking (test VM, 2026-12-17)", async t => {
  const { app } = fixture(t); app.status = null; app.firstRun = true; app.view = "language"; app._installerLoaded = false;
  // Defined, not assigned: another test file in the same run may have left a real document, whose root is read-only.
  for (const [owner, name, value] of [[globalThis, "localStorage", { getItem: () => null, setItem() {} }], [document, "documentElement", { setAttribute() {} }]]) {
    const before = Object.getOwnPropertyDescriptor(owner, name);
    Object.defineProperty(owner, name, { value, configurable: true, writable: true });
    t.after(() => { if (before) Object.defineProperty(owner, name, before); else delete owner[name]; });
  }
  const started = [];
  app.createShell = () => {}; app.workspaceHost.classList = { add() {} }; app.syncWindowTitle = () => {};
  // The shared shell's own start (title, window controls) needs a real page: not what is tested here.
  const shell = Object.getPrototypeOf(OsInstallerApp.prototype), shellStart = shell.initialize;
  shell.initialize = async () => {}; t.after(() => { shell.initialize = shellStart; });
  for (const step of ["resumeRunningExecution", "networkModel", "watchAccount", "loadLiveState"]) app[step] = () => { started.push(step); };
  let answer = false;
  app.rpc = async method => {
    if (method === "InstallerRpc.getStatus") return { available: true };
    if (method !== "InstallerRpc.getExecutionProgress") return [];
    if (!answer) throw new Error("no answer");
    return { running: true, complete: false, stepIndex: 2, stepTotal: 7, label: "Writing system image", percent: 42 };
  };
  const ask = app.runningExecution.bind(app);
  app.runningExecution = () => ask({ intervalMs: 5, deadlineMs: 60000 });
  // The layout adds the page to the window when initialize() returns: it must return without an answer.
  const shown = await Promise.race([app.initialize().then(() => true), new Promise(resolve => setTimeout(resolve, 3000, false))]);
  assert.equal(shown, true, "the window stays empty while the installer doesn't answer");
  assert.match(app.workspaceHost.html, /installer-checking[\s\S]*Checking whether an installation is already running/);
  assert.doesNotMatch(app.workspaceHost.html, /installer-language-form|installer-forward|Continue/);
  assert.equal(app._installerLoaded, false); assert.deepEqual(started, []);
  answer = true;
  while (!app._installerLoaded) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(started.filter(step => step === "resumeRunningExecution").length, 1, "started once, after the answer");
  assert.equal(app.resumedExecution, true); assert.match(app.renderAvailable(), /— 42%/);
});

test("Contact lost during an installation asks again before it reports anything", async t => {
  for (const [answer, expected] of [
    [{ running: true, complete: false, stepIndex: 2, stepTotal: 7, label: "Writing system image", percent: 50 }, "progress"],
    [{ running: false, complete: true, success: true, result: { rebootRequired: true } }, "complete"],
    [{ running: false, complete: false }, "error"]]) {
    const { app } = fixture(t); app.status = { available: true }; app.view = "review"; app.plan = { id: "p" };
    const errors = []; app.showError = async message => { errors.push(message); };
    let resumed = 0;
    app.resumeRunningExecution = async () => { resumed += 1; };
    app.pollExecutionProgress = async () => { throw Object.assign(new Error("Lost contact with the installer"), { code: "INSTALLER_LOST" }); };
    app.rpc = async method => method === "InstallerRpc.executePlan" ? { started: true }
      : method === "InstallerRpc.getStatus" ? { available: true } : method === "InstallerRpc.getExecutionProgress" ? answer : [];
    await app.executePlanNow("p");
    assert.equal(resumed, expected === "progress" ? 1 : 0, expected);
    assert.equal(Boolean(app.installComplete), expected === "complete", expected);
    assert.equal(errors.length, expected === "error" ? 1 : 0, expected);
  }
});

test("An expired plan is renewed with a plain notice, never an error, and waits for Install now again", async t => {
  const now = Math.floor(Date.now() / 1000);
  // Left open before the confirmation, left open on the confirmation, and expired only for the daemon (clock set).
  for (const [name, expiresAt, whileConfirming, daemon] of [["on Review", now - 1, null, false], ["on the confirmation", now + 600, now - 1, false], ["in the daemon", now + 600, null, true]]) {
    const { app } = fixture(t); app.status = { available: true }; app.view = "review"; app.plan = { id: "old", expiresAt };
    const errors = []; app.showError = async message => { errors.push(message); };
    const executed = []; let confirmed = 0; let made = 0;
    app.selectedOption = () => ({ kind: "erase" });
    app.installConfirmation = () => ({ title: "?" });
    app.confirmInstall = async () => { confirmed += 1; if (whileConfirming) app.plan.expiresAt = whileConfirming; return true; };
    app.render = () => {};
    app.createPlan = async () => { made += 1; app.plan = { id: "new", expiresAt: now + 600 }; app.view = "review"; };
    app.rpc = async (method, params) => { if (method === "InstallerRpc.executePlan") { executed.push(params.planId); if (daemon) throw Object.assign(new Error("PLAN_EXPIRED"), { code: "PLAN_EXPIRED" }); } return []; };
    await app.installNow();
    assert.equal(made, 1, name); assert.equal(app.plan.id, "new", name); assert.equal(app.busy, false, name);
    assert.deepEqual(errors, [], name); assert.deepEqual(executed, daemon ? ["old"] : [], name);
    assert.equal(confirmed, name === "on Review" ? 0 : 1, name);
    assert.match(app.planNotice, /open for a while[\s\S]*Nothing has been installed yet/, name);
  }
});

test("Opening the installer with nothing running stays on step 1", async t => {
  const { app } = fixture(t); app.status = { available: true }; app.view = "how";
  app.rpc = async () => ({ running: false, complete: false });
  await app.resumeRunningExecution();
  assert.equal(app.busy, false); assert.equal(app.resumedExecution, false); assert.equal(app.view, "how");
});

test("A live boot's first open during a running install shows the progress, not the first screen", async t => {
  const { app } = fixture(t); app.status = { available: true };
  app.firstRun = true; app.view = "language";
  const progress = { running: true, complete: false, stepIndex: 1, stepTotal: 5, label: "Copying system files" };
  let polls = 0;
  app.rpc = async () => { polls += 1; return polls < 3 ? progress : { ...progress, stepIndex: 5, running: false, complete: true, success: true }; };
  const fast = app.pollExecutionProgress.bind(app);
  app.pollExecutionProgress = () => fast({ intervalMs: 0 });
  const running = app.resumeRunningExecution();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(app.renderAvailable(), /installer-progress/);
  assert.doesNotMatch(app.renderAvailable(), /installer-language-form/);
  assert.equal(app.renderNavigation(), "");
  await running;
  assert.equal(app.installComplete, true);
});

// "complete" only after the daemon confirms the final step.
function fastPolls(app) {
  const poll = app.pollExecutionProgress.bind(app);
  app.pollExecutionProgress = (options = {}) => poll({ intervalMs: 0, ...options });
}

test("Portable setup polls the daemon and shows completion only after it confirms the final step", async t => {
  const { app } = fixture(t); app.status = { available: true, portableSetupAvailable: true }; app.view = "review";
  app.choiceId = "portable"; app.plan = { id: "portable-plan" };
  app.confirmDialog = async () => true; // "Set up this USB drive" in the one confirmation
  fastPolls(app);
  app.showError = async message => assert.fail(`unexpected error: ${message}`);
  const progress = { running: true, complete: false, stepIndex: 3, stepTotal: 5, label: "Saving your session to the drive" };
  let polls = 0, completeSeenBeforeConfirm = false;
  app.rpc = async method => {
    if (method === "InstallerRpc.executePortablePlan") return { started: true };
    if (method === "DesktopWindowRpc.listWindows") return [];
    assert.equal(method, "InstallerRpc.getExecutionProgress");
    polls += 1;
    if (app.installComplete) completeSeenBeforeConfirm = true;
    if (polls === 1) assert.equal(app.isShowingInstallProgress(), true, "portable setup shows the live progress screen");
    return polls < 3 ? progress : { ...progress, stepIndex: 5, running: false, complete: true, success: true, result: { rebootRequired: true } };
  };
  await app.installNow();
  assert.equal(polls, 3, "the portable path polls progress instead of trusting {started: true}");
  assert.equal(completeSeenBeforeConfirm, false);
  assert.equal(app.installComplete, true); assert.equal(app.portableComplete, true); assert.equal(app.rebootRequired, true);
  assert.equal(app.busy, false); assert.equal(app.portableExecution, false); assert.equal(app.showcaseTimer, null);
});

test("A lost progress poll mid-install is lost contact, never success", async t => {
  const { app } = fixture(t); app.status = { available: true };
  const progress = { running: true, complete: false, stepIndex: 3, stepTotal: 7, label: "Copying system files", percent: 40 };
  let polls = 0;
  app.rpc = async () => { polls += 1; if (polls === 1) return progress; throw new Error("connection reset"); };
  await assert.rejects(app.pollExecutionProgress({ intervalMs: 0, maxLostPolls: 3 }), error => {
    assert.equal(error.code, "INSTALLER_LOST"); assert.match(error.message, /Lost contact with the installer/); return true;
  });
  assert.equal(polls, 4, "retries before giving up");
  // A restarted service that reports nothing running and nothing complete is lost contact too.
  polls = 0; app.installProgress = null;
  app.rpc = async () => { polls += 1; return polls === 1 ? progress : { running: false, complete: false, stepIndex: 3, stepTotal: 7 }; };
  await assert.rejects(app.pollExecutionProgress({ intervalMs: 0, maxLostPolls: 2 }), { code: "INSTALLER_LOST" });
});

test("A transient lost poll is retried and the install continues", async t => {
  const { app } = fixture(t); app.status = { available: true };
  const step = i => ({ running: true, complete: false, stepIndex: i, stepTotal: 5, label: "x" });
  const replies = [step(1), new Error("timeout"), step(2), { ...step(5), running: false, complete: true, success: true, result: { rebootRequired: true } }];
  app.rpc = async () => { const next = replies.shift(); if (next instanceof Error) throw next; return next; };
  assert.deepEqual(await app.pollExecutionProgress({ intervalMs: 0, maxLostPolls: 2 }), { rebootRequired: true });
});

test("A lost poll right after the final working step is the service stopping itself on success", async t => {
  const { app } = fixture(t); app.status = { available: true };
  for (const [stepIndex, stepTotal] of [[6, 7], [4, 5], [6, 6]]) {
    let polls = 0; app.installProgress = null;
    app.rpc = async () => { polls += 1; if (polls === 1) return { running: true, complete: false, stepIndex, stepTotal, label: "Configuring boot menu" }; throw new Error("service stopped"); };
    assert.deepEqual(await app.pollExecutionProgress({ intervalMs: 0, maxLostPolls: 5 }), { rebootRequired: true });
    assert.equal(polls, 2);
  }
});

test("A daemon-reported failure is a translated sentence, not the raw daemon error", async t => {
  const { app } = fixture(t); app.status = { available: true };
  app.rpc = async () => ({ running: false, complete: true, success: false, error: "sgdisk: exit 4 /dev/sda" });
  await assert.rejects(app.pollExecutionProgress({ intervalMs: 0 }), error => {
    assert.equal(error.code, "INSTALL_FAILED"); assert.doesNotMatch(error.message, /sgdisk|\/dev\//); return true;
  });
});

// Errors reach the page as codes and show a translated sentence, never the daemon's text.
import { readFile } from "node:fs/promises";
import { INSTALLER_ERROR_CODES, installerErrorMessage } from "../src/client/components/installerErrors.js";
import { renderComesWithYou } from "../src/client/components/ComesWithYou.js";

test("A planning refusal shows the sentence for its code, not the daemon's message", async t => {
  const { app } = fixture(t); app.status = { available: true };
  app.disks = [ERASE_DISK]; app.ensureChoice(); app.view = "review";
  app.profile.timezone = "Europe/London"; // a plan needs a time zone (no plan is asked for without one)
  const shown = [];
  app.showError = async message => { shown.push(message); };
  app.rpc = async () => { throw Object.assign(new Error("TARGET_TOO_SMALL: /dev/sda is 16 GiB, erofs slots need 21.25 GiB"), { code: "TARGET_TOO_SMALL" }); };
  await app.createPlan();
  assert.equal(app.view, "who", "a refused plan goes back to step 2 (there is no step 3 any more)");
  assert.deepEqual(shown, ["This drive is too small for AppMageOS. Choose a drive of at least 40 GB."]);
  app.rpc = async () => { throw new Error("Traceback: sgdisk exit 4 /dev/sda"); };
  await app.createPlan();
  assert.doesNotMatch(shown[1], /sgdisk|\/dev\/|Traceback/);
  assert.match(shown[1], /Restart the computer from the USB stick and try again/);
});

test("A failed installation shows the sentence for the daemon's code", async t => {
  const { app } = fixture(t); app.status = { available: true };
  app.rpc = async () => ({ running: false, complete: true, success: false, error: "ACCOUNT_EXISTS" });
  await assert.rejects(app.pollExecutionProgress({ intervalMs: 0 }), error => {
    assert.equal(error.code, "ACCOUNT_EXISTS"); assert.match(error.message, /already holds an account/); return true;
  });
});

test("A new password needs 10 characters; re-entering a partly set-up account's password needs only one", async t => {
  const { app } = fixture(t); app.status = { available: true };
  assert.equal(app.passwordMinimum(), 10);
  app.rpc = async () => ({ running: false, complete: true, success: false, error: "ACCOUNT_PASSWORD_MISMATCH" });
  await assert.rejects(app.pollExecutionProgress({ intervalMs: 0 }), error => error.code === "ACCOUNT_PASSWORD_MISMATCH");
  assert.equal(app.passwordMinimum(), 1);
});

test("Every code the installer service sends has its own sentence", async () => {
  const daemon = await readFile(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-installerd.py", import.meta.url), "utf8");
  const ctl = await readFile(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-installerctl", import.meta.url), "utf8");
  const service = await readFile(new URL("../src/server/services/InstallerService.js", import.meta.url), "utf8");
  const partitions = await readFile(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage_manual_partitions.py", import.meta.url), "utf8");
  // What stops a plan, or must be known about it, when the person chooses partitions.
  const sent = new Set([...partitions.matchAll(/(?:PartitionError\(|problems\.append\(\{"code": |code = |else )"([A-Z][A-Z0-9_]{2,63})"/g)].map(match => match[1]));
  assert.ok(sent.size >= 9, `found only ${sent.size} partition codes`);
  for (const source of [daemon, ctl, service]) {
    for (const match of source.matchAll(/(?:InstallerError|ProfileError|bus_error|fail|error_code\([^,]+,)\(?\s*"([A-Z][A-Z0-9_]{2,63})"/g)) sent.add(match[1]);
    for (const match of source.matchAll(/(?:code: |return )"([A-Z][A-Z0-9_]{2,63})"/g)) sent.add(match[1]);
    for (const match of source.matchAll(/\? "([A-Z][A-Z0-9_]{2,63})" : "([A-Z][A-Z0-9_]{2,63})"/g)) { sent.add(match[1]); sent.add(match[2]); }
  }
  assert.ok(sent.size > 30, `found only ${sent.size} codes`);
  const missing = [...sent].filter(code => !INSTALLER_ERROR_CODES.includes(code));
  assert.deepEqual(missing, []);
  assert.equal(installerErrorMessage({ code: "SOMETHING_NEW", message: "raw /dev/sda" }).includes("/dev/"), false);
});

// image-size-and-partition-layout.md §5.5: the live system running from the chosen drive has its own
// sentence (what happened, and to restart from the stick), not "this drive can't be used".
test("A drive the live system runs from gets its own refusal sentence", () => {
  const sentence = installerErrorMessage({ code: "INSTALLER_RUNNING_FROM_TARGET", message: "root is on /dev/vda" });
  assert.equal(sentence, "AppMageOS is running from this drive, so it can't be installed on it. Restart the computer from the AppMageOS USB stick, or choose another drive.");
  assert.notEqual(sentence, installerErrorMessage({ code: "TARGET_NOT_ELIGIBLE" }));
});

// A failed install once showed "appmage-userctl create failed (exit 6): … no-space".
// Every failure dialog has a title saying what went wrong, a translated sentence with the next step,
// and never the daemon's own text.
test("A failed install or USB setup shows a titled sentence, never the daemon's text", async t => {
  const { app } = fixture(t);
  const shown = [];
  app.alertDialog = async (message, options) => { shown.push({ message, title: options.title, primary: options.labels?.primary }); };
  const raw = "appmage-userctl create failed (exit 6): no-space";
  app.plan = { id: "p-usb" };
  app.rpc = async method => {
    if (method === "InstallerRpc.executePortablePlan") throw Object.assign(new Error(raw), { code: "ACCOUNT_CREATE_FAILED" });
    return {};
  };
  await app.startPortableSetup();
  assert.deepEqual(shown.pop(), { title: "This USB drive wasn't set up", primary: "Close",
    message: "Your account couldn't be made on this USB drive, so it wasn't set up. Restart from the drive and try again. If it happens again, use a larger drive." });
  assert.equal(app.portableComplete, false);

  app.plan = { id: "p-disk" };
  app.rpc = async method => method === "InstallerRpc.executePlan" ? { started: true }
    : method === "InstallerRpc.getExecutionProgress" ? { complete: true, success: false, error: raw } : {};
  await app.executePlanNow("p-disk");
  const failed = shown.pop();
  assert.equal(failed.title, "The installation didn't finish");
  assert.equal(failed.message, installerErrorMessage({ code: "INSTALL_FAILED" }));
  assert.equal(app.installComplete, false);
  for (const words of [failed, ...shown]) assert.doesNotMatch(`${words.title} ${words.message}`, /appmage-|exit \d|no-space|\/dev\//);
});

test("The completion screen asks to remove the USB stick after a disk install, not after portable setup", t => {
  const { app } = fixture(t);
  app.installComplete = true; app.rebootRequired = true;
  assert.match(app.renderCompleteOverlay(), /Remove the USB stick once the screen goes dark/);
  assert.doesNotMatch(app.renderCompleteOverlay(), /safe to remove/);
  app.portableComplete = true;
  assert.doesNotMatch(app.renderCompleteOverlay(), /Remove the USB stick/);
});

test("Set up with a code is gone everywhere, development images included", t => {
  const { app } = fixture(t);
  for (const status of [{ available: true, mode: "live" }, { available: true, mode: "development" }, { available: true, mode: "live", managedInstallAvailable: true }]) {
    app.status = status;
    assert.doesNotMatch(app.renderHowStep(), /data-installer-view="automated"|Set up with a code/);
  }
});

test("Install now's confirmation names the action, Cancel stops everything, and copy has no jargon", async t => {
  const { app } = fixture(t); app.status = { available: true, mode: "live", portableSetupAvailable: false, portableSetupReason: "data-partition-not-mounted" };
  app.disks = [ERASE_DISK]; app.ensureChoice(); app.plan = { id: "plan", target: { size: ERASE_DISK.size } };
  let labels = null;
  const calls = [];
  app.rpc = async method => { calls.push(method); return {}; };
  app.destructiveDialog = async (_message, options) => { labels = options.labels; return false; };
  await app.installNow();
  assert.equal(labels.primary, "Erase and install");
  assert.deepEqual(calls, [], "Cancel: nothing is asked of the daemon");
  assert.equal(app.busy, false);
  const source = await readFile(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  // The key screen on Review is shown and hidden (never a gate); in a live session it is not a file.
  assert.match(source, /doneLabel: this\.t\("Hide"\)/);
  assert.match(source, /inMemory: true/);
  const showcase = await readFile(new URL("../src/client/components/featureShowcase.js", import.meta.url), "utf8");
  const panel = await readFile(new URL("../src/client/components/CoexistencePanel.js", import.meta.url), "utf8");
  app.disks = [ERASE_DISK, { ...ERASE_DISK, stableId: "small", eligible: false, ineligibleReasons: ["too-small", "read-only", "missing-stable-identity"] }];
  app.ensureChoice();
  const carry = renderComesWithYou({ summary: { files: { folders: [{ name: "Documents", bytes: 3e9 }], totalBytes: 3e9, limitBytes: 8 * 1024 ** 3, fits: true }, settings: { groups: 2 }, wifi: { networks: 1, names: ["Home-5G"] }, apps: ["Editor"] }, choice: { files: true, settings: true }, open: true });
  const visible = [app.renderTryOrInstall(), app.renderHowStep(), carry, showcase, panel].join("\n")
    .split("\n").filter(line => !/^\s*\/\//.test(line)).join("\n");
  assert.doesNotMatch(visible, /erofs|subsystems|system slots|writable AppMageOS live media|\/var\b| -- |GiB/i);
});

test("The installer draws the app title bar with window buttons, like every other app", t => {
  // Its own process, launched --client-decorated: the page's bar is the only title bar it has.
  const { app } = fixture(t);
  assert.notEqual(app.config.windowControls, false, "minimize, maximize and close are the shared TitlebarControls");
  assert.deepEqual(app.config.titlebar, { title: { text: "Install AppMageOS" } });
  assert.doesNotMatch(OsInstallerApp.styles, /^\s*\.oas-chrome\s*\{\s*display:\s*none/m, "the app bar is never hidden");
  // Closing from the bar's close button still runs the window's close handlers (the notice that
  // the installation goes on comes from InstallerRpc.windowClosed).
  assert.equal(typeof app.noteWindowClosed, "function");
});
