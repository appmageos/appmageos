// settings-app.md, "Stored is not yet in force": the Settings window says what became of a change, never "Saved" for one
// that is not in force, and shows what is stored.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";
import { failureText } from "../src/client/components/OperationError.js";

const fill = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name] ?? "");
const refused = (saved, reason = "DISPLAY_NOT_CHANGED") => Object.assign(new Error("server's English"), { code: "SETTINGS_NOT_APPLIED", details: { group: "x", reason, saved } });

/** The real shell and saver with an open page; ANSWER is what the server does with any call. */
function open(answer, { page = "own" } = {}) {
  const statuses = [];
  let reloads = 0;
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, {
    appClient: { rpcClient: { call: async () => answer() } }, config: {}, activeTab: "display", settings: {}, _settingsRevisions: new Map(), panelsMetadata: [],
    log: { warn() {}, info() {}, error() {} }, t: fill, element: { querySelector: () => null },
    showStatus: (text, type) => statuses.push([text, type]), loadTabSettings: async () => { reloads += 1; },
  });
  const save = () => shell.rpc("OSConfigurationRpc.setSetting", { group: "x", key: "y", value: 1 });
  shell.activePanelInstance = page === "shared" ? { save } : {};
  shell.changeSaver.lastUserChangeAt = Date.now();
  return { shell, statuses, save, reloads: () => reloads };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

for (const page of ["own", "shared"]) {
  const make = (w) => (page === "shared" ? w.shell.changeSaver.saveNow() : w.save().catch(() => {}));
  test(`${page} save: a change that is not in force says why and the page reads again`, async () => {
    for (const [saved, text] of [[false, "That did not work, so the earlier setting is back. The screen did not accept it."], [true, "Saved, but not in force everywhere. The screen did not accept it."]]) {
      const w = open(async () => { throw refused(saved); }, { page });
      await make(w);
      await settle();
      assert.deepEqual(w.statuses.at(-1), [text, "error"]);
      assert.equal(w.reloads(), 1);
      assert.ok(!w.statuses.some(([said]) => said === "Saved"));
    }
  });
  test(`${page} save: one that takes effect later says that in place of "Saved", and the next one says "Saved" again`, async () => {
    let applied = "later";
    const w = open(async () => ({ ok: true, applied }), { page });
    await make(w);
    assert.deepEqual(w.statuses.at(-1), ["Saved. It takes effect the next time you sign in.", "info"]);
    applied = "pending";
    await make(w);
    assert.match(w.statuses.at(-1)[0], /still being applied/u);
    applied = "now";
    await make(w);
    assert.deepEqual(w.statuses.at(-1), ["Saved", "success"]);
  });
}

test("a failure told after the answer is said and the page reads again", async () => {
  const w = open(async () => true);
  await w.shell.settingNotApplied({ group: "x", reason: "CLOCK_NOT_CHANGED", saved: false });
  assert.deepEqual(w.statuses, [["That did not work, so the earlier setting is back. The clock of this computer did not accept it.", "error"]]);
  assert.equal(w.reloads(), 1);
  const { state, lastResult } = w.shell.changeSaver; // what settings.state tells the Assistant
  assert.deepEqual([state, lastResult.ok, lastResult.error], ["failed", false, w.statuses[0][0]]);
});

test("the note of a save nobody watched does not reach the next save", async () => {
  let applied = "later";
  const w = open(async () => ({ ok: true, applied }));
  w.shell.changeSaver.lastUserChangeAt = 0; // long after the last click
  await w.save();
  assert.deepEqual(w.statuses, []);
  applied = "now";
  w.shell.changeSaver.lastUserChangeAt = Date.now();
  await w.save();
  assert.deepEqual(w.statuses, [["Saved", "success"]]);
  assert.equal("notYetInForce" in w.shell.changeSaver.lastResult, false);
});

test("the Assistant learns too that a saved change is not in force yet", async () => {
  let applied = "later";
  const w = open(async () => ({ ok: true, applied }));
  await w.save();
  assert.equal(w.shell.changeSaver.lastResult.notYetInForce, "Saved. It takes effect the next time you sign in.");
  applied = "now";
  await w.save();
  assert.equal("notYetInForce" in w.shell.changeSaver.lastResult, false);
});

test("a page's own button puts nothing before a sentence that says it all", async () => {
  const w = open(async () => { throw refused(false); });
  const error = await w.save().catch((e) => e);
  assert.equal(failureText(error, "Could not reset", fill), "That did not work, so the earlier setting is back. The screen did not accept it.");
});
