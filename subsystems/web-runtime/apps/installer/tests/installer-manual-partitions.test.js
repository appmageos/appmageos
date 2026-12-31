// "Choose partitions yourself" (installer-manual-partitioning.md): the page shows what the installer service
// answers, says each choice in words, and Review and the confirmation list exactly what is erased.
import test from "node:test";
import assert from "node:assert/strict";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";
import { renderManualPanel, renderManualReview, contentText, canConfirmManual, eraseButtonText, BITLOCKER_NOTICE } from "../src/client/components/ManualPartitionsPanel.js";
import { renderStrategyForm, renderReview, defaultStrategy } from "../src/client/components/CoexistencePanel.js";
import { installerErrorSentence } from "../src/client/components/installerErrors.js";
import { encryptedSystem, renderEfiMarkNote, renderGoneConfirm, renderShutDownConfirm } from "../src/client/components/OtherSystemConfirm.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const G = 1e9;
const ESP = { id: "p1", kind: "partition", number: 1, sizeBytes: 0.1 * G, name: "EFI system partition", fstype: "vfat", fixed: "efi", choices: ["keep"], usedBytes: null };
const WINDOWS = { id: "p3", kind: "partition", number: 3, sizeBytes: 200 * G, name: "Basic data partition", fstype: "ntfs", system: "Windows", usedBytes: 80 * G, choices: ["keep", "use", "format-ext4", "format-exfat"] };
const UNKNOWN = { id: "p4", kind: "partition", number: 4, sizeBytes: 50 * G, name: "<b>x</b>", fstype: null, usedBytes: null, choices: ["keep", "use", "format-ext4", "format-exfat"] };
const FREE = { id: "free-9000", kind: "free", sizeBytes: 100 * G, choices: ["keep", "use"] };
const ROWS = [ESP, WINDOWS, UNKNOWN, FREE];
const answer = (over = {}) => ({ rows: ROWS, erased: [], kept: [ESP, WINDOWS, UNKNOWN], made: [], problems: [], notices: [], space: { markedBytes: 100 * G, neededBytes: 39 * G, missingBytes: 0 }, ...over });
const DISK = { stableId: "win", path: "/dev/sda", model: "Test SSD", size: 512 * G, eligible: true, ineligibleReasons: [], eraseWarnings: [], removable: false, estimatedFreeBytes: 300 * G,
  children: [{ type: "part", path: "/dev/sda1", parttype: "c12a7328-f81f-11d2-ba4b-00a0c93ec93b", size: 1 }, { type: "part", path: "/dev/sda3", fstype: "BitLocker", size: 200 * G }],
  detectedOperatingSystems: [{ name: "Windows", partition: "/dev/sda3" }] };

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
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = { html: "", set innerHTML(value) { this.html = value; }, querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; } };
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  app.status = { available: true, portableSetupAvailable: true }; app.disks = [DISK]; app.view = "how";
  return app;
}

test("each partition has a labelled choice in words; unknown content is said, never called empty", () => {
  const html = renderManualPanel({ answer: answer(), choices: { p3: "use", p4: "format-exfat" } });
  for (const id of ["p3", "p4", "free-9000"]) {
    assert.match(html, new RegExp(`<label for="installer-partition-${id}">`));
    assert.match(html, new RegExp(`<select id="installer-partition-${id}" data-partition-choice="${id}">`));
  }
  assert.doesNotMatch(html, /data-partition-choice="p1"/, "the EFI partition has no choice");
  assert.match(html, /Always kept/);
  assert.match(html, /value="use" selected>Use for AppMageOS</);
  assert.match(html, /value="format-exfat" selected>Format as exFAT \(to share with Windows\)</);
  assert.match(html, /Partition 4 · 50 GB · Unknown content/);
  assert.match(html, /Partition 3 · 200 GB · Windows · 80 GB used/);
  assert.doesNotMatch(html, /empty/iu);
  assert.doesNotMatch(html, /<b>x/u, "a partition name is text");
  assert.equal(contentText({ kind: "partition", fstype: "BitLocker" }), "Encrypted with BitLocker");
});

test("what is missing and what follows from a choice are said as sentences", () => {
  const html = renderManualPanel({ answer: answer({ problems: [{ code: "SPACE_TOO_SMALL", missingBytes: 12 * G }],
    notices: [{ code: "SYSTEM_WILL_NOT_START", row: "p3", system: "Windows" }, { code: "BITLOCKER_KEPT", row: "p4" }, { code: "BITLOCKER_KEPT", row: "p3" }] }), choices: {} });
  assert.match(html, /AppMageOS needs 12 GB more/);
  assert.match(html, /Windows will no longer start\./);
  assert.equal(html.split("BitLocker recovery key").length, 2, "said once");
  assert.doesNotMatch(html, /SPACE_TOO_SMALL|BITLOCKER_KEPT/);
  assert.match(renderManualPanel({ error: "DRIVE_IN_RAID" }), /part of a RAID array/);
});

