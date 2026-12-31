// Install flow, 2026-12-16: the installer's three steps (How to install, Your account, Review with its
// "Comes with you" row), the Language, region and time page's network and battery lines, drive reasons and the Done screen's windows.
import test from "node:test";
import assert from "node:assert/strict";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";
import { installOptions, renderInstallOptions } from "../src/client/components/InstallOptions.js";
import { attachStrategyEvents, canConfirmStrategy, defaultStrategy, renderStrategyForm } from "../src/client/components/CoexistencePanel.js";
import { diskReasonText } from "../src/client/components/DiskTargetSelector.js";
import { renderComesWithYou, comesWithYouLine, filesCarryable } from "../src/client/components/ComesWithYou.js";
import { renderNetworkLine, renderBatteryWarning, batteryLow, localeFor } from "../src/client/components/BeforeYouStart.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const ESP = { type: "part", path: "/dev/sda1", parttype: "c12a7328-f81f-11d2-ba4b-00a0c93ec93b", size: 512e6 };
const disk = (over = {}) => ({ stableId: "d1", model: "Test SSD", size: 512e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], removable: false,
  children: [], detectedOperatingSystems: [], estimatedFreeBytes: 512e9, ...over });
const WINDOWS = disk({ stableId: "win", children: [ESP, { type: "part", path: "/dev/sda3", fstype: "ntfs", size: 200e9 }],
  detectedOperatingSystems: [{ name: "Windows 11", partition: "/dev/sda3" }], estimatedFreeBytes: 300e9 });
const APPMAGE = disk({ stableId: "old", detectedOperatingSystems: [{ name: "AppMageOS", partition: "/dev/sdb2" }] });
const USB = disk({ stableId: "usb", removable: true, eligible: false, ineligibleReasons: ["running-system-source"] });

test("step 1 offers each way to install with the recommended one first in line", () => {
  const order = disks => installOptions(disks, { portableSetupAvailable: true }).options.find(o => o.recommended).kind;
  assert.equal(order([disk(), WINDOWS, APPMAGE]), "reinstall-keep");
  assert.equal(order([disk(), WINDOWS]), "coexist");
  assert.equal(order([disk({ removable: true, stableId: "ext" }), disk()]), "erase");
  assert.equal(installOptions([disk({ removable: true, stableId: "ext" }), disk()]).options.find(o => o.recommended).stableId, "d1", "an internal drive before a removable one");
  assert.equal(order([USB]), "portable");
  const { options, unavailable } = installOptions([USB, APPMAGE], {});
  assert.deepEqual(options.map(o => o.kind), ["reinstall-keep", "reinstall-reset", "erase", "portable"]);
  assert.equal(options.at(-1).available, false);
  assert.equal(installOptions([WINDOWS], {}).options.at(-1).kind, "manual", "choosing partitions yourself is the last card");
  assert.equal(installOptions([disk()], {}).options.some(o => o.kind === "manual"), false, "an empty drive has none to choose");
  assert.deepEqual(unavailable.map(u => u.disk.stableId), ["usb"]);
});

test("Every unavailable drive says why, and an encrypted or LVM drive can be erased with a warning", () => {
  for (const reason of ["running-system-source", "read-only", "too-small", "contains-mounted-filesystem", "missing-stable-identity"]) {
    assert.notEqual(diskReasonText(reason), diskReasonText("something-else"), reason);
  }
  assert.match(diskReasonText("too-small"), /40 GB/);
  const html = renderInstallOptions(installOptions([disk({ stableId: "ro", eligible: false, ineligibleReasons: ["read-only"] })]), null);
  assert.match(html, /This drive is read-only/);
  const luks = disk({ stableId: "enc", eraseWarnings: ["luks"], children: [ESP], detectedOperatingSystems: [{ name: "Fedora", partition: "/dev/sda2" }] });
  const { options } = installOptions([luks]);
  assert.deepEqual(options.filter(o => o.available && o.kind !== "portable").map(o => o.kind), ["erase", "manual"], "no installing alongside on an encrypted drive");
  assert.match(renderInstallOptions({ options, unavailable: [] }, "erase:enc"), /This drive is encrypted\. Erasing it deletes everything in it/);
});

