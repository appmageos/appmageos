// Settings > Notifications: "Group by app" is the setting notifications.groupByApp
// (theme / on / off), in the settings schema with intents so the Assistant can change it too.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const SERVER = new URL("../../system-ui-server/src/server/", import.meta.url).pathname;

test("groupByApp is a user setting with intents and a default that follows the theme", async () => {
  const schema = JSON.parse(await readFile(`${SERVER}helpers/os-config/settings-schema.json`, "utf8"));
  const spec = schema.groups.notifications?.settings?.groupByApp;
  assert.ok(spec, "notifications.groupByApp is in the settings schema");
  assert.deepEqual([spec.type, spec.values], ["enum", ["theme", "on", "off"]]);
  assert.ok(spec.intents.some((i) => /group notifications/u.test(i)), "the Assistant can find it");
  const defaults = JSON.parse(await readFile(`${SERVER}defaults/notifications.json`, "utf8"));
  assert.equal(defaults.groupByApp, "theme");
});

test("the panel shows the current choice and saves a change through setSetting", async () => {
  const { default: NotificationsPanel } = await import("../src/client/components/panels/NotificationsPanel.js");
  assert.equal(NotificationsPanel.id, "notifications");
  let listener = null;
  const select = { addEventListener: (ev, fn) => { if (ev === "change") listener = fn; } };
  const container = { innerHTML: "", querySelector: (sel) => (sel === "#notifications-group-by-app" ? select : null) };
  const calls = [];
  const shell = { settings: { groupByApp: "off" }, t: (s) => s, rpc: async (m, i) => { calls.push([m, i]); return { ok: true }; }, showStatus() {} };
  const panel = new NotificationsPanel();
  await panel.render(shell, container);
  assert.match(container.innerHTML, /<option value="off" selected>/u);
  await panel.bindEvents(shell, container);
  await listener({ target: { value: "on" } });
  assert.deepEqual(calls.at(-1), ["OSConfigurationRpc.setSetting", { group: "notifications", key: "groupByApp", value: "on" }]);
});

// Focus modes and app priority in the same panel, through NotificationRpc.
function fakeContainer() {
  const listeners = new Map();
  const el = (key, extra = {}) => ({ ...extra, addEventListener: (ev, fn) => listeners.set(`${key}:${ev}`, fn) });
  const priority = el("prio", { dataset: { appPriority: "org.appmage.Chat" }, value: "quiet" });
  const container = {
    innerHTML: "",
    querySelector: (sel) => (sel === "#focus-mode-select" ? el("focus") : sel === "#notifications-group-by-app" ? el("group") : null),
    querySelectorAll: (sel) => (sel === "[data-app-priority]" ? [priority] : []),
  };
  return { container, listeners };
}

test("the panel shows the focus mode on now, every mode and each app's priority", async () => {
  const { default: NotificationsPanel } = await import("../src/client/components/panels/NotificationsPanel.js");
  const focus = {
    active: { id: "work", name: "Work", icon: "bi-briefcase-fill" }, source: "manual", until: null,
    modes: [{ id: "dnd", name: "Do Not Disturb", builtin: true, allowApps: [], allowPeople: [], allowUrgent: false, schedule: null, auto: {} },
      { id: "work", name: "Work", builtin: true, allowApps: ["org.appmage.Mail"], allowPeople: ["Ann"], allowUrgent: true, schedule: { days: [1], start: "09:00", end: "17:00" }, auto: { fullscreen: false, screenShare: true } }],
    appPriority: { "org.appmage.Chat": "urgent" },
  };
  const calls = [];
  const shell = { settings: { groupByApp: "theme" }, t: (s) => s, showStatus() {},
    rpc: async (m, i) => { calls.push([m, i]); if (m === "NotificationRpc.getFocus") return focus; if (m === "DesktopAppRegistryRpc.listApps") return [{ id: "org.appmage.Chat", name: "Chat" }, { id: "org.appmage.Mail", name: "Mail" }]; return { success: true }; } };
  const { container, listeners } = fakeContainer();
  const panel = new NotificationsPanel();
  await panel.render(shell, container);
  assert.match(container.innerHTML, /<option value="work" selected>Work<\/option>/u, "the mode on now is selected");
  assert.match(container.innerHTML, /data-allow-app="org\.appmage\.Mail" checked/u, "the mode being edited shows its apps");
  assert.match(container.innerHTML, /id="focus-edit-people"[^>]*value="Ann"/u, "and its people");
  assert.match(container.innerHTML, /id="focus-edit-share" checked/u, "and its automatic rules");
  assert.match(container.innerHTML, /data-app-priority="org\.appmage\.Chat"[^]*?<option value="urgent" selected>/u, "each app's priority");
  panel.rerender = async () => {};
  await panel.bindEvents(shell, container);
  await listeners.get("focus:change")({ target: { value: "dnd" } });
  assert.deepEqual(calls.find(([m]) => m === "NotificationRpc.setFocusMode"), ["NotificationRpc.setFocusMode", { mode: "dnd" }]);
  await listeners.get("prio:change")();
  assert.deepEqual(calls.find(([m]) => m === "NotificationRpc.setAppPriority"), ["NotificationRpc.setAppPriority", { appId: "org.appmage.Chat", priority: "quiet" }]);
});

