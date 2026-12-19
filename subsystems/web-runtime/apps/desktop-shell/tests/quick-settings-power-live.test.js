// Reported 2026-12-16: Settings > Power > Allow suspend turned off, and Quick Settings'
// power page still offered Suspend: it drew from the controls read when Quick Settings was drawn.
// The page now follows every system-controls refresh and redraws itself when it is open.
import test from "node:test";
import assert from "node:assert/strict";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";

function quick({ open = true } = {}) {
  const qs = Object.create(OsQuickSettings.prototype);
  const detail = { dataset: { kind: open ? "power" : "main" }, classList: { contains: (c) => c === "hidden" && !open } };
  qs.container = { querySelector: (s) => (s === "#quick-detail" ? detail : null) };
  let redraws = 0;
  qs.showPowerView = () => { redraws += 1; };
  return { qs, redraws: () => redraws };
}

test("a controls refresh updates what the power page offers and redraws it while it is open", () => {
  const { qs, redraws } = quick();
  qs.quickControls = { canSuspend: true, volume: 40 };
  qs.applyPowerControls({ canSuspend: false });
  assert.equal(qs.quickControls.canSuspend, false);
  assert.equal(qs.quickControls.volume, 40);
  assert.equal(redraws(), 1, "the open power page is redrawn without Suspend");
  qs.applyPowerControls({ canSuspend: false });
  assert.equal(redraws(), 1, "nothing changed: no redraw");
});

test("closed power page: the next time it opens it uses the refreshed answer", () => {
  const { qs, redraws } = quick({ open: false });
  qs.quickControls = { canSuspend: true };
  qs.applyPowerControls({ canSuspend: false });
  assert.equal(redraws(), 0);
  assert.equal(qs.quickControls.canSuspend, false);
});

test("the power page reads the live controls, shows Suspend only on a definite yes, and every refresh feeds it", async () => {
  // The source file, not render.toString(): the runtime's transpiled text merges declarations and
  // rewrites `true` as `!0`, so matching it broke on an unrelated edit to render().
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/client/components/overlays/OsQuickSettings.js", import.meta.url), "utf8");
  assert.match(src, /const current = this\.quickControls \|\| controls;/u);
  assert.match(src, /const canSuspend = current\.canSuspend === true;/u);
  assert.match(OsQuickSettings.prototype.refreshLiveControls.toString(), /this\.applyPowerControls\(controls\)/u);
});

test("the login screen offers Suspend only when the session says it can be done", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/client/components/login/OsLoginShell.js", import.meta.url), "utf8");
  assert.match(src, /id="btn-suspend" data-i18n="Suspend" hidden>/u, "hidden until known");
  assert.match(src, /DesktopSessionRpc\.getSessionState[\s\S]{0,200}suspend\.hidden = state\?\.canSuspend !== true/u);
});