test("2026-12-17 test VM e2e: a boot stick too small to keep AppMageOS on is shown unavailable on step 1, with why, before any confirmation", () => {
  const status = { available: true, mode: "live", portableSetupAvailable: false, portableSetupReason: "drive-too-small" };
  const choices = installOptions([USB], status);
  const portable = choices.options.find(o => o.kind === "portable");
  assert.equal(portable.available, false);
  assert.equal(portable.recommended, undefined, "never the preselected way");
  const html = renderInstallOptions(choices, null, status);
  assert.match(html, /This USB drive is too small to install on\. Use one of at least 64 GB\./);
  assert.match(html, /data-option-card="portable"[^>]*>\s*<input type="radio" name="install-option" value="portable"\s+disabled>/);
  assert.match(html, /class="installer-option\s+disabled"[^>]*data-option-card="portable"/);
});

test("Language, region and time: the network line with Connect when offline, and a low battery", () => {
  assert.equal(localeFor("es"), "es_ES.UTF-8"); assert.equal(localeFor("xx"), "en_US.UTF-8");
  const offline = renderNetworkLine("offline");
  assert.match(offline, /No internet\. Connect to set your time zone and formats automatically — or continue without it\./);
  assert.match(offline, /id="installer-region-connect"/);
  assert.match(renderNetworkLine("sign-in"), /This network needs you to sign in[\s\S]*installer-region-connect/);
  assert.match(renderNetworkLine("connected"), /Connected to the internet/);
  assert.doesNotMatch(renderNetworkLine("connected"), /installer-region-connect/);
  assert.match(renderNetworkLine(undefined), /Checking the internet connection…/);
  assert.match(renderBatteryWarning({ available: true, percentage: 22, charging: false }), /Battery at 22%\. Plug in your computer before you install\./);
  assert.equal(renderBatteryWarning({ available: true, percentage: 22, charging: true }), "");
  assert.equal(batteryLow({ available: true, percentage: 22, charging: true }), false);
  assert.equal(batteryLow({ available: true, percentage: 30, charging: false }), false);
  assert.equal(batteryLow({ available: false }), false);
});

test("Comes with you: files with their size, too much is left out and said plainly, apps are reinstalled from App Center", () => {
  const summary = { files: { folders: [{ name: "Documents", bytes: 2e9 }, { name: "Pictures", bytes: 1e9 }], totalBytes: 3e9, limitBytes: 8e9, fits: true },
    settings: { groups: 3 }, wifi: { networks: 2, names: ["Home-5G", "Cafe"] }, apps: ["Notes", "Paint"] };
  const html = renderComesWithYou({ summary, choice: { files: true, settings: true }, account: "person@example.invalid", keepSignedIn: true, open: true });
  assert.match(html, /Documents, Pictures: 3 GB/);
  assert.match(html, /data-carry="files" checked/);
  assert.match(html, /Wi-Fi networks<\/strong><small>Home-5G, Cafe/);
  assert.match(html, /Notes, Paint/);
  const big = { ...summary, files: { ...summary.files, totalBytes: 9e9, fits: false } };
  assert.equal(filesCarryable(big), false);
  const tooBig = renderComesWithYou({ summary: big, choice: { files: true, settings: true }, open: true });
  assert.match(tooBig, /more than the 8 GB that can be taken along\. Copy them to a USB drive instead\./);
  assert.match(tooBig, /data-carry="files"\s+disabled/);
  assert.doesNotMatch(comesWithYouLine({ summary: big, choice: { files: true, settings: true } }), /Your files/, "files that don't fit are not in the line");
  // Space while trying is memory; say so when it is nearly full.
  assert.doesNotMatch(html, /installer-live-space-low/);
  assert.match(renderComesWithYou({ summary: { ...summary, liveSpace: { low: true } }, choice: {}, open: true }), /installer-live-space-low[\s\S]*Large downloads can fail until you install/);
});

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

test("live state is read fresh: language, keyboard, time zone and battery from the live session", async t => {
  const app = fixture(t);
  app.rpc = async (method, params) => ({
    "OSConfigurationRpc.getSettings": params?.name === "locale" ? { language: "hi" } : { layout: "in" },
    "SystemRpc.getTimezone": { timezone: "Asia/Kolkata" },
    "PowerRpc.getState": { battery: { available: true, percentage: 12, charging: false } },
  })[method];
  await app.loadLiveState();
  assert.equal(app.profile.language, "hi_IN.UTF-8"); assert.equal(app.profile.keyboard, "in"); assert.equal(app.profile.timezone, "Asia/Kolkata");
  app.view = "language";
  assert.match(app.renderAvailable(), /Battery at 12%/);
});

