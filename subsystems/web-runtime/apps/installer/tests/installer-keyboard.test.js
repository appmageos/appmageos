// The installer with the keyboard alone: every page is walked with key presses
// only, in a small DOM (helpers/mini-dom.js) holding the installer's real markup and events.
// A new page puts the focus on its heading (no ring: framework-base.css), Tab goes through the
// page's controls in order, Enter presses the primary action unless the focus uses Enter itself,
// Escape never closes anything but an open picker, the focus survives the page's redraws.
import test from "node:test";
import assert from "node:assert/strict";
import { MiniDocument, MiniElement, MiniEvent, tabOrder, pressTab } from "./helpers/mini-dom.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { handleInstallerKey, ownsEnter, listIndex, captureFocus, restoreFocus } from "../src/client/components/installerKeyboard.js";

const ERASE_DISK = { stableId: "disk-1", model: "Test SSD", size: 256e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], children: [], detectedOperatingSystems: [], estimatedFreeBytes: 256e9 };
const OTHER_DISK = { ...ERASE_DISK, stableId: "disk-2", model: "Other SSD" };

async function setup(t, { view = "language", firstRun = false } = {}) {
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
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "installer-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = host;
  app.firstRun = firstRun;
  app.rpc = async () => ({});
  app.calls = [];
  app.showError = async message => { app.calls.push(["error", message]); };
  app.requestPower = action => app.calls.push(["power", action]);
  app.status = { available: true, portableSetupAvailable: false };
  app.disks = [ERASE_DISK, OTHER_DISK]; app.ensureChoice();
  app.view = view;
  t.after(() => {
    try { app.destroy(); } catch { /* already gone */ }
    if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
    Object.assign(globalThis, { document: saved.document, window: saved.window, FormData: saved.FormData, getComputedStyle: saved.getComputedStyle });
    if (saved.localStorage) Object.defineProperty(globalThis, "localStorage", saved.localStorage); else delete globalThis.localStorage;
  });
  app.render();
  return { app, doc, host, focused: () => doc.activeElement, key: (k, init) => doc.activeElement.key(k, init) };
}

const label = el => el ? `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.getAttribute("data-ssid") ? `[${el.getAttribute("data-ssid")}]` : ""}${!el.id && el.getAttribute("name") ? `[name=${el.getAttribute("name")}]` : ""}` : "none";

test("Language, region and time: the heading first, then the page's fields in order, then Continue; Enter goes on", async t => {
  const { app, host, focused, key, doc } = await setup(t, { view: "language" });
  assert.equal(focused().tagName, "H2", "a new page focuses its heading");
  assert.equal(focused().getAttribute("tabindex"), "-1", "a heading is read out, never a tab stop");
  assert.match(focused().textContent, /Language, region and time/u);
  const order = [];
  for (let i = 0; i < tabOrder(host).length; i++) order.push(label(pressTab(doc, host)));
  assert.deepEqual(order, ["select#installer-language-select", "select#installer-keyboard-select", "button#installer-timezone-change", "button#installer-formats-change", "button"],
    "page controls in reading order; the header's logo and badge are not stops; Continue last");
  // Back on the heading, Enter is Continue (the form's own submit: language and keyboard apply).
  host.querySelector(".installer-main h2").focus();
  let submitted = false;
  host.querySelector("#installer-language-form").addEventListener("submit", () => { submitted = true; });
  key("Enter");
  assert.equal(submitted, true, "Enter on the page presses Continue");
  assert.notEqual(app.view, "language", "and goes on");
});

