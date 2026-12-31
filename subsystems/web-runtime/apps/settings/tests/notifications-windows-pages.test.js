// Notifications and Windows: a refused change goes back and is said plainly, a list that can't be read is not "none",
// and nothing the person made is deleted or replaced without asking.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null, getElementById: () => ({}) } });
const down = new Error("ECONNRESET raw");
const mode = (id, name, builtin) => ({ id, name, builtin, icon: "bi-x", allowApps: [], allowPeople: [], allowUrgent: true, schedule: null, auto: {} });
const FOCUS = { active: null, modes: [mode("work", "Work", true), mode("reading", "Reading", false)], appPriority: { "a.chat": "quiet" } };
const READS = { "NotificationRpc.getFocus": FOCUS, "DesktopAppRegistryRpc.listApps": [{ id: "a.chat", name: "Chat" }],
  "DesktopWindowRpc.listWindowPlaces": { layouts: [{ name: "Coding", apps: [] }] } };

async function open(name, answers = {}, extra = {}) {
  const calls = [];
  const shell = countingShell({ asked: [], destructiveDialog: async (text) => { shell.asked.push(text); return false; }, ...extra,
    rpc: async (method, params) => { calls.push([method, params]); const answer = { ...READS, ...answers }[method]; if (answer instanceof Error) throw answer; return structuredClone(answer ?? { ok: true }); } });
  const panel = new (await import(`../src/client/components/panels/${name}.js`)).default(), container = fakeContainer();
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  return { shell, panel, container, calls, did: (method) => calls.filter(([one]) => one === method).map(([, params]) => params) };
}

test("focus modes, apps or saved layouts that can't be read are not shown as none", async () => {
  await assert.rejects(open("NotificationsPanel", { "NotificationRpc.getFocus": down }), down);
  await assert.rejects(open("NotificationsPanel", { "DesktopAppRegistryRpc.listApps": down }), down);
  await assert.rejects(open("WindowBehaviorPanel", { "DesktopWindowRpc.listWindowPlaces": down }), down);
});

test("the page drawn again after a change shows what is stored, not what it opened with", async () => {
  const stored = { groupByApp: "on" };
  const page = await open("NotificationsPanel", { "OSConfigurationRpc.getSettings": stored }, { settings: { groupByApp: "off" } });
  assert.match(page.container.innerHTML, /<option value="on" selected>/u);
});

test("an app's priority that was refused goes back, without the system's words", async () => {
  const page = await open("NotificationsPanel", { "NotificationRpc.setAppPriority": { success: false, error: "raw" } });
  const select = page.container.querySelector("[data-app-priority]");
  Object.assign(select.dataset, { appPriority: "a.chat" });
  select.value = "urgent";
  await select.fire("change");
  assert.equal(select.value, "quiet");
  assert.deepEqual(page.shell.statuses.map(({ text }) => text), ["Could not save that change."]);
});

test("deleting a focus mode or a layout asks first", async () => {
  const page = await open("NotificationsPanel");
  page.panel.editingId = "reading";
  await page.container.querySelector("#focus-edit-delete").fire("click");
  assert.equal(page.shell.asked.length, 1);
  assert.deepEqual(page.did("NotificationRpc.deleteFocusMode"), []);
  const windows = await open("WindowBehaviorPanel");
  const target = { closest: (sel) => (sel === "[data-layout]" ? { dataset: { layout: "Coding" } } : sel === ".window-layout-delete" ? {} : null) };
  await windows.container.querySelector("#window-layouts").fire("click", { target });
  assert.equal(windows.shell.asked.length, 1);
  assert.deepEqual(windows.did("DesktopWindowRpc.deleteWindowLayout"), []);
});

test("a new focus mode with the name of another does not replace it", async () => {
  const page = await open("NotificationsPanel");
  await page.container.querySelector("#focus-mode-new").fire("click");
  page.container.querySelector("#focus-edit-name").value = "Reading";
  await page.container.querySelector("#focus-edit-save").listeners.click.at(-1)();
  assert.deepEqual(page.did("NotificationRpc.saveFocusMode"), []);
  assert.equal(page.shell.statuses.at(-1).text, "There is a focus mode with this name already.");
});

test("a window option is saved as one setting and goes back when refused", async () => {
  const page = await open("WindowBehaviorPanel", { "OSConfigurationRpc.getSettings": { snapGrid: "fine" }, "OSConfigurationRpc.setSetting": { ok: false, error: "raw" } });
  const grid = page.container.querySelector("#window-snap-grid");
  grid.value = "coarse";
  await grid.fire("change");
  assert.deepEqual(page.did("OSConfigurationRpc.setSetting"), [{ group: "desktop-behavior", key: "snapGrid", value: "coarse" }]);
  assert.equal(grid.value, "fine");
});
