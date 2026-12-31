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

/** The page in a container whose fields remember what was set, on a server that refuses. */
async function refusing(overrides = {}) {
  const { default: PowerPanel } = await import("../src/client/components/panels/PowerPanel.js");
  const said = { textContent: "" };
  const shell = { t: (s) => s, log: { warn() {} }, rpc: async (method) => { if (method in overrides) { const answer = overrides[method]; if (answer instanceof Error) throw answer; return structuredClone(answer); } return method === "PowerRpc.getState" ? structuredClone(LAPTOP) : {}; } };
  const field = (props) => ({ ...props, handlers: {}, addEventListener(type, run) { this.handlers[type] = run; } });
  const radios = ["performance", "balanced"].map((value) => field({ value, checked: value === "balanced" }));
  const cards = radios.map((input) => ({ on: input.checked, querySelector: () => input, classList: { toggle(_name, on) { cards.find((card) => card.querySelector() === input).on = on; } } }));
  const timer = field({ dataset: { key: "screenOffMinutes" }, value: "30" });
  const container = { innerHTML: "",
    querySelector: (sel) => (sel === "#power-status" ? said : null),
    querySelectorAll: (sel) => ({ "input[name='power-mode']": radios, ".power-mode": cards, ".power-select": [timer] })[sel] || [] };
  const panel = new PowerPanel();
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  return { panel, container, radios, cards, timer, said };
}

test("a power mode that was not changed leaves the one in use marked, in the person's words", async () => {
  const { radios, cards, said } = await refusing({ "PowerRpc.setPowerMode": { ok: false, error: "GDBus.Error raw" } });
  Object.assign(radios[0], { checked: true }); radios[1].checked = false;
  await radios[0].handlers.change();
  assert.deepEqual([radios[1].checked, ...cards.map((card) => card.on)], [true, false, true]);
  assert.equal(said.textContent, "Could not change the power mode.");
});

test("a setting that was not saved goes back, without the system's own words", async () => {
  const { timer, said } = await refusing({ "OSConfigurationRpc.setSetting": { ok: false, error: "EROFS raw" } });
  await timer.handlers.change();
  assert.deepEqual([timer.value, said.textContent], ["5", "{what}. Try again in a moment."]);
});

test("a power state that can't be read is not shown as one without a battery", async () => {
  await assert.rejects(refusing({ "PowerRpc.getState": new Error("down") }), /down/u);
});

test("a lock that does not work is shown as off and not protected, whatever is stored", async () => {
  const input = (html) => /<input[^>]*data-key="lockAfterScreenOff"[^>]*>/u.exec(html)[0];
  const dead = (await rendered({ ...LAPTOP, lock: { chosen: true, inForce: false } })).html;
  assert.doesNotMatch(input(dead), /checked/u);
  assert.match(dead, /role="alert"[^>]*>Not protected: the screen does not lock by itself/u);
  const works = (await rendered({ ...LAPTOP, lock: { chosen: true, inForce: true } })).html;
  assert.match(input(works), /checked/u);
  assert.doesNotMatch(works, /Not protected/u);
  assert.match((await rendered({ ...LAPTOP, lock: { chosen: true, inForce: null } })).html, /could not be checked whether the screen locks/u);
  const presenting = { ...LAPTOP, presentation: true };
  assert.match((await rendered({ ...presenting, lock: { chosen: true, inForce: true } })).html, /role="alert"[^>]*>Presentation mode is on: until it ends, the screen stays on and does not lock/u);
  assert.match((await rendered({ ...presenting, lock: { chosen: true, inForce: false } })).html, /Not protected: the screen does not lock/u, "a broken lock comes first");
  assert.doesNotMatch((await rendered({ ...presenting, lock: { chosen: false, inForce: null } })).html, /Presentation mode is on/u);
});

test("the lid shows what it does now, and says when it does not lock", async () => {
  const { html } = await rendered({ ...LAPTOP, lid: { now: { battery: "nothing", ac: "nothing" }, locks: false } });
  assert.match(html, /Not protected: closing the lid does not lock/u);
  assert.equal(html.match(/<option value="nothing" selected>/gu).length, 2);
});

test("a change that was not saved is told in the person's words, never in the system's", async () => {
  const { PersonError } = await import("../src/client/components/OperationError.js");
  const { panel, shell } = await rendered(LAPTOP);
  const said = { textContent: "" }, box = { dataset: { key: "keepAwakeRemote" }, checked: false, addEventListener: (_type, run) => { box.run = run; } };
  const container = { innerHTML: "", querySelector: (sel) => (sel === "#power-status" ? said : null), querySelectorAll: (sel) => (sel === ".power-toggle" ? [box] : []) };
  let answer = async () => ({ ok: false, error: "EROFS: read-only file system, open '/home/me/x'" });
  await panel.bindEvents({ ...shell, log: { warn() {} }, rpc: (method) => (method === "PowerRpc.getState" ? Promise.resolve(LAPTOP) : answer()) }, container);
  await box.run();
  assert.equal(said.textContent, "Could not save that change. Try again in a moment.");
  answer = async () => { throw new PersonError("That did not work, so the earlier setting is back.", { code: "SETTINGS_NOT_APPLIED" }); };
  await box.run();
  assert.equal(said.textContent, "That did not work, so the earlier setting is back.");
});

test("a power mode that did not change is said in plain words, and the page shows the one the computer has", async () => {
  const { panel, shell } = await rendered(LAPTOP);
  const cards = ["performance", "balanced", "power-saver"].map((value) => {
    const radio = { value, checked: value === "power-saver" }, classes = new Set();
    return { value, radio, classes, querySelector: () => radio, classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) } };
  });
  const container = { querySelectorAll: () => cards };
  shell.log = { warn() {} };
  const said = []; panel.status = (text) => said.push(text);
  const chosen = () => cards.filter((card) => card.radio.checked && card.classes.has("active")).map((card) => card.value);
  shell.rpc = async () => ({ ok: false, code: "NOT_AT_THIS_COMPUTER", error: "raw", observed: { powerMode: "balanced" } });
  await panel.changeMode("power-saver", container);
  assert.deepEqual([chosen(), said.pop()], [["balanced"], "Only someone using this computer's own screen can change the power mode."]);
  shell.rpc = async () => { throw new Error("raw"); };
  await panel.changeMode("performance", container);
  assert.deepEqual([chosen(), said.pop()], [["balanced"], "Could not change the power mode."]);
  shell.rpc = async () => ({ ok: true });
  await panel.changeMode("performance", container);
  assert.deepEqual([chosen(), said.pop()], [["performance"], "Saved"]);
});
