import test from "node:test";
import assert from "node:assert/strict";
import { OS_PRESETS } from "@appmage/app-sdk/presets";
import { withSystemApplets } from "../src/client/components/panel/OsDesktopPanel.js";

const ids = (layout) => [...layout.left, ...layout.center, ...layout.right];

test("every style's status panel shows the recording indicator, just before the status area", () => {
  let checked = 0;
  for (const [style, preset] of Object.entries(OS_PRESETS)) {
    const panels = Object.values(preset?.panels || preset?.panel?.panels || {}).map(p => p.layout).filter(Boolean);
    const layouts = panels.length ? panels : [preset?.panel?.layout || preset?.layout].filter(Boolean);
    for (const raw of layouts) {
      const layout = { left: raw.left || [], center: raw.center || [], right: raw.right || [] };
      const result = withSystemApplets(layout);
      const status = ids(layout).some(id => ["tray", "quicksettings", "clock"].includes(id));
      assert.equal(ids(result).includes("recordingindicator"), status, `${style}: indicator only on the status panel`);
      if (!status) continue;
      checked++;
      for (const section of ["left", "center", "right"]) {
        const at = result[section].indexOf("recordingindicator");
        if (at >= 0) assert.ok(["keyboardindicator", "tray", "quicksettings", "clock"].includes(result[section][at + 1]), `${style}: placed before the status area`);
      }
    }
  }
  assert.ok(checked >= 3, `checked ${checked} status panels`);
});

test("a layout that already has it is unchanged, and a dock-only panel gets none", () => {
  const placed = { left: [], center: [], right: ["clock", "recordingindicator", "callindicator", "leaseindicator", "remotesession", "presentation", "keyboardindicator"] };
  assert.deepEqual(withSystemApplets(placed), placed);
  assert.deepEqual(withSystemApplets({ left: [], center: ["dock"], right: [] }), { left: [], center: ["dock"], right: [] });
});

test("every status panel also gets the call indicator before the status area (an active call shows in the panel)", () => {
  for (const [style, preset] of Object.entries(OS_PRESETS)) {
    const panels = Object.values(preset?.panels || preset?.panel?.panels || {}).map(p => p.layout).filter(Boolean);
    const layouts = panels.length ? panels : [preset?.panel?.layout || preset?.layout].filter(Boolean);
    for (const raw of layouts) {
      const layout = { left: raw.left || [], center: raw.center || [], right: raw.right || [] };
      const status = ids(layout).some(id => ["tray", "quicksettings", "clock"].includes(id));
      const result = withSystemApplets(layout);
      assert.equal(ids(result).includes("callindicator"), status, `${style}: call indicator only on the status panel`);
      assert.equal(ids(result).filter(id => id === "remotesession").length, status ? 1 : 0, `${style}: the sign of an open remote session, once`);
      assert.equal(ids(result).filter(id => id === "callindicator").length, status ? 1 : 0, `${style}: once`);
    }
  }
  const once = withSystemApplets({ left: [], center: [], right: ["tray", "clock"] });
  assert.deepEqual(once.right, ["leaseindicator", "remotesession", "presentation", "callindicator", "recordingindicator", "keyboardindicator", "tray", "clock"]);
  assert.deepEqual(withSystemApplets(once), once);
});
