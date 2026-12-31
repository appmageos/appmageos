// The Assistant sets language, keyboard, time zone, formats and what comes along, and moves between the
// first pages. No way through these commands makes a plan, installs or passes a page that ends with the
// person's decision.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";
import { regionOf } from "../src/client/components/BeforeYouStart.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const DISK = { stableId: "d1", model: "Test SSD", size: 512e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], children: [], detectedOperatingSystems: [], estimatedFreeBytes: 512e9 };
const REGION = { language: "en_US.UTF-8", keyboard: "us", keyboardVariant: "", timezone: "Asia/Kolkata", formats: "en_IN.UTF-8" };
const VIEWS = ["language", "network", "account", "try-or-install", "how", "who", "review"];

const old = { window: globalThis.window, document: globalThis.document, location: Object.getOwnPropertyDescriptor(globalThis, "location"), style: Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles") };
before(() => {
  globalThis.window = new EventTarget(); globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: { search: "" } });
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
});
after(() => {
  if (old.style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", old.style); else delete OsInstallerApp.prototype.applyStyles;
  globalThis.window = old.window; globalThis.document = old.document;
  if (old.location) Object.defineProperty(globalThis, "location", old.location); else delete globalThis.location;
});

function fixture(t, over = {}) {
  const app = new OsInstallerApp({ appClient: null });
  t.after(() => app.destroy());
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1, register() {},
    runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = { html: "", set innerHTML(value) { this.html = value; }, get innerHTML() { return this.html; }, querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; } };
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  app.status = { available: true, portableSetupAvailable: true }; app.disks = [DISK]; app.choiceId = "erase:d1";
  app.formatLocales = ["en_US.UTF-8", "en_IN.UTF-8", "es_ES.UTF-8"];
  app.profile = { ...app.profile, ...REGION }; app.timezoneChosen = true; app.formatsChosen = true;
  app.calls = [];
  app.rpc = async (method, params) => {
    app.calls.push([method, params]);
    if (method === "InstallerRpc.getStatus") return app.status;
    if (method === "InstallerRpc.listDisks") return [DISK];
    if (method === "InstallerRpc.getExecutionProgress") return { running: false };
    return {};
  };
  return Object.assign(app, over);
}
const decided = app => app.calls.map(([method]) => method).filter(method => /^InstallerRpc\.(create|execute|save|listRecovery)/u.test(method));
/** A command that is off for this page refuses; any other failure is a real one. */
const attempt = run => Promise.resolve().then(run).then(value => ({ value }), error => ({ error }));

test("on every page, with and without a reviewed plan, no command makes a plan, installs or passes the person's pages", async t => {
  for (const firstRun of [true, false]) for (const view of VIEWS) for (const returnView of view === "language" ? [null, "how", "who", "review"] : [null]) for (const plan of [null, { id: "p" }]) {
    for (const [name, input] of [["assistantContinue", {}], ["assistantBack", {}], ["assistantRefresh", {}], ["assistantRegion", { timezone: "Europe/Madrid", keyboard: "de" }], ["assistantCarry", { settings: false }]]) {
      const app = fixture(t, { firstRun, view, returnView, plan, _planRegion: { ...REGION }, account: { signedIn: true } });
      app.installNow = () => assert.fail("Install now");
      await attempt(() => app[name](input));
      const where = `${name} on ${view}/${returnView}`;
      assert.deepEqual(decided(app), [], where);
      if (name === "assistantContinue" && ["how", "who", "review", "try-or-install"].includes(view)) assert.equal(app.view, view, where);
      if (app.view === "review" && view !== "review") assert.ok(app.plan, `${where}: Review is shown only with the plan the person saw`);
    }
  }
});

