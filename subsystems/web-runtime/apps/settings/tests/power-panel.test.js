// Settings > Power shows only what this computer has and allows, and saves each change
// as one `power` setting through setSetting (the path os-cfg and the Assistant use).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const SERVER = new URL("../../system-ui-server/src/server/", import.meta.url).pathname;
const SETTINGS = { keepAwakeRemote: true, dimWhenIdle: true, screenOffMinutes: 5, lockAfterScreenOff: true, suspendOnBatteryMinutes: 15, suspendOnAcMinutes: 0,
  lidOnBattery: "suspend", lidOnAc: "suspend", powerButton: "ask", showBatteryPercent: false, lowBatteryWarning: true, autoPowerSaver: true, allowSuspend: null };
const LAPTOP = { settings: SETTINGS, allowSuspend: { allowed: true, chosen: false, reason: "hardware", default: true, defaultReason: "hardware" },
  machine: { hasBattery: true, hasLid: true, hasBacklight: true }, battery: { available: true, percentage: 81, charging: false, onBattery: true },
  powerMode: { available: true, active: "balanced", profiles: [{ profile: "performance" }, { profile: "balanced" }, { profile: "power-saver" }], degraded: "" } };
const VM = { ...LAPTOP, allowSuspend: { allowed: false, chosen: false, reason: "virtual-machine", default: false, defaultReason: "virtual-machine" },
  machine: { hasBattery: false, hasLid: false, hasBacklight: false }, battery: { available: false }, powerMode: { available: true, active: "balanced", profiles: [{ profile: "balanced" }, { profile: "power-saver" }], degraded: "" } };

async function rendered(state) {
  const { default: PowerPanel } = await import("../src/client/components/panels/PowerPanel.js");
  const calls = [];
  const shell = { t: (s, p) => Object.entries(p || {}).reduce((text, [k, v]) => text.replaceAll(`{${k}}`, v), s), rpc: async (m, i) => { calls.push([m, i]); return m === "PowerRpc.getState" ? state : { ok: true }; } };
  const container = { innerHTML: "" };
  const panel = new PowerPanel();
  await panel.render(shell, container);
  return { panel, html: container.innerHTML, calls, shell };
}

test("the power group is in the settings schema with defaults, and is this computer's own (not synced)", async () => {
  const schema = JSON.parse(await readFile(`${SERVER}helpers/os-config/settings-schema.json`, "utf8"));
  const defaults = JSON.parse(await readFile(`${SERVER}defaults/power.json`, "utf8"));
  assert.equal(schema.groups.power.sync, false);
  for (const key of Object.keys(defaults)) assert.ok(schema.groups.power.settings[key], `${key} is described`);
  assert.equal(schema.groups.power.settings.allowSuspend.optional, true, "absent = automatic");
  assert.equal("allowSuspend" in defaults, false);
  assert.equal(defaults.keepAwakeRemote, true);
});

test("a laptop shows battery, lid on battery and plugged in, the power modes and automatic suspend", async () => {
  const { html } = await rendered(LAPTOP);
  for (const key of ["showBatteryPercent", "lidOnBattery", "lidOnAc", "suspendOnBatteryMinutes", "suspendOnAcMinutes", "dimWhenIdle", "powerButton", "keepAwakeRemote", "allowSuspend"]) {
    assert.match(html, new RegExp(`data-setting-key="${key}"`, "u"), key);
  }
  assert.match(html, /81% — on battery/u);
  assert.match(html, /value="balanced" checked/u);
  assert.match(html, /<option value="suspend" selected>Suspend<\/option>/u);
  assert.match(html, /<option value="ask" selected>Ask what to do<\/option>/u);
});

test("the lock setting also covers suspend, so it stays available when the screen never turns off", async () => {
  const { html } = await rendered({ ...LAPTOP, settings: { ...SETTINGS, screenOffMinutes: 0 } });
  const input = (key) => new RegExp(`<input[^>]*data-key="${key}"[^>]*>`, "u").exec(html)?.[0];
  assert.doesNotMatch(input("lockAfterScreenOff"), /disabled/u);
  assert.match(input("dimWhenIdle"), /disabled/u);
});

test("a virtual machine hides Suspend everywhere, the lid and the battery, and says why suspend is off", async () => {
  const { html } = await rendered(VM);
  for (const key of ["suspendOnAcMinutes", "lidOnAc", "showBatteryPercent", "dimWhenIdle"]) assert.doesNotMatch(html, new RegExp(`data-setting-key="${key}"`, "u"), key);
  assert.doesNotMatch(html, /<option value="suspend"/u, "no Suspend choice for the power button");
  assert.match(html, /virtual machine/u);
  assert.match(html, /data-key="allowSuspend" >/u, "Allow suspend is shown unchecked");
  assert.match(html, /value="performance" [^>]*disabled/u, "a mode the hardware does not offer is disabled");
});

test("a change is saved at once as one power setting through setSetting", async () => {
  const { panel, calls, shell } = await rendered(LAPTOP);
  const handlers = {};
  const el = (key) => ({ dataset: { key }, value: key === "lidOnAc" ? "nothing" : "10", checked: false, addEventListener: (_e, fn) => { handlers[key] = fn; } });
  const container = {
    querySelectorAll: (sel) => (sel === ".power-toggle" ? [el("keepAwakeRemote")] : sel === ".power-select" ? [el("lidOnAc"), el("screenOffMinutes")] : []),
    querySelector: () => null,
  };
  await panel.bindEvents(shell, container);
  await handlers.lidOnAc();
  await handlers.screenOffMinutes();
  await handlers.keepAwakeRemote();
  const saves = calls.filter(([m]) => m === "OSConfigurationRpc.setSetting").map(([, p]) => p);
  assert.deepEqual(saves, [
    { group: "power", key: "lidOnAc", value: "nothing" },
    { group: "power", key: "screenOffMinutes", value: 10 },
    { group: "power", key: "keepAwakeRemote", value: false },
  ]);
});
