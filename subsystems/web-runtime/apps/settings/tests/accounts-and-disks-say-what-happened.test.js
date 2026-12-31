// Users, My Account, Disks, Storage and Subsystems: "done" only when it is done, a refusal in our words, and what couldn't be
// read is the page's error.
import { ownGlobals } from "./helpers/own-globals.js";
import test from "node:test";
import assert from "node:assert/strict";
import { countingShell, fakeContainer, fakeElement } from "./helpers/panel-harness.js";

ownGlobals({ window: globalThis, document: globalThis.document, FormData: globalThis.FormData });
const panel = async (name) => (await import(`../src/client/components/panels/${name}.js`)).default;
const { accountFailureText } = await import("../src/client/components/panels/helpers/accountRefusal.js");
const { failureText } = await import("../src/client/components/OperationError.js");
const t = (key, values = {}) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => values?.[name] ?? "");
const RAW = "org.freedesktop.DBus.Error.Failed: /dev/sdb 0x7f";
const refused = (code) => Object.assign(new Error(RAW), { code });

/** A shell that reports as the real one does, with the calls it got. */
function shellWith(answers = {}, extra = {}) {
  const calls = [];
  const shell = countingShell({ t, ensureElevated: async () => "token", escapeSelector: (value) => value, confirmDialog: async () => true, destructiveDialog: async () => true, ...extra,
    rpc: async (method, params, options) => { calls.push({ method, params, options }); const answer = typeof answers[method] === "function" ? answers[method](params) : answers[method]; if (answer instanceof Error) throw answer; return answer ?? {}; } });
  shell.runPanelOperation = async ({ loadingText = "", successText = "", errorPrefix = "" }, operation) => {
    shell.showStatus(t(loadingText));
    try { const result = await operation(); if (successText) shell.showStatus(t(successText), "success"); return result; }
    catch (error) { shell.showStatus(failureText(error, t(errorPrefix), t), "error"); throw error; }
  };
  return Object.assign(shell, { calls });
}
const successes = (shell) => shell.statuses.filter(({ type }) => type === "success").map(({ text }) => text);

test("a change of an account that failed: why in our words, never a program's", () => {
  const shell = shellWith();
  assert.match(accountFailureText(shell, refused("WRONG_PASSWORD"), "The password was not changed"), /current password is not right/u);
  assert.match(accountFailureText(shell, refused("ACCOUNT_EXISTS"), "The account was not created"), /already in use/u);
  assert.equal(accountFailureText(shell, new Error(RAW), "The profile was not saved"), "The profile was not saved. Try again in a moment.");
});

test("accounts that can't be read are the page's error, not an empty list or a made-up person", async () => {
  const people = [{ username: "dee", realName: "Dee", uid: 1001, isAdmin: false }];
  const Users = await panel("UsersPanel"), MyAccount = await panel("MyAccountPanel");
  await assert.rejects(new Users().render(shellWith({ "SystemRpc.getMyAccount": { username: "dee" }, "OSConfigurationRpc.getLoginUserRecords": new Error(RAW) }), fakeContainer()));
  await assert.rejects(new Users().render(shellWith({ "SystemRpc.getMyAccount": new Error(RAW), "OSConfigurationRpc.getLoginUserRecords": people }), fakeContainer()), undefined, "whose password it is must be known");
  await assert.rejects(new MyAccount().render(shellWith({ "SystemRpc.getMyAccount": new Error(RAW) }), fakeContainer()));
});

const disk = (kernelName, more = {}) => ({ deviceId: kernelName, kernelName, name: kernelName, model: `Model ${kernelName}`, path: `/dev/${kernelName}`, type: "disk", sizeBytes: 1e9, mountpoints: [], filesystem: {}, ...more });
const part = (kernelName, parentKernelName, more = {}) => disk(kernelName, { type: "part", parentKernelName, ...more });
const INVENTORY = { generation: 5,
  devices: [disk("vda"), part("vda3", "vda", { filesystem: { type: "crypto_LUKS" } }), part("dm-0", "vda3", { type: "crypt", mountpoints: ["/var"] }),
    disk("vdb"), disk("vdc", { filesystem: { type: "ext4" } }), disk("vdd"), part("vdd1", "vdd"), disk("vdf", { filesystem: { type: "btrfs" } })],
  btrfs: [{ kernelDevices: [{ kernelName: "vdf" }] }, { system: true, kernelDevices: [{ kernelName: "dm-0" }] }] };

