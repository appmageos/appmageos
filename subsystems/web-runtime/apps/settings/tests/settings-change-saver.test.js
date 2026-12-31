// Settings has no Apply. Every change saves when it
// is made, shows "Saved", and on failure says why and shows the stored values again. Text saves on
// commit (change), never per keystroke. A form with its own Save is never saved on change.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function contentFixture() {
  const listeners = {};
  return {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    fire(type, target) { for (const fn of listeners[type] || []) fn({ type, target }); },
  };
}

function field({ tag = "input", type = "checkbox", manual = false, form = false } = {}) {
  return {
    tagName: tag.toUpperCase(), type,
    closest: (sel) => (sel.includes("[data-settings-manual-save]") ? (manual || form ? {} : null) : (/input|select|textarea/u.test(sel) ? {} : null)),
    matches: (sel) => sel === "input[type='search']" && type === "search",
  };
}

function shellFixture({ immediate = false, save } = {}) {
  const shell = Object.create(OsSettingsShell.prototype);
  const statuses = [];
  let reloads = 0;
  class Panel { static id = "appearance"; static immediate = immediate; }
  const panel = new Panel();
  panel.saves = 0;
  panel.save = save || (async () => { panel.saves += 1; return { success: true }; });
  Object.assign(shell, {
    activeTab: "appearance", panelsMetadata: [{ id: "appearance", immediate }], activePanelInstance: panel, config: {},
    log: { warn() {}, info() {}, error() {} }, t: (key, p) => key.replace(/\{(\w+)\}/gu, (_m, name) => p?.[name] ?? ""), element: { querySelector: () => ({}) },
    showStatus: (text, type) => statuses.push({ text, type }), loadTabSettings: async () => { reloads += 1; },
  });
  shell.changeSaver.delayMs = 10;
  const content = contentFixture();
  shell.changeSaver.bind(content);
  return { shell, panel, statuses, content, reloads: () => reloads };
}

test("a committed field change saves the page once and says Saved (no Apply)", async () => {
  const { shell, panel, statuses, content } = shellFixture();
  content.fire("change", field());
  content.fire("change", field({ tag: "select", type: "select-one" }));
  assert.equal(panel.saves, 0, "changes close together wait a moment");
  await tick(30);
  assert.equal(panel.saves, 1, "and are saved once");
  assert.deepEqual(statuses.at(-1), { text: "Saved", type: "success" });
  assert.equal(shell.changeSaver.state, "saved");
  assert.equal("applyPending" in shell, false);
});

test("typing does not save; the text saves on commit; search boxes and in-form fields never save", async () => {
  const { panel, content } = shellFixture();
  content.fire("input", field({ type: "text" }));
  content.fire("change", field({ type: "search" }));
  content.fire("change", field({ type: "text", manual: true }));
  content.fire("change", field({ type: "password", form: true })); // a password change form saves only on its Save
  await tick(30);
  assert.equal(panel.saves, 0);
  content.fire("change", field({ type: "text" })); // blur or Enter
  await tick(30);
  assert.equal(panel.saves, 1);
});

test("a control that is not a form field saves through shell.changed()", async () => {
  const { shell, panel } = shellFixture();
  assert.equal(shell.changed(), true);
  await tick(30);
  assert.equal(panel.saves, 1);
});

const SAID = "Could not save that change. Try again in a moment.";

test("a page's own reason is shown; a program's text is not", async () => {
  const { PersonError } = await import("../src/client/components/OperationError.js");
  const { shell, statuses, reloads } = shellFixture({ save: async () => { throw new PersonError("That name is taken."); } });
  assert.equal(await shell.save(), false);
  assert.deepEqual(statuses.at(-1), { text: "Couldn't save: That name is taken.", type: "error" });
  assert.equal(reloads(), 1);
});

test("a failed save is said in our words and shows the stored values again", async () => {
  const { shell, statuses, reloads } = shellFixture({ save: async () => { throw new Error("permission denied"); } });
  assert.equal(await shell.save(), false);
  assert.deepEqual(statuses.at(-1), { text: SAID, type: "error" });
  assert.equal(reloads(), 1, "the page is reloaded from what is stored");
  assert.equal(shell.changeSaver.lastResult.ok, false);
  assert.equal(shell.changeSaver.lastResult.error, "permission denied");
});

test("a save that reports success:false is a failure too", async () => {
  const { shell, statuses } = shellFixture({ save: async () => ({ success: false, error: "busy" }) });
  assert.equal(await shell.save(), false);
  assert.equal(statuses.at(-1).text, SAID);
});

test("a display change the person reverted is not reported as saved", async () => {
  const { shell, statuses } = shellFixture({ save: async () => false });
  assert.equal(await shell.save(), false);
  assert.equal(statuses.some((s) => s.text === "Saved"), false);
  assert.equal(shell.changeSaver.state, "reverted");
});

test("leaving the page saves a waiting change first", async () => {
  const { shell, panel } = shellFixture();
  shell.changeSaver.delayMs = 10_000;
  shell.changed();
  await shell.changeSaver.flush();
  assert.equal(panel.saves, 1);
});

test("saves run one at a time, in order", async () => {
  const order = [];
  let release;
  const { shell } = shellFixture({ save: async () => { order.push("start"); await new Promise((r) => { release = r; }); order.push("end"); return {}; } });
  const first = shell.save();
  const second = shell.save();
  await tick();
  assert.deepEqual(order, ["start"]);
  release(); await tick(); release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["start", "end", "start", "end"]);
});

test("a page that saves itself is not saved again by the shell, but gets the same Saved line", async () => {
  const { shell, panel, statuses, content } = shellFixture({ immediate: true });
  content.fire("change", field());
  await tick(30);
  assert.equal(panel.saves, 0, "immediate pages save their own changes");
  assert.equal(shell.changed(), false);
  await shell.changeSaver.watch("OSConfigurationRpc.setSetting", Promise.resolve({ ok: true }));
  assert.deepEqual(statuses.at(-1), { text: "Saved", type: "success" });
  await shell.changeSaver.watch("OSConfigurationRpc.setSetting", Promise.resolve({ ok: false, error: "out of range" }));
  assert.deepEqual(statuses.at(-1), { text: SAID, type: "error" });
});

test("a page writing on its own (no recent change by a person) shows nothing", async () => {
  const { shell, statuses } = shellFixture({ immediate: true });
  shell.changeSaver.lastUserChangeAt = 0;
  await shell.changeSaver.watch("OSConfigurationRpc.saveSettings", Promise.resolve(true));
  await shell.changeSaver.watch("WallpaperRpc.getWallpapers", Promise.resolve({}));
  assert.deepEqual(statuses, []);
});