test("region: checked first, then set and used at once; a value that isn't offered changes nothing", async t => {
  const app = fixture(t, { view: "language" });
  await app.assistantRegion({ language: "es", keyboard: "de", timezone: "Europe/Madrid", formats: "es_ES.UTF-8" });
  assert.deepEqual(regionOf(app.profile), { language: "es_ES.UTF-8", keyboard: "de", keyboardVariant: "", timezone: "Europe/Madrid", formats: "es_ES.UTF-8" });
  const methods = app.calls.map(([method, params]) => `${method}:${params?.name || params?.key || ""}`);
  for (const call of ["OSConfigurationRpc.saveSettings:keyboard-layout", "OSConfigurationRpc.setSetting:language", "OSConfigurationRpc.setSetting:formats"]) assert.ok(methods.includes(call), call);
  const before = regionOf(app.profile);
  for (const input of [{ language: "xx" }, { keyboard: "nope" }, { keyboard: "us", keyboardVariant: "nope" }, { timezone: "Moon/Base" }, { timezone: "+05:30" }, { formats: "xx_XX.UTF-8" }, { language: "en", timezone: "Moon/Base" }, {}]) {
    assert.ok((await attempt(() => app.assistantRegion(input))).error, JSON.stringify(input));
    assert.deepEqual(regionOf(app.profile), before, JSON.stringify(input));
  }
});

test("region: the answer waits until this session saved every value", async t => {
  const app = fixture(t, { view: "language" }), saved = [];
  app.rpc = async (method, params) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    if (/save|set/u.test(method)) saved.push(params.key || params.name);
    return {};
  };
  await app.assistantRegion({ language: "es", timezone: "Europe/Madrid", formats: "es_ES.UTF-8" });
  assert.deepEqual([...saved].sort(), ["formats", "keyboard-layout", "language", "locale"]);
});

test("a change to something already reviewed drops the plan and shows Your account with the reason; the same value changes nothing", async t => {
  for (const [name, input] of [["assistantRegion", { timezone: "Europe/Madrid" }], ["assistantCarry", { settings: false }]]) {
    const app = fixture(t, { view: "review", plan: { id: "p" }, _planRegion: { ...REGION } });
    await app[name](input);
    assert.equal(app.view, "who"); assert.equal(app.plan, null);
    assert.match(app.workspaceHost.html, /The Assistant changed something you had reviewed\. Select Continue to look through it again\./);
  }
  const same = fixture(t, { view: "review", plan: { id: "p", changes: [], target: {} }, _planRegion: { ...REGION } });
  same.render = () => {};
  await same.assistantRegion({ timezone: "Asia/Kolkata" });
  assert.equal(same.view, "review"); assert.equal(same.plan.id, "p");
});

test("nothing can be set while the person is asked, a plan is made or an installation runs", async t => {
  for (const state of [{ _confirming: true }, { busy: true }, { resumedExecution: true }, { portableExecution: true }, { installComplete: true }, { status: { available: false } }]) {
    const app = fixture(t, { view: "language", ...state });
    for (const [name, input] of [["assistantRegion", { keyboard: "de" }], ["assistantCarry", { settings: false }], ["assistantContinue", {}]]) assert.ok((await attempt(() => app[name](input))).error, `${name} ${JSON.stringify(state)}`);
    assert.equal(app.profile.keyboard, "us"); assert.equal(app.carry.settings, true);
  }
});

test("what comes along: only what this way to install can take", async t => {
  const app = fixture(t, { view: "how" });
  assert.ok((await attempt(() => app.assistantCarry({ keepSignedIn: true }))).error, "no sign-in to take along");
  app.account = { signedIn: true, email: "a@example.com" };
  await app.assistantCarry({ keepSignedIn: false, settings: false });
  assert.deepEqual([app.keepSignedIn, app.carry.settings], [false, false]);
  app.choiceId = "portable";
  assert.ok((await attempt(() => app.assistantCarry({ settings: true }))).error, "the USB drive takes no settings along");
});

test("signed out, Not now stays the person's; signed in, the account page can be left", async t => {
  const app = fixture(t, { view: "account", account: { signedIn: false } });
  assert.ok((await attempt(() => app.assistantContinue({}))).error);
  assert.equal(app.view, "account");
  app.account = { signedIn: true };
  await app.assistantContinue({});
  assert.equal(app.view, "try-or-install");
});