test("Review's plan has the carry choice; Install now is ready with the plan (no acknowledgement box)", async t => {
  const app = fixture(t);
  app.disks = [disk()]; app.ensureChoice(); app.view = "review";
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  app.carrySummary = { files: { folders: [{ name: "Documents", bytes: 5 }], totalBytes: 5, fits: true }, settings: { groups: 1 }, wifi: { networks: 0 }, apps: [] };
  app.carry = { files: true, settings: false };
  const calls = [];
  app.rpc = async (method, params) => { calls.push({ method, params }); return { id: "plan-1", target: { size: 512e9 }, carry: { folders: ["Documents"], bytes: 5, settings: false }, recoveryKey: { revealId: "steps-1" } }; };
  await app.createPlan();
  assert.equal(calls[0].method, "InstallerRpc.createErasePlan");
  assert.deepEqual(calls[0].params.profile.carry, { files: true, settings: false });
  assert.equal(calls[0].params.profile.password, "a-long-password");
  assert.equal(app.view, "review");
  assert.match(app.renderReviewStep(), /data-testid="installer-recovery-key-row"[\s\S]*id="installer-recovery-key"/);
  // Neither a box to tick nor the recovery key gates Install now: its dialog
  // is the one confirmation.
  assert.doesNotMatch(app.renderReviewStep(), /type="checkbox" id="(installer-erase|coexist|reinstall)-ack"|I understand/);
  assert.doesNotMatch(app.renderNavigation(), /id="installer-install-now"[^>]*disabled/);
  app.carryOpen = true;
  assert.match(app.renderReviewStep(), /Documents: 5 GB|Documents: 0 GB/);
});

test("reinstalling and keeping the files asks to confirm the existing password, with no new-password rules", t => {
  const app = fixture(t);
  app.disks = [APPMAGE]; app.ensureChoice();
  assert.equal(app.selectedOption().kind, "reinstall-keep");
  app.view = "who";
  const form = app.renderAvailable();
  assert.match(form, /Confirm your password/);
  assert.doesNotMatch(form, /passwordConfirmation/);
  assert.equal(app.passwordMinimum(), 1);
  app.chooseOption("reinstall-reset:old");
  assert.equal(app.passwordMinimum(), 10);
  assert.match(app.renderAvailable(), /passwordConfirmation/);
});

test("Done on Language, region and time returns to the step that opened it", t => {
  const app = fixture(t);
  app.view = "review"; app.returnView = "review"; app.view = "language";
  assert.match(app.renderNavigation(), /data-installer-view="review"/);
  assert.match(app.renderNavigation(), />Done </);
});

test("the Done screen lists the windows that close, without the installer itself", async t => {
  const app = fixture(t);
  app.rpc = async () => [{ appId: "org.appmage.Installer", title: "Install AppMageOS" }, { appId: "org.appmage.Editor", title: "notes.txt — Editor" }, { appId: "x" }];
  await app.loadOpenWindows();
  assert.deepEqual(app.openWindows, ["notes.txt — Editor", "x"]);
  app.installComplete = true; app.rebootRequired = true;
  assert.match(app.renderCompleteOverlay(), /These will close[\s\S]*notes\.txt — Editor/);
  app.openWindows = [];
  assert.doesNotMatch(app.renderCompleteOverlay(), /These will close/);
});

// Closing the window mid-install never stops it and says so; the Done
// screen's Restart is refused while an install runs, with the same sentence as the desktop.
test("closing the window during an install leaves a notice; closing it otherwise says nothing", async t => {
  const app = fixture(t);
  const calls = [];
  app.rpc = async method => { calls.push(method); return { running: true }; };
  assert.equal(app.noteWindowClosed(), null, "nothing runs: no notice");
  app.busy = true; app.resumedExecution = true;
  await app.noteWindowClosed();
  assert.deepEqual(calls, ["InstallerRpc.windowClosed"]);
  app.installComplete = true;
  assert.equal(app.noteWindowClosed(), null, "finished: no notice");
});

