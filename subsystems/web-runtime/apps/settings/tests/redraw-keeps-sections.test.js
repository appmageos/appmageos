// A page that is drawn again (a setting changed, here or elsewhere) keeps the sections open that the person had opened.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSettingsShell } from "../src/client/components/OsSettingsShell.js";

function section(name, expanded = false) {
  const names = new Set(expanded ? ["expanded"] : []);
  return { dataset: { section: name }, classList: { contains: (one) => names.has(one), toggle: (one, on) => (on ? names.add(one) : names.delete(one)) } };
}

test("a page drawn again keeps its open sections open and its closed ones closed", async () => {
  let drawn = [];
  const container = { querySelectorAll: (selector) => (selector.includes(".settings-accordion-group") ? drawn : []) };
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, { activeTab: "launcher-apps", _readGuard: { reset() {}, failed: false }, log: { warn() {} }, refreshAvailability: async () => {},
    activePanelInstance: { render: async () => { drawn = [section("first", true), section("apps"), section("search")]; } } });
  const root = { querySelector: () => container }, open = () => drawn.filter((one) => one.classList.contains("expanded")).map((one) => one.dataset.section);
  await shell.drawActivePanel(root);
  assert.deepEqual(open(), ["first"], "a page that opens starts as it is drawn");
  drawn[0].classList.toggle("expanded", false); drawn[1].classList.toggle("expanded", true);
  await shell.drawActivePanel(root);
  assert.deepEqual(open(), ["apps"]);
});