test("background helpers hidden from the launcher get no priority row", async () => {
  const { default: NotificationsPanel } = await import("../src/client/components/panels/NotificationsPanel.js");
  const focus = { active: null, source: null, until: null, appPriority: {},
    modes: [{ id: "dnd", name: "Do Not Disturb", builtin: true, allowApps: [], allowPeople: [], allowUrgent: false, schedule: null, auto: {} }] };
  const shell = { settings: { groupByApp: "theme" }, t: (s) => s, showStatus() {},
    rpc: async (m) => (m === "NotificationRpc.getFocus" ? focus : m === "DesktopAppRegistryRpc.listApps"
      ? [{ id: "org.appmage.Chat", name: "Chat" }, { id: "org.appmage.Baresip", name: "Baresip", visible: false }] : { success: true }) };
  const { container } = fakeContainer();
  await new NotificationsPanel().render(shell, container);
  assert.match(container.innerHTML, /data-app-priority="org\.appmage\.Chat"/u);
  assert.doesNotMatch(container.innerHTML, /org\.appmage\.Baresip/u, "a background helper is not listed");
});

test("the times of a focus mode's schedule are read as typed; what is no time is said and not saved", async () => {
  const { default: NotificationsPanel } = await import("../src/client/components/panels/NotificationsPanel.js");
  const listeners = new Map(), calls = [], said = [];
  const field = (value, extra = {}) => ({ value, style: {}, focused: 0, focus() { this.focused += 1; }, setAttribute() {}, addEventListener() {}, ...extra });
  const fields = { "#focus-edit-name": field("Night"), "#focus-edit-schedule": field("", { checked: true }), "#focus-edit-start": field("22:00"), "#focus-edit-end": field("07:00"),
    "#focus-edit-save": { addEventListener: (_, run) => listeners.set("save", run) } };
  const container = { querySelector: (id) => fields[id] || null, querySelectorAll: () => [] };
  const shell = { t: (s) => s, showStatus: (...what) => said.push(what), rpc: async (method, input) => { calls.push([method, input]); return { success: true }; } };
  const panel = new NotificationsPanel();
  panel.shell = shell; panel.focus = { modes: [{ id: "night", name: "Night", builtin: false }] }; panel.editingId = "night"; panel.rerender = async () => {};
  panel.bindEditor(shell, container);
  fields["#focus-edit-start"].value = "1130p"; fields["#focus-edit-end"].value = "late";
  await listeners.get("save")();
  assert.deepEqual([calls.filter(([method]) => method === "NotificationRpc.saveFocusMode").length, said.at(-1)?.[1], fields["#focus-edit-end"].focused], [0, "error", 1]);
  fields["#focus-edit-end"].value = "7";
  await listeners.get("save")();
  assert.deepEqual(calls.at(-1)[1].schedule, { days: [], start: "23:30", end: "07:00" });
});