test("the server's notice comes only while an install runs, in the person's words", async () => {
  const { default: InstallerService, CLOSED_WHILE_INSTALLING } = await import("../src/server/services/InstallerService.js");
  const notices = [];
  const service = new InstallerService(null);
  service.appServer = { getService: async name => {
    if (name === "OSNotificationService") return { addNotification: async notice => { notices.push(notice); } };
    if (name === "OSConfigurationService") return { getSettings: async () => ({ language: "en" }) };
    throw new Error(name);
  } };
  service.log = { warn() {}, info() {}, debug() {} };
  service.getExecutionProgress = async () => ({ running: false, complete: true });
  assert.deepEqual(await service.windowClosed(), { running: false });
  assert.equal(notices.length, 0);
  service.getExecutionProgress = async () => ({ running: true, complete: false });
  assert.deepEqual(await service.windowClosed(), { running: true });
  assert.equal(notices[0].text, CLOSED_WHILE_INSTALLING);
  assert.equal(CLOSED_WHILE_INSTALLING, "The install keeps going in the background. Open the Installer again to see its progress.");
});

test("Restart on the Done screen goes through the desktop's power check and says why it was refused", async t => {
  const app = fixture(t);
  const shown = [];
  app.showError = async message => { shown.push(message); };
  app.rpc = async (method, params) => ({ accepted: false, action: params.action, code: "INSTALL_RUNNING" });
  await app.requestPower("reboot");
  assert.deepEqual(shown, ["AppMageOS is being installed. Restart once it finishes."]);
  app.installComplete = true; app.rebootRequired = true;
  assert.match(app.renderCompleteOverlay(), /data-installer-power="reboot"/);
});

test("Comes with you names the saved Wi-Fi networks, most recent first, from iwd's known networks (no passphrases)", async () => {
  const { wifiSummary } = await import("../src/server/services/InstallerService.js");
  const known = [
    { path: "/a", ssid: "Cafe", lastConnectedTime: "2026-12-01T10:00:00Z" },
    { path: "/b", ssid: "Home-5G", lastConnectedTime: "2026-12-16T09:00:00Z" },
    { path: "/c", ssid: "", lastConnectedTime: null },
    { path: "/d", ssid: "x".repeat(80) },
  ];
  const summary = wifiSummary(known);
  assert.equal(summary.networks, 4);
  assert.deepEqual(summary.names.slice(0, 2), ["Home-5G", "Cafe"]);
  assert.equal(summary.names.at(-1).length, 64);
  assert.deepEqual(Object.keys(summary).sort(), ["names", "networks"]);
  assert.deepEqual(wifiSummary(null), { networks: 0, names: [] });
});

