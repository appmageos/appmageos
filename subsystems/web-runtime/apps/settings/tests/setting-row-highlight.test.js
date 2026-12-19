// The row of a setting the Assistant changed (or is showing how to change) is
// outlined in the open Settings panel. Generic: data-setting, then the control's id, then the label.
import test from "node:test";
import assert from "node:assert/strict";
import { findSettingRow, flashSettingRow, ROW_FLASH_CLASS } from "../src/client/components/panels/helpers/settingRowHighlight.js";

function el({ id = "", cls = "", setting = null, text = "", parent = null, tag = "div" } = {}) {
  const node = { id, tagName: tag.toUpperCase(), className: cls, dataset: setting ? { setting } : {}, textContent: text, parent,
    scrolled: false, scrollIntoView() { this.scrolled = true; },
    classList: { set: new Set(cls.split(" ").filter(Boolean)), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, contains(c) { return this.set.has(c); } } };
  node.matches = (sel) => sel.split(",").map((s) => s.trim()).some((s) => (s.startsWith(".") ? node.classList.contains(s.slice(1)) : s.toUpperCase() === node.tagName));
  node.closest = (sel) => { let n = node; while (n) { if (n.matches(sel)) return n; n = n.parent; } return null; };
  return node;
}

function panel() {
  const motionRow = el({ cls: "settings-row", text: "Reduce motion Turn off animations" });
  const motion = el({ id: "appearance-reduced-motion", tag: "input", parent: motionRow });
  const tabsRow = el({ cls: "settings-row", setting: "desktop-behavior.openInTabs", text: "Open Files & Folders in Tabs" });
  const fontRow = el({ cls: "settings-row", text: "Interface font Inter" });
  const font = el({ id: "typography-uiFont", tag: "input", parent: fontRow });
  const clockRow = el({ cls: "settings-row", text: "Use 24-hour clock" });
  const rows = [motionRow, tabsRow, fontRow, clockRow];
  const controls = [motion, font];
  const root = {
    querySelector: (sel) => {
      const m = /^\[data-setting="(.+)"\]$/u.exec(sel);
      return m ? rows.find((r) => r.dataset.setting === m[1].replace(/\\/gu, "")) || null : null;
    },
    querySelectorAll: (sel) => (sel.startsWith("input[id]") ? controls : rows),
  };
  return { root, motionRow, tabsRow, fontRow, clockRow };
}

test("a row is found by data-setting, by its control's id, or by its label", () => {
  const p = panel();
  assert.equal(findSettingRow(p.root, { group: "desktop-behavior", key: "openInTabs" }), p.tabsRow);
  assert.equal(findSettingRow(p.root, { group: "appearance", key: "reducedMotion" }), p.motionRow, "appearance-reduced-motion");
  assert.equal(findSettingRow(p.root, { group: "appearance", key: "uiFont" }), p.fontRow, "typography-uiFont");
  assert.equal(findSettingRow(p.root, { group: "locale", key: "use24h", label: "Use 24-hour clock (true = 24h)" }), p.clockRow, "by label");
  assert.equal(findSettingRow(p.root, { group: "dock", key: "position", label: "Dock position" }), null, "not on this panel: nothing");
});

test("flashing outlines the row for a moment and brings it into view", async () => {
  const p = panel();
  const row = flashSettingRow(p.root, { group: "appearance", key: "reducedMotion" }, { ms: 20 });
  assert.equal(row, p.motionRow);
  assert.equal(row.classList.contains(ROW_FLASH_CLASS), true);
  assert.equal(row.scrolled, true);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(row.classList.contains(ROW_FLASH_CLASS), false);
});

test("the Settings window listens for the Assistant's changes and show-me-how, and the switch is in Default Applications", async () => {
  const { readFile } = await import("node:fs/promises");
  const shell = await readFile(new URL("../src/client/components/OsSettingsShell.js", import.meta.url), "utf8");
  assert.match(shell, /socket\.on\("assistant:settings-change", this\._assistantRowHandler\)/u);
  assert.match(shell, /socket\.on\("assistant:show-how", this\._assistantRowHandler\)/u);
  assert.match(shell, /socket\.off\("assistant:settings-change"/u);
  assert.match(shell, /showAssistantActions === false\) return/u, "off in Settings: no outline");
  const panelSource = await readFile(new URL("../src/client/components/panels/DefaultAppsPanel.js", import.meta.url), "utf8");
  assert.match(panelSource, /id="show-assistant-actions"/u);
  assert.match(panelSource, /showAssistantActions: Boolean\(e\.target\.checked\)/u);
});
