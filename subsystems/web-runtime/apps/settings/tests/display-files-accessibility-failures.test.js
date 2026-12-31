// Display, File Search and Accessibility: what can't be read is not invented, a refusal is said in the person's words.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null, getElementById: () => ({}) } });
const load = async (name) => new (await import(`../src/client/components/panels/${name}.js`)).default();
const down = Object.assign(new Error("EACCES: /home/x raw"), { code: "EACCES" });
const STATUS = { enabled: true, running: true, entries: 3, showHidden: false, recentFiles: true, includedFolders: ["/home/x/A"], excludedFolders: [] };

async function open(name, answers = {}) {
  const shell = countingShell({ rpc: async (method) => { const answer = answers[method]; if (answer instanceof Error) throw answer; return structuredClone(answer ?? {}); } });
  const panel = await load(name), container = fakeContainer();
  await panel.render(shell, container);
  await panel.bindEvents?.(shell, container);
  return { shell, panel, container, said: () => shell.statuses.map(({ text }) => text) };
}

test("screens that can't be read are not a page without screens", async () => {
  await assert.rejects(open("DisplayPanel", { "OSConfigurationRpc.getDisplays": down }), down);
});

test("a file index that can't be read is not shown as on", async () => {
  await assert.rejects(open("FileSearchPanel", { "FileIndexRpc.getStatus": down }), down);
});

test("each thing refused on File Search is said for what it was", async () => {
  const page = await open("FileSearchPanel", { "FileIndexRpc.getStatus": STATUS, "FileIndexRpc.rebuild": down, "LauncherRpc.clearRecentFiles": down, "OSConfigurationRpc.setSetting": { ok: false, error: "raw" }, "FileIndexRpc.addFolder": Object.assign(new Error("raw"), { code: "NOT_A_FOLDER" }) });
  page.panel.pickFolder = async () => "/home/x/gone";
  await page.container.querySelector("#file-index-rebuild").fire("click");
  await page.container.querySelector("#file-index-clear-recent").fire("click");
  await page.container.querySelector("#file-index-hidden").fire("change");
  await page.container.querySelector("[data-add-folder]").fire("click");
  assert.deepEqual(page.said(), ["The index could not be rebuilt. Try again.", "The history was not cleared. Try again.", "Could not save that change.", "This folder can't be used. Choose another one."]);
});

test("an accessibility setting that was refused is said without the system's words", async () => {
  for (const answer of [down, { ok: false, error: "raw" }]) {
    const page = await open("AccessibilityPanel", { "OSConfigurationRpc.setSetting": answer });
    await page.panel._save("magnifier", true);
    assert.deepEqual(page.said(), ["Could not save that change."]);
  }
});