// Review has no "I understand…" box on any path; Install now opens one dialog
// that names the drive (model and size, as the picker shows it), says exactly what happens, has
// the button that does it, the danger style only when something is erased, Cancel focused. Cancel
// asks nothing of the daemon.
const PLANS = {
  erase: { id: "p-erase", target: { size: 512e9 } },
  coexist: { id: "p-co", target: { size: 512e9 }, changes: [{ action: "shrink", partition: "/dev/sda3", fromBytesApprox: 200e9, toBytes: 120e9 }, { action: "create", type: "root", sizeBytes: 21e9 }, { action: "create", type: "var", sizeBytes: 59e9 }] },
  "reinstall-keep": { id: "p-keep", target: { size: 512e9 }, reinstallMode: "retain", keepsAccount: true },
  "reinstall-reset": { id: "p-reset", target: { size: 512e9 }, reinstallMode: "reset" },
  portable: { id: "p-usb", media: { device: "/dev/sdc" } },
};
// Friendly but clear (2026-12-16): the title is the question, the message says what
// happens in plain words, the button says what it does.
const CONFIRM = {
  erase: { disk: disk({ model: "Unknown disk", path: "/dev/vda", eraseWarnings: ["luks"] }), danger: true, primary: "Erase and install",
    title: "Erase this drive and install AppMageOS?",
    message: /^Everything on Virtual disk vda · 512 GB will be erased, and AppMageOS installed in its place\. This can't be undone\.$/, items: /This drive is encrypted/ },
  coexist: { disk: WINDOWS, danger: false, primary: "Install",
    title: "Install AppMageOS next to Windows 11?",
    message: /^AppMageOS will be installed on Test SSD · 512 GB, next to Windows 11\. Windows 11 and its files stay\.$/, items: /Windows 11 gets less space: from about 200 GB to 120 GB[\s\S]*21 GB space for the AppMageOS system[\s\S]*start-up menu/ },
  "reinstall-keep": { disk: APPMAGE, danger: false, primary: "Reinstall",
    title: "Reinstall AppMageOS and keep your files?",
    message: /^The AppMageOS system on Test SSD · 512 GB will be replaced with a fresh copy\. Your files, apps and settings stay\.$/, items: /^Keep your account/ },
  "reinstall-reset": { disk: APPMAGE, danger: true, primary: "Erase and reinstall",
    title: "Erase the earlier AppMageOS and reinstall?",
    message: /^The AppMageOS installation on Test SSD · 512 GB will be erased and replaced with a fresh copy\. This can't be undone\.$/, items: /permanently erased/ },
  portable: { disk: disk({ stableId: "stick", model: "SanDisk 3.2Gen1", path: "/dev/sdc", size: 64e9, removable: true, eligible: false, ineligibleReasons: ["running-system-source"] }), danger: false, primary: "Set up this USB drive",
    title: "Keep AppMageOS on this USB drive?",
    message: /^SanDisk 3\.2Gen1 · 64 GB will keep your files and settings, so you can take AppMageOS with you\.$/, items: /your own account[\s\S]*A USB drive is not encrypted[\s\S]*Nothing else/ },
};
for (const [kind, want] of Object.entries(CONFIRM)) {
  test(`Install now (${kind}): one dialog naming the drive and what happens; Cancel does nothing`, async t => {
    const app = fixture(t);
    app.status = { available: true, portableSetupAvailable: kind === "portable" };
    app.disks = [want.disk];
    const option = installOptions(app.disks, app.status).options.find(o => o.kind === kind);
    assert.ok(option?.available, `${kind} is offered`);
    Object.assign(app, { choiceId: option.id, view: "review", plan: PLANS[kind] });
    app.profile.timezone = "Asia/Kolkata";
    if (kind === "coexist") app.coexistStrategy = { useFreeSpaceBytes: 80e9, shrink: { partition: "/dev/sda3" } };
    assert.doesNotMatch(app.renderReviewStep(), /type="checkbox" id="[a-z-]*ack"|I understand/, "no acknowledgement box");
    assert.doesNotMatch(app.renderNavigation(), /id="installer-install-now"[^>]*disabled/, "Install now is ready");
    const asked = [];
    const rpcs = [];
    app.rpc = async method => { rpcs.push(method); return {}; };
    app.startPortableSetup = async () => rpcs.push("startPortableSetup");
    app.destructiveDialog = async (message, options) => { asked.push({ danger: true, message, options }); return false; };
    app.confirmDialog = async (message, options) => { asked.push({ danger: false, message, options }); return false; };
    await app.installNow();
    assert.equal(asked.length, 1, "exactly one confirmation");
    const [dialog] = asked;
    assert.equal(dialog.danger, want.danger);
    assert.equal(dialog.options.title, want.title);
    assert.match(dialog.message, want.message);
    assert.doesNotMatch([dialog.options.title, dialog.message, ...dialog.options.items].join(" "), /partition|\/dev\/|Confirm Installation|\?\?/);
    assert.doesNotMatch(dialog.message, /drive drive/);
    assert.match(dialog.options.items.join("\n"), want.items);
    assert.equal(dialog.options.labels.primary, want.primary);
    assert.equal(dialog.options.labels.secondary, "Cancel");
    assert.equal(dialog.options.focusCancel, true, "Cancel is focused");
    assert.deepEqual(rpcs, [], "Cancel: nothing runs");
    assert.equal(app.busy, false);
    if (kind === "portable") {
      app.confirmDialog = async () => true;
      await app.installNow();
      assert.deepEqual(rpcs, ["startPortableSetup"], "confirmed, the USB setup starts");
    }
  });
}

test("Review names the drive by model and size, the same as the picker: no \"68.7 GB drive\"", t => {
  const app = fixture(t);
  app.disks = [disk({ model: "Unknown disk", path: "/dev/vda", size: 68.7e9 })];
  app.ensureChoice();
  Object.assign(app, { view: "review", plan: { id: "p", target: { size: 68.7e9 } } });
  app.profile.timezone = "Asia/Kolkata";
  const review = app.renderReviewStep();
  assert.match(review, /<dd>Virtual disk vda · 68\.7 GB<\/dd>/);
  assert.match(review, /Erase Virtual disk vda · 68\.7 GB and install/);
  assert.doesNotMatch(review, /GB drive/);
  assert.match(review, /The selected drive will be erased/, "the red notice stays");
  assert.match(renderInstallOptions(installOptions([disk({ model: "QEMU HARDDISK", size: 34.4e9 })]), null), /Erase QEMU HARDDISK · 34\.4 GB and install/);
});

test("a restart that doesn't happen is said, and the desktop's own question about open work is not an error", async t => {
  const app = fixture(t);
  const shown = [];
  app.showError = async message => { shown.push(message); };
  const said = ["The computer could not be restarted. Try again, or restart it from the power menu."];
  for (const answer of [async () => { throw new Error("no answer"); }, async () => ({ accepted: false, code: "NOT_ALLOWED" }), async () => ({ accepted: false, reason: "Command failed." })]) {
    shown.length = 0;
    app.rpc = answer;
    await app.requestPower("reboot");
    assert.deepEqual(shown, said);
  }
  shown.length = 0;
  for (const answer of [{ accepted: true }, { accepted: false, proceed: false, code: "SESSION_END_BUSY" }]) { app.rpc = async () => answer; await app.requestPower("reboot"); }
  assert.deepEqual(shown, []);
});

test("an installer turned off on this computer doesn't say that AppMageOS is installed", t => {
  const app = fixture(t);
  app.status = { available: false, mode: "turned-off", reason: "machine-policy" };
  app.render();
  assert.match(app.workspaceHost.html, /The installer is turned off on this computer\./);
  assert.doesNotMatch(app.workspaceHost.html, /already installed/);
  app.status = { available: false, mode: "installed", reason: "installed-system" };
  app.render();
  assert.match(app.workspaceHost.html, /already installed on this computer/);
});

test("no answer at the start leaves a sentence and Try again, never an empty window; unread drives are not no drives", async t => {
  const app = fixture(t);
  app.status = null; app.view = "how"; app.showError = async () => {};
  let working = false, drives = false;
  app.rpc = async method => {
    if (!working) throw Object.assign(new Error("down"), { code: "INSTALLER_FAILED" });
    if (method === "InstallerRpc.getStatus") return { available: true, portableSetupAvailable: false };
    if (method === "InstallerRpc.getExecutionProgress") return { running: false };
    if (method === "InstallerRpc.listDisks" && drives) return [disk()];
    throw new Error("unread");
  };
  await app.refresh();
  assert.match(app.workspaceHost.html, /data-testid="installer-not-started"[\s\S]*id="installer-refresh"/);
  working = true;
  await app.refresh();
  assert.doesNotMatch(app.workspaceHost.html, /installer-not-started/);
  assert.match(app.workspaceHost.html, /The drives of this computer could not be read\. Select Refresh to try again\./);
  assert.doesNotMatch(app.workspaceHost.html, /No drive on this computer can be used/);
  drives = true;
  await app.refresh();
  assert.doesNotMatch(app.workspaceHost.html, /could not be read/);
  assert.match(app.workspaceHost.html, /Erase Test SSD/);
});

test("moving the space slider changes the words in place; the page is drawn again only when it is let go", () => {
  const listeners = {}, parts = {};
  const range = { value: "0", max: String(200e9), addEventListener: (type, run) => { listeners[type] = run; } };
  const root = { querySelector: selector => (selector === "#coexist-space-range" ? range : (parts[selector] ||= { style: {}, textContent: "" })) };
  const strategy = defaultStrategy(WINDOWS);
  let drawn = 0;
  attachStrategyEvents(root, { ...WINDOWS, estimatedFreeBytes: 60e9 }, strategy, () => { drawn += 1; });
  range.value = String(50e9); listeners.input();
  assert.match(parts["[data-shrink-note]"].textContent, /There is enough free space already/);
  range.value = String(100e9); listeners.input();
  assert.equal(drawn, 0, "a redraw replaces the slider that is being dragged");
  assert.equal(parts["[data-coexist-space-value]"].textContent, "100 GB");
  assert.match(parts["[data-shrink-note]"].textContent, /is made smaller, to 159\.9 GB/);
  listeners.change();
  assert.equal(drawn, 1);
});

test("too little room next to the other system is said on the card, and erasing that system is never recommended", () => {
  const full = { ...WINDOWS, estimatedFreeBytes: 12e9, children: [ESP, { type: "part", path: "/dev/sda3", fstype: "ntfs", size: 25e9 }] };
  const only = installOptions([full], { portableSetupAvailable: false });
  const coexist = only.options.find(o => o.kind === "coexist");
  assert.equal(coexist.available, false);
  assert.equal(only.options.some(o => o.recommended), false, "the person chooses to erase Windows, the installer doesn't");
  assert.ok(only.options.find(o => o.kind === "erase").available, "it is still offered");
  assert.match(renderInstallOptions(only, null), /AppMageOS needs 39\.7 GB, and only 15\.\d GB can be made free next to Windows 11\./);
  assert.equal(installOptions([full], { portableSetupAvailable: true }).options.find(o => o.recommended).kind, "portable");
  assert.equal(installOptions([full, disk()], {}).options.find(o => o.recommended).id, "erase:d1", "an empty drive before the one with Windows");
  const luks = disk({ stableId: "enc", eraseWarnings: ["luks"] });
  assert.equal(installOptions([luks], {}).options.some(o => o.recommended), false, "nor what can't be looked into");
  // The card and the size page agree on every size: what can be chosen can also be continued.
  for (let free = 0; free <= 60e9; free += 1e9) {
    const target = { ...full, estimatedFreeBytes: free };
    assert.equal(installOptions([target], {}).options.find(o => o.kind === "coexist").available, canConfirmStrategy({ strategy: defaultStrategy(target) }), String(free));
  }
});

test("the size page doesn't say that the other system is untouched while its partition is made smaller", () => {
  const room = { ...WINDOWS, estimatedFreeBytes: 60e9 };
  const shrinking = renderStrategyForm(WINDOWS, { useFreeSpaceBytes: 350e9, shrink: { partition: "/dev/sda3", fromBytesApprox: 200e9, toBytes: 150e9 } });
  assert.match(shrinking, /<strong data-untouched-title>Windows 11 will not be erased<\/strong>/);
  assert.doesNotMatch(shrinking, /is not touched|Windows 11 stays as it is/);
  assert.match(renderStrategyForm(room, { useFreeSpaceBytes: 50e9, shrink: null }), /Your existing system is not touched/);
});

test("the Assistant's view says what the window says: turned off, not answering, unread drives, the ways offered; never a drive or a person", t => {
  const app = fixture(t);
  const read = () => app.installerState();
  app.status = { available: false, mode: "turned-off", reason: "machine-policy" };
  assert.equal(read().unavailableReason, "machine-policy");
  app.status = null; app.busy = false;
  assert.equal(read().notAnswering, true);
  app.checkingInstall = "late";
  assert.deepEqual([read().notAnswering, read().checkingRunningInstall], [false, "late"]);
  app.checkingInstall = null; app.status = { available: true }; app.disksUnread = true;
  assert.equal(read().drivesUnread, true);
  app.disksUnread = false; app.disks = [WINDOWS]; app.profile.fullName = "Some Person"; app.profile.username = "someperson";
  assert.deepEqual(read().ways.map(way => way.kind), ["coexist", "erase", "portable", "manual"]);
  assert.doesNotMatch(JSON.stringify(read()), /Test SSD|Windows|\/dev|someperson|Some Person/);
});

/** A window at "How to install" whose drives are DISKS; ANSWERS gets a function per checked drive that answers its check. */
function checkingWindow(t, disks, { calls = [] } = {}) {
  const app = fixture(t), answers = {};
  app.status = { available: true }; app.view = "how"; app.choiceId = null; app.showError = async () => {};
  app.rpc = (method, params) => {
    calls.push(method === "InstallerRpc.checkAlongside" ? `check ${params.stableId}` : method.replace("InstallerRpc.", ""));
    if (method === "InstallerRpc.getStatus") return Promise.resolve({ available: true, portableSetupAvailable: false });
    if (method === "InstallerRpc.getExecutionProgress") return Promise.resolve({ running: false });
    if (method === "InstallerRpc.listDisks") return Promise.resolve(disks().map(d => ({ ...d, alongside: d.detectedOperatingSystems.length ? { checking: true } : undefined })));
    if (method === "InstallerRpc.checkAlongside") return new Promise((resolve, reject) => { answers[params.stableId] = value => (value instanceof Error ? reject(value) : resolve(value)); });
    return Promise.resolve([]);
  };
  return { app, answers, calls };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const card = (app, id) => app.installOptions().options.find(option => option.id === id);

test("a drive whose check never answers leaves the others usable at once", async t => {
  const { app } = checkingWindow(t, () => [disk(), WINDOWS]);
  await app.refresh();
  assert.equal(app.busy, false);
  assert.match(app.workspaceHost.html, /Install alongside Windows 11[\s\S]*Checking…/);
  assert.deepEqual([card(app, "coexist:win").available, app.choiceId], [false, null], "nothing is chosen for the person while a better way may come");
  app.chooseOption("erase:d1");
  assert.equal(app.selectedOption().id, "erase:d1");
  assert.equal(card(app, "erase:win").available, true);
});

test("a late answer brings the recommended choice", async t => {
  const untouched = checkingWindow(t, () => [disk(), WINDOWS]);
  await untouched.app.refresh();
  untouched.answers.win({ refused: null }); await settle();
  assert.equal(untouched.app.choiceId, "coexist:win");
  assert.ok(untouched.app.coexistStrategy);
});

test("a late answer never changes a choice that was made", async t => {
  const chosen = checkingWindow(t, () => [disk(), WINDOWS]);
  await chosen.app.refresh();
  chosen.app.chooseOption("erase:d1"); chosen.app.plan = { id: "p" }; chosen.app.view = "review";
  const drawn = chosen.app.workspaceHost.html;
  chosen.answers.win({ refused: null }); await settle();
  assert.deepEqual([chosen.app.choiceId, chosen.app.plan.id, chosen.app.workspaceHost.html === drawn], ["erase:d1", "p", true]);
});

test("Refresh with Install alongside chosen: the choice comes back with the answer", async t => {
  const again = checkingWindow(t, () => [disk(), APPMAGE, WINDOWS]);
  await again.app.refresh(); again.answers.win({ refused: null }); await settle();
  again.app.chooseOption("coexist:win");
  await again.app.refresh();
  assert.equal(again.app.choiceId, null);
  again.answers.win({ refused: null }); await settle();
  assert.equal(again.app.choiceId, "coexist:win");
});

test("two slow drives are asked one after the other; a check that fails or ends too late is refused", async t => {
  const second = { ...WINDOWS, stableId: "win2" };
  const { app, answers, calls } = checkingWindow(t, () => [WINDOWS, second]);
  await app.refresh();
  assert.deepEqual(calls.filter(call => call.startsWith("check")), ["check win"]);
  answers.win(Object.assign(new Error("late"), { code: "RPC_TIMEOUT" })); await settle();
  assert.equal(card(app, "coexist:win").disk.alongside.refused, "DRIVE_CHECK_TOO_SLOW");
  assert.match(app.workspaceHost.html, /took too long[\s\S]*data-check-alongside/);
  assert.deepEqual(calls.filter(call => call.startsWith("check")), ["check win", "check win2"]);
  // A plan made meanwhile ends the check: it is asked for again.
  answers.win2({ refused: "CHECK_STOPPED" }); await settle();
  answers.win2({ refused: "WINDOWS_NEEDS_REPAIR" }); await settle();
  assert.equal(card(app, "coexist:win2").available, false);
  assert.match(app.workspaceHost.html, /let it check the disk/);
});

test("the answer to an old list means nothing for a new one", async t => {
  const old = checkingWindow(t, () => [WINDOWS]);
  await old.app.refresh(); const late = old.answers.win;
  await old.app.refresh(); late({ refused: null }); await settle();
  assert.equal(card(old.app, "coexist:win").available, false);
});

test("the drives are not read while an installation runs, and are read once it failed", async t => {
  const { app, calls } = checkingWindow(t, () => [disk()]);
  const rpc = app.rpc;
  let running = true;
  app.rpc = (method, ...rest) => {
    if (method !== "InstallerRpc.getExecutionProgress") return rpc(method, ...rest);
    return Promise.resolve(running ? { running: true, complete: false } : { running: false, complete: true, success: false, error: "INSTALL_FAILED" });
  };
  await app.refresh();
  assert.equal(calls.includes("listDisks"), false);
  running = false;
  await app.resumeRunningExecution();
  assert.equal(calls.includes("listDisks"), true);
  assert.equal(app.disks.length, 1);
});