test("Escape never closes the installer; the time zone picker opens, moves with arrows and Home/End, and Escape returns to its field", async t => {
  const { loadTimezoneTable } = await import("../../system-ui-server/src/client/components/OsTimezonePicker.js");
  const places = [
    { zone: "Europe/Berlin", countryCodes: ["DE"], city: "Berlin" }, { zone: "Asia/Kolkata", countryCodes: ["IN"], city: "Kolkata" },
    { zone: "America/New_York", countryCodes: ["US"], city: "New York" }, { zone: "Asia/Tokyo", countryCodes: ["JP"], city: "Tokyo" },
    { zone: "Asia/Seoul", countryCodes: ["KR"], city: "Seoul" },
  ];
  // The zone table is cached for the whole run: another test may have loaded a smaller one first.
  const rows = await loadTimezoneTable(async () => places.map(p => ({ ...p })));
  const added = places.filter(p => !rows.some(r => r.zone === p.zone));
  rows.push(...added);
  t.after(() => { for (const p of added) rows.splice(rows.findIndex(r => r.zone === p.zone), 1); });
  const { app, host, focused, key } = await setup(t, { view: "language" });
  const event = key("Escape");
  assert.equal(event.defaultPrevented, true, "Escape is taken, so nothing outside closes the installer");
  assert.equal(app.view, "language"); assert.deepEqual(app.calls, []);
  const change = host.querySelector("#installer-timezone-change");
  change.focus(); key("Enter");
  const input = focused();
  assert.ok(input.classList.contains("os-tz-input"), `${label(input)} ${input.className}: Enter on the field opens the search and puts the focus in it`);
  const options = () => host.querySelectorAll('[data-installer-region="timezone"] [role=option]');
  const active = () => options().findIndex(o => o.getAttribute("aria-selected") === "true");
  input.value = "Asia"; input.dispatchEvent(new MiniEvent("input")); // type to search
  assert.ok(options().length >= 2, `the search finds places (${options().length})`);
  assert.equal(active(), 0, "the first match is ready for Enter");
  key("ArrowDown"); assert.equal(active(), 1);
  key("End"); assert.equal(active(), options().length - 1, "End: the last place");
  key("Home"); assert.equal(active(), 0, "Home: the first place");
  // Escape clears the search first, then closes the picker.
  assert.equal(key("Escape").propagationStopped, true, "the picker takes its own Escape");
  const escape = key("Escape");
  assert.equal(escape.propagationStopped, true, "the picker takes its own Escape");
  assert.equal(focused(), host.querySelector("#installer-timezone-change"), "the focus is back on the field");
  assert.equal(app.view, "language", "and the installer stays open");
});

test("Network: the Wi-Fi list moves with Up/Down/Home/End, wraps, and keeps its row through a redraw", async t => {
  const { app, host, key, focused } = await setup(t, { view: "language" });
  const networks = [{ ssid: "Home", signal: 80, secured: true }, { ssid: "Cafe", signal: 50 }, { ssid: "Office", signal: 30, secured: true }];
  const connected = [];
  app.network = { networks, connecting: null, online: false, view: () => ({ phase: "offline", wifi: { available: true }, networks, connecting: null }), rescan() {}, openSignIn() {}, dispose() {}, stop() {} };
  app.connectWifiNetwork = async network => connected.push(network.ssid);
  app.view = "network"; app.render();
  assert.equal(focused().tagName, "H2");
  const rows = () => host.querySelectorAll(".installer-network-row");
  rows()[0].focus();
  key("ArrowDown"); assert.equal(focused(), rows()[1]);
  key("End"); assert.equal(focused(), rows()[2]);
  key("ArrowDown"); assert.equal(focused(), rows()[0], "wraps");
  key("ArrowUp"); assert.equal(focused().getAttribute("data-ssid"), "Office");
  app.render(); // a scan result redraws the page
  assert.equal(focused().getAttribute("data-ssid"), "Office", "the same row keeps the focus after a redraw");
  key("Enter");
  assert.deepEqual(connected, ["Office"], "Enter connects to the focused network");
  assert.ok(tabOrder(host).some(el => el.classList.contains("installer-back")), "Back is reachable with Tab");
  host.querySelector(".installer-main h2").focus();
  key("ArrowLeft", { altKey: true });
  assert.equal(app.view, "language", "Alt+Left is Back");
});

test("How to install: the arrows move the choice and the focus stays on it through the redraw; Enter continues", async t => {
  const { app, host, key, focused } = await setup(t, { view: "how" });
  assert.match(focused().textContent, /How do you want to install/u);
  const radios = () => host.querySelectorAll('input[name="install-option"]');
  const first = radios().find(r => r.checked);
  assert.ok(first, "the recommended way is chosen");
  first.focus();
  key("ArrowDown");
  assert.notEqual(app.choiceId, first.value, "the choice moved");
  assert.equal(focused().getAttribute("name"), "install-option", "after the redraw the focus is still on the radio group");
  assert.equal(focused().value, app.choiceId, "on the new choice");
  assert.equal(focused().checked, true);
  const continueButton = host.querySelector("#installer-how-continue");
  assert.equal(continueButton?.disabled, false);
  key("Enter");
  assert.equal(app.view, "who", "Enter on a choice presses Continue");
});

