// A button or switch that fails says it in our own words. The text of the error, which comes from a program,
// is only logged; a page's own sentence is shown when it throws a PersonError.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ document: globalThis.document });
const { OsSettingsShell } = await import("../src/client/components/OsSettingsShell.js");

const RAW = "ENOENT: /home/someone/.config/x (org.freedesktop.DBus.Error.Failed)";
function shell() {
  const shown = [], logged = [], made = Object.create(OsSettingsShell.prototype);
  Object.defineProperty(made, "log", { value: { warn: (...args) => logged.push(args), info() {}, debug() {}, error() {} } });
  return Object.assign(made, { shown, logged, activeTab: "disks", showStatus: (text, type) => shown.push([text, type]),
    t: (key, params = {}) => key.replace(/\{(\w+)\}/gu, (_m, name) => params[name]) });
}

test("a program's text never reaches the status line, only the log; the page still gets the error", async () => {
  for (const [errorPrefix, said] of [[undefined, "Operation failed. Try again in a moment."], ["Rename failed", "Rename failed. Try again in a moment."], ["Not ejected.", "Not ejected. Try again in a moment."]]) {
    const own = shell(), failure = Object.assign(new Error(RAW), { code: "EIO" });
    await assert.rejects(own.runPanelOperation({ errorPrefix }, async () => { throw failure; }), failure);
    assert.deepEqual(own.shown.at(-1), [said, "error"]);
    assert.match(JSON.stringify(own.logged), /ENOENT.*disks|disks.*ENOENT/u);
  }
  const own = shell();
  await assert.rejects(own.runPanelOperation({}, () => Promise.reject(RAW)), (thrown) => thrown === RAW);
  assert.doesNotMatch(JSON.stringify(own.shown), /ENOENT/u, "a thrown text is no sentence for the person either");
});

test("a page's own sentence is shown, and a refused unlock says that Settings is locked", async () => {
  const { PersonError } = await import("../src/client/components/OperationError.js");
  const own = shell();
  await assert.rejects(own.runPanelOperation({ errorPrefix: "Not ejected" }, async () => { throw new PersonError("Files still uses this disk.", { cause: new Error(RAW) }); }));
  assert.deepEqual(own.shown.at(-1), ["Not ejected: Files still uses this disk.", "error"]);
  own.requestElevationForApp = async () => null;
  await assert.rejects(own.runPanelOperation({}, () => own.ensureElevated()), { code: "NOT_UNLOCKED" });
  assert.deepEqual(own.shown.at(-1), ["Operation failed: Settings is locked. Unlock Settings, then try again.", "error"]);
});

test("a change made elsewhere is named in the status line also when a button saved it", async () => {
  const own = shell();
  own._settingsRevisions = new Map();
  own.rpc = async () => ({});
  await assert.rejects(own.runPanelOperation({ errorPrefix: "Not saved" }, async () => { throw await own.settingsConflict("power", { keys: ["lid"] }); }), { code: "SETTINGS_CONFLICT", keys: ["lid"] });
  assert.match(own.shown.at(-1)[0], /^Not saved: Changed elsewhere since this page opened: lid\./u);
});