test("Continue waits for an answer without a problem", () => {
  assert.equal(canConfirmManual(null), false);
  assert.equal(canConfirmManual({ answer: answer(), checking: true }), false);
  assert.equal(canConfirmManual({ answer: answer({ problems: [{ code: "SPACE_IN_PIECES" }] }), checking: false }), false);
  assert.equal(canConfirmManual({ answer: answer(), checking: false }), true);
});

test("a choice asks the service again, and only the last answer counts", async t => {
  const app = fixture(t);
  const asked = [];
  app.rpc = (method, params) => new Promise(resolve => asked.push({ method, params, resolve }));
  app.chooseOption("manual:win");
  assert.equal(asked[0].method, "InstallerRpc.checkPartitionChoices");
  assert.deepEqual(asked[0].params, { stableId: "win", choices: {} });
  const second = app.choosePartition("p3", "use");
  assert.equal(app.canLeaveHow(), false);
  asked[1].resolve(answer({ space: { markedBytes: 200 * G } }));
  await second;
  asked[0].resolve(answer({ problems: [{ code: "SPACE_TOO_SMALL", missingBytes: 1 }] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.manual.answer.space.markedBytes, 200 * G);
  assert.equal(app.canLeaveHow(), true);
  app.chooseOption("erase:win");
  assert.equal(app.manual, null, "another card forgets the choices");
});

test("the plan carries the choices, and the confirmation lists what the service will erase", async t => {
  const app = fixture(t);
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  const plan = { id: "plan-1", target: { size: 512 * G }, erased: [WINDOWS, UNKNOWN], kept: [ESP], made: [{ role: "root", sizeBytes: 10.7 * G }, { role: "format", format: "exfat", sizeBytes: 50 * G }],
    notices: [{ code: "SYSTEM_WILL_NOT_START", row: "p3", system: "Windows" }] };
  const calls = [];
  app.rpc = async (method, params) => { calls.push({ method, params }); return method === "InstallerRpc.createManualPlan" ? plan : answer(); };
  app.chooseOption("manual:win");
  await app.choosePartition("p3", "use");
  await app.createPlan();
  const made = calls.find(call => call.method === "InstallerRpc.createManualPlan");
  assert.deepEqual([made.params.stableId, made.params.choices], ["win", { p3: "use" }]);
  const confirmation = app.installConfirmation();
  assert.equal(confirmation.destructive, true);
  assert.equal(confirmation.primary, "Erase 2 partitions and install");
  assert.equal(confirmation.items.length, 3);
  assert.match(confirmation.items[0], /Basic data partition \(Partition 3 · 200 GB · Windows/);
  assert.match(confirmation.items[2], /Windows will no longer start/);
  const review = renderManualReview(plan);
  assert.match(review, /Will be erased[\s\S]*Partition 3[\s\S]*Stays as it is[\s\S]*EFI system partition[\s\S]*Will be made[\s\S]*AppMageOS system: 10\.7 GB[\s\S]*New empty exFAT drive: 50 GB/);
  assert.equal(eraseButtonText({ erased: [] }), "Install");
  assert.equal(eraseButtonText({ erased: [WINDOWS] }), "Erase 1 partition and install");
});

test("next to an encrypted system the person confirms that it was shut down, anew for every choice", async t => {
  const app = fixture(t);
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  const locked = { ...WINDOWS, fstype: "BitLocker", system: null };
  const calls = [];
  app.rpc = async (method, params) => { calls.push({ method, params }); return method === "InstallerRpc.createManualPlan" ? { id: "plan-1" } : answer({ rows: [ESP, locked, UNKNOWN, FREE] }); };
  app.chooseOption("manual:win");
  await app.choosePartition("free-9000", "use");
  const page = app.renderHowStep();
  assert.match(page, /data-human-only data-testid="installer-shut-down-confirm"/);
  assert.match(page, /Fast Startup[\s\S]*Shift/);
  assert.doesNotMatch(page, /id="installer-shut-down"[^>]*checked/);
  assert.equal(app.canLeaveHow(), false);
  app.otherSystemShutDown = true;
  assert.equal(app.canLeaveHow(), true);
  await app.createPlan();
  assert.equal(calls.find(call => call.method === "InstallerRpc.createManualPlan").params.profile.otherSystemShutDown, true);
  await app.choosePartition("p4", "use");
  assert.equal(app.canLeaveHow(), false, "another choice asks again");
  await app.choosePartition("p3", "use");
  assert.equal(app.canLeaveHow(), true, "an encrypted partition that is erased needs no answer");
  assert.equal("otherSystemShutDown" in app.planProfile(), false);
});

test("the box also stands on the alongside page, and an installation without an encrypted system has none", t => {
  const app = fixture(t);
  app.chooseOption("coexist:win");
  if (app.selectedOption()?.kind === "coexist") assert.equal(app.encryptedNeighbour(), "windows");
  assert.equal(encryptedSystem([{ fstype: "crypto_LUKS" }]), "linux");
  assert.equal(encryptedSystem([{ fstype: "ntfs" }, { fstype: null }]), null);
  assert.equal(renderShutDownConfirm(null), "");
  assert.match(renderShutDownConfirm("linux", true), /shut the other system down[\s\S]*/);
});

test("a note of a hibernated system on no connected drive asks the person, every time", async t => {
  const app = fixture(t);
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  app.disks = [{ ...DISK, children: [DISK.children[0], { type: "part", path: "/dev/sda3", fstype: "ntfs", size: 200 * G }] }];
  const calls = [];
  app.rpc = async (method, params, options) => { calls.push({ method, params, options }); return method === "InstallerRpc.createManualPlan" ? { id: "plan-1", efiPartitionMarked: true } : answer(); };
  app.chooseOption("manual:win");
  await app.choosePartition("free-9000", "use");
  assert.equal(app.canLeaveHow(), true, "no note, no question");
  for (const state of ["found", "hidden", "unreadable"]) {
    app.status.hibernationNote = { state, system: "fedora", partition: null };
    assert.equal(app.goneSystem(), null, `${state} is refused by the service, never confirmed`);
  }
  app.status.hibernationNote = { state: "gone", system: "fedora", partition: null };
  assert.match(app.renderHowStep(), /fedora is hibernated/);
  assert.doesNotMatch(app.renderHowStep(), /id="installer-system-gone"[^>]*checked/);
  assert.equal(app.canLeaveHow(), false);
  app.hibernatedSystemGone = true;
  assert.equal(app.canLeaveHow(), true);
  await app.createPlan();
  const plan = calls.find(call => call.method === "InstallerRpc.createManualPlan");
  assert.equal(plan.params.profile.hibernatedSystemGone, true);
  assert.ok(plan.options.timeoutMs > 125_000, "the page waits longer than the service");
  assert.match(renderEfiMarkNote(app.plan), /earlier power cut/);
  assert.equal(renderEfiMarkNote({ efiPartitionMarked: "x" }), "");
  await app.choosePartition("free-9000", "keep");
  assert.equal(app.hibernatedSystemGone, false, "another choice asks again");
  assert.match(renderGoneConfirm({ state: "gone", system: "<b>x</b>" }), /&lt;b&gt;x/);
});

test("the refusal names a hibernated system and its partition, and a slow drive has its own sentence", async t => {
  assert.match(installerErrorSentence("OTHER_SYSTEM_HIBERNATED", { note: { state: "found", system: "fedora", partition: "/dev/sda5" } }), /fedora[\s\S]*\/dev\/sda5/);
  assert.match(installerErrorSentence("OTHER_SYSTEM_HIBERNATED"), /Another system/);
  const app = fixture(t);
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  app.rpc = async method => { if (method === "InstallerRpc.createManualPlan") throw Object.assign(new Error("x"), { code: "RPC_TIMEOUT" }); return answer(); };
  const said = [];
  app.confirmDialog = async message => { said.push(message); return false; };
  app.chooseOption("manual:win");
  await app.choosePartition("free-9000", "use");
  await app.createPlan();
  assert.match(said.join(), /took too long/);
});

test("a refusal names the system, the reason and the next step, and Check again asks once more", async t => {
  const app = fixture(t);
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata" });
  app.disks = [{ ...DISK, children: [{ type: "part", path: "/dev/sda3", fstype: "ntfs", size: 200 * G }, { type: "part", path: "/dev/sda4", fstype: "ext4", size: 50 * G }],
    detectedOperatingSystems: [{ name: "Windows 11", partition: "/dev/sda3" }, { name: "Fedora Linux 43", partition: "/dev/sda4" }] }];
  const codes = ["WINDOWS_NEEDS_REPAIR", "OTHER_SYSTEM_NOT_CLOSED"];
  let asked = 0;
  app.rpc = async method => {
    if (method !== "InstallerRpc.createManualPlan") return answer();
    const code = codes[asked++];
    if (code) throw Object.assign(new Error("detail"), { code });
    return { id: "plan-1" };
  };
  const said = [];
  app.confirmDialog = async (message, options) => { said.push(message); assert.equal(options.labels.primary, "Check again"); return true; };
  app.chooseOption("manual:win");
  await app.choosePartition("free-9000", "use");
  await app.createPlan();
  assert.equal(asked, 3);
  assert.match(said[0], /Windows 11 marked its disk for a check[\s\S]*hold Shift/);
  assert.match(said[1], /Fedora Linux 43 wasn't shut down cleanly[\s\S]*choose Shut down/);
  assert.equal(app.view, "review");
  assert.match(installerErrorSentence("OTHER_SYSTEM_NOT_CLOSED"), /the other system/);
  assert.match(installerErrorSentence("EFI_PARTITION_NOT_CHECKED", { disk: app.disks[0] }), /Start the other system once and shut it down normally[\s\S]*fsck\.vfat/, "two systems: no guess");
});

test("installing alongside a BitLocker Windows says to have the recovery key ready", () => {
  const text = BITLOCKER_NOTICE().replaceAll("'", "&#39;").slice(0, 40);
  assert.ok(renderStrategyForm(DISK, defaultStrategy(DISK)).includes(text));
  const plan = { changes: [{ type: "root", sizeBytes: 1 }, { type: "var", sizeBytes: 1 }] };
  assert.ok(renderReview(DISK, plan).includes(text));
  assert.ok(!renderReview({ ...DISK, children: [] }, plan).includes(text));
});