async function disks(answers = {}) {
  const shell = shellWith({ "DiskRpc.inventory": INVENTORY, "RemovableMediaRpc.list": [], "TaskRunnerRpc.listTasks": [], ...answers });
  const page = new (await panel("DisksPanel"))(), container = fakeContainer();
  await page.render(shell, container);
  return { shell, page, container };
}

test("Disks: only blank drives can join the pool, and the drive this computer runs from is never offered for formatting", async () => {
  const { page, container } = await disks();
  assert.deepEqual(page.attachable.map((drive) => drive.kernelName), ["vdb"]);
  const offered = [...container.innerHTML.matchAll(/btn-format-disk" data-id="([^"]+)"/gu)].map((match) => match[1]);
  assert.deepEqual(offered, ["vdb", "vdc", "vdd"], "neither the encrypted system drive nor a pool's");
});

test("Disks: the question to format names the drive and what is on it, and needs the ticked box", async (t) => {
  const usb = disk("vdg", { vendor: "Maker", system: "windows", pluggedIn: true, content: "c".repeat(64) }), own = disk("vdh", { system: "linux", pluggedIn: false });
  const devices = [...INVENTORY.devices, usb, part("vdg1", "vdg", { filesystem: { type: "ntfs", label: "<b>Photos" } }), own];
  const { shell, page } = await disks({ "DiskRpc.inventory": { ...INVENTORY, devices }, "DiskRpc.format": { jobId: "a" } });
  const modal = fakeContainer(), shown = [], before = { document: globalThis.document, FormData: globalThis.FormData };
  t.after(() => Object.assign(globalThis, before));
  const form = { filesystem: "exfat", label: "Stick" };
  globalThis.document = { querySelector: () => null, createElement: () => modal, body: { appendChild: (node) => shown.push(node) } };
  globalThis.FormData = class { get(name) { return form[name] ?? null; } };
  page.showFormatModal(shell, page.inventory.devices.find((device) => device.kernelName === "vdg"));
  assert.match(modal.innerHTML, /Maker Model vdg \(/u);
  assert.match(modal.innerHTML, /Windows is on this drive\./u);
  assert.match(modal.innerHTML, /<li>&lt;b&gt;Photos · ntfs · /u);
  assert.match(modal.innerHTML, /type="checkbox" name="understood" required>/u, "not ticked beforehand");
  assert.match(modal.innerHTML, /<button type="submit" disabled/u, "the button is off until the box is ticked");
  for (const checked of [true, false, true]) {
    await modal.querySelector("[name=understood]").fire("change", { target: { checked } });
    assert.equal(modal.querySelector("button[type=submit]").disabled, !checked);
  }
  const submit = () => modal.querySelector("#form-format-disk").fire("submit", { target: modal });
  await submit();
  assert.equal(shell.calls.some(({ method }) => method === "DiskRpc.format"), false, "nothing without the box");
  form.understood = "on";
  await submit();
  assert.deepEqual(shell.calls.find(({ method }) => method === "DiskRpc.format").params, { deviceId: "vdg", filesystem: "exfat", label: "Stick", content: usb.content, erase: true, inventoryGeneration: 5 });
  page.showFormatModal(shell, disk("vdj", { system: null, mayHoldSystem: true, content: usb.content }));
  assert.match(modal.innerHTML, /This drive may hold another operating system\./u);
});

test("Disks: an open question goes with its page, so it never speaks of an old list", async (t) => {
  const { page } = await disks(), before = globalThis.document, gone = [];
  t.after(() => { globalThis.document = before; });
  globalThis.document = { querySelector: (selector) => ({ remove: () => gone.push(selector) }) };
  page.destroy();
  assert.deepEqual(gone, [".disk-attach-modal", ".disk-format-modal"]);
});

test("Disks: started is not done; the end of the work says which", async () => {
  for (const [status, words, type] of [["completed", /no longer part of the storage pool. You can remove it/u, "success"], ["failed", /still part of the storage pool. Leave it connected/u, "error"]]) {
    const { shell, page, container } = await disks({ "DiskRpc.btrfs": { jobId: "a" } });
    assert.equal(await page.startJob("remove", "btrfs", { action: "remove", deviceId: "vdb", confirm: true }), true);
    assert.deepEqual(shell.calls.find(({ method }) => method === "DiskRpc.btrfs"), { method: "DiskRpc.btrfs", params: { action: "remove", deviceId: "vdb", confirm: true, inventoryGeneration: 5 }, options: { elevationToken: "token" } });
    const task = { id: "a", systemJob: true, type: "disk.btrfs.remove", status: "running", progress: 40, error: RAW };
    await page.onTaskProgress(task);
    assert.deepEqual(successes(shell), [], "nothing is done yet");
    assert.match(container.querySelector("[data-disk-job]").textContent, /Leave it connected… 40%/u);
    await page.onTaskProgress({ ...task, status });
    const said = shell.statuses.at(-1);
    assert.match(said.text, words);
    assert.equal(said.type, type);
    assert.doesNotMatch(said.text, /dev\/sdb/u);
  }
});

test("Disks: a refusal is told in our words", async () => {
  for (const [code, words] of [["DISK_NOT_ENCRYPTED", /encrypted/u], ["DISK_NOT_EMPTY", /not blank/u], ["DISK_JOB_RUNNING", /still running/u], [undefined, /Try again in a moment/u]]) {
    const { shell, page } = await disks({ "DiskRpc.btrfs": refused(code) });
    assert.equal(await page.startJob("add", "btrfs", { action: "add", deviceId: "vdb", confirm: true }), false);
    assert.match(shell.statuses.at(-1).text, words);
    assert.doesNotMatch(shell.statuses.at(-1).text, /dev\/sdb/u);
  }
});

test("Storage: what stayed in the Trash is said, and nothing is offered that frees nothing", async () => {
  const Storage = await panel("StorageAnalyzerPanel");
  for (const [answer, words, type] of [[{ freedBytes: 2 ** 21, left: 0 }, /^Freed 2/u, "success"], [{ freedBytes: 0, left: 3 }, /could not be deleted from the Trash: 3/u, "error"]]) {
    const shell = shellWith({ "DiskRpc.cleanStorage": answer }), page = new Storage(), container = fakeContainer();
    page.render = async () => {};
    await page.bindEvents(shell, container);
    await container.querySelector("#btn-clean-all").fire("click", { currentTarget: fakeElement() });
    await new Promise((resolve) => setTimeout(resolve, 5)); // the button doesn't wait for its work
    assert.deepEqual(shell.calls.at(-1).params, { targets: ["caches", "trash"] });
    assert.match(shell.statuses.at(-1).text, words);
    assert.equal(shell.statuses.at(-1).type, type);
  }
});

test("Subsystems: a failed installation is told by its name, without the task's own text", async () => {
  const page = new (await panel("SubsystemsPanel"))(), container = fakeContainer();
  const task = { type: "subsystem-install", appId: "subsystem:dev-tools", providerId: "subsystem", status: "failed", message: RAW, error: RAW };
  await page.render(shellWith({ "SubsystemRpc.list": [{ id: "dev-tools", name: "Developer Tools" }], "TaskRunnerRpc.listTasks": [task] }), container);
  assert.match(container.innerHTML, /Developer Tools was not installed/u);
  assert.doesNotMatch(container.innerHTML, /dev\/sdb|N\/A/u);
  page.onTaskProgress({ ...task, status: "running", progress: 60 });
  assert.equal(container.querySelector("#subsystem-progress-bar-dev-tools").style.width, "60%");
});