test("Your account: the fields in order, the focus survives a redraw, Enter in a field submits the form (its checks run)", async t => {
  const { app, host, key, focused, doc } = await setup(t, { view: "who" });
  assert.match(focused().textContent, /Your account/u);
  const order = [];
  for (let i = 0; i < tabOrder(host).length; i++) order.push(label(pressTab(doc, host)));
  assert.deepEqual(order.slice(0, 3), ["input[name=fullName]", "input[name=username]", "input[name=computerName]"]);
  assert.deepEqual(order.slice(-2), ["button", "button"], "Back, then Continue");
  host.querySelector("input[name='username']").focus();
  app.render(); // a network or account update redraws the page
  assert.equal(focused().getAttribute("name"), "username", "typing goes on in the same field");
  key("Enter");
  assert.equal(app.calls[0]?.[0], "error", "Enter submitted: the form's own check reports the short password");
  assert.equal(app.view, "who");
});

test("Review: no acknowledgement box; Enter on Install now presses it (its dialog is the one confirmation)", async t => {
  const { app, host, key, focused } = await setup(t, { view: "review" });
  app.profile.timezone = "Europe/Berlin";
  app.plan = { id: "plan-1", target: { size: 256e9 } };
  app.installNow = () => app.calls.push(["install-now"]);
  app.render();
  assert.equal(host.querySelector("#installer-erase-ack") || host.querySelector("#reinstall-ack") || host.querySelector("#coexist-ack"), null, "no acknowledgement box");
  const install = host.querySelector("#installer-install-now");
  assert.ok(install && tabOrder(host).includes(install), "Install now is enabled and a tab stop");
  install.focus();
  assert.equal(focused().id, "installer-install-now");
  key("Enter");
  assert.deepEqual(app.calls, [["install-now"]], "Enter presses Install now");
});

test("AppMage Account and Try or Install: no hidden default action; Enter on a button presses only that button", async t => {
  const { app, host, key, focused } = await setup(t, { view: "account", firstRun: true });
  assert.equal(focused().tagName, "H2");
  const order = tabOrder(host).map(label);
  assert.ok(order[0].includes("installer-account-signin"), "Sign in is the first stop");
  key("Enter");
  assert.equal(app.view, "account", "signed out, Enter on the page does not skip the account (Not now is quiet)");
  app.view = "try-or-install"; app.render();
  assert.equal(focused().tagName, "H2");
  assert.ok(tabOrder(host).length >= 2, "Try and Install are tab stops");
  key("Enter");
  assert.equal(app.view, "try-or-install", "nothing is chosen for the person");
});

test("the rules: what uses Enter itself, the list moves, a description that survives a redraw", () => {
  const doc = new MiniDocument();
  const host = doc.createElement("div"); host.parentNode = doc.body; doc.body.children.push(host);
  host.innerHTML = `<main class="installer-main"><h2>Title</h2><input type="text" name="a"><input type="checkbox" id="c"><select name="s"></select><button id="b">B</button>
    <div class="os-tz"><input class="os-tz-input"></div></main><nav class="installer-navigation"><button class="installer-button primary" disabled>Go</button></nav>`;
  const [text, box, select, button, tz] = ["input[name=a]", "#c", "select", "#b", ".os-tz-input"].map(s => host.querySelector(s));
  assert.equal(ownsEnter(text), true); assert.equal(ownsEnter(select), true); assert.equal(ownsEnter(button), true); assert.equal(ownsEnter(tz), true);
  assert.equal(ownsEnter(box), false, "a check box does not use Enter");
  box.focus();
  assert.equal(handleInstallerKey(host, { key: "Enter", preventDefault() {} }, doc), null, "a disabled primary action is not pressed");
  assert.deepEqual([listIndex("ArrowDown", 2, 3), listIndex("ArrowUp", 0, 3), listIndex("Home", 1, 3), listIndex("End", 0, 3)], [0, 2, 0, 2]);
  const saved = captureFocus(host, doc);
  host.innerHTML = `<main class="installer-main"><h2>Title</h2><input type="checkbox" id="c"></main>`;
  doc.activeElement = doc.body;
  assert.equal(restoreFocus(host, saved, doc), true);
  assert.equal(doc.activeElement.id, "c");
  assert.ok(doc.activeElement instanceof MiniElement);
});
