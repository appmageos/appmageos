// Files' three columns never need a horizontal scrollbar (2026-12-06: at a ~1350px window the
// places sidebar showed one, with "AppMageOS_0.2…" and the eject button running past its edge).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fitColumns, dragLimit, COLUMN_LIMITS, defaultColumnWidth } from "../src/client/filesColumns.js";
import { readFilesConfig } from "../src/client/filesConfig.js";

const WIDTHS = [480, 640, 800, 1000, 1350, 1600, 1920, 2560, 3840];
const { divider, browserMin } = COLUMN_LIMITS;
const used = (f) => (f.sidebar ? f.sidebar + divider : 0) + (f.previewShown ? f.preview + divider : 0);

function assertFits(width, fit, label) {
  assert.ok(used(fit) <= width, `${label} @${width}: side columns (${used(fit)}px) fit the window`);
  assert.equal(fit.browser, width - used(fit), `${label} @${width}: the file view takes the rest`);
  if (width >= COLUMN_LIMITS.sidebar.min + divider + browserMin) assert.ok(fit.browser >= browserMin, `${label} @${width}: file view keeps ${browserMin}px (got ${fit.browser})`);
}

test("defaults: proportional, inside their limits, and they fit at every window width", () => {
  for (const width of WIDTHS) {
    const fit = fitColumns({ width });
    assertFits(width, fit, "defaults");
    if (fit.previewShown) assert.ok(fit.preview >= COLUMN_LIMITS.preview.min && fit.preview <= COLUMN_LIMITS.preview.max);
  }
  // The window in the report: all three columns shown, and the file view is the widest.
  const report = fitColumns({ width: 1350 });
  assert.equal(report.previewShown, true);
  assert.ok(report.browser > report.preview && report.browser > report.sidebar);
  assert.equal(defaultColumnWidth("sidebar", 3840), COLUMN_LIMITS.sidebar.max, "a huge window does not get a huge sidebar");
});

test("narrow windows: the preview pane shrinks, then hides, before the sidebar gives way", () => {
  const small = fitColumns({ width: 640 });
  assert.equal(small.previewShown, false, "no room for three columns: the preview hides");
  assert.equal(small.sidebar, defaultColumnWidth("sidebar", 640), "the sidebar is untouched while the preview can give way");
  const tight = fitColumns({ width: 480 });
  assert.ok(tight.sidebar < defaultColumnWidth("sidebar", 480) || tight.browser >= browserMin);
  assertFits(480, tight, "tight");
  // The old fixed default (preview at least 450px beside a 160px sidebar) left a 640px window 18px of file view.
  assert.ok(640 - 160 - 450 - 2 * divider < browserMin, "the regression this replaces");
});

test("the user's dragged widths win, clamped to the window they are shown in", () => {
  const wide = fitColumns({ width: 1920, sidebar: 300, preview: 700 });
  assert.deepEqual([wide.sidebar, wide.preview], [300, 700], "kept exactly when they fit");
  for (const width of WIDTHS) assertFits(width, fitColumns({ width, sidebar: 400, preview: 900 }), "dragged");
  const smaller = fitColumns({ width: 1000, sidebar: 300, preview: 700 });
  assert.equal(smaller.sidebar, 300, "the preview gives way first");
  assert.ok(smaller.previewShown === false || smaller.preview < 700);
  assert.deepEqual(fitColumns({ width: 1920, sidebar: 9999, preview: 1 }).sidebar, COLUMN_LIMITS.sidebar.dragMax);
  const limit = dragLimit("sidebar", { width: 1000, preview: 300 });
  assert.equal(limit.max, 1000 - browserMin - 300 - 2 * divider, "a drag never squeezes the file view below its minimum");
});

test("hidden columns take no room; wide preview is a request, still clamped", () => {
  assert.deepEqual(fitColumns({ width: 1000, sidebarOpen: false, previewOpen: false }), { sidebar: 0, preview: 0, previewShown: false, browser: 1000 });
  for (const width of WIDTHS) assertFits(width, fitColumns({ width, previewWide: true }), "wide preview");
});

test("saved widths count only when the user dragged them (older configs saved the shown width)", () => {
  const store = (value) => ({ getItem: () => JSON.stringify(value) });
  assert.deepEqual([readFilesConfig(store({ sidebarWidth: 160, previewWidth: 600 })).sidebarWidth, readFilesConfig(store({ sidebarWidth: 160, previewWidth: 600 })).previewWidth], [null, null]);
  const dragged = readFilesConfig(store({ columnsSetByUser: true, sidebarWidth: 220, previewWidth: 400 }));
  assert.deepEqual([dragged.columnsSetByUser, dragged.sidebarWidth, dragged.previewWidth], [true, 220, 400]);
});

test("the places sidebar never scrolls sideways; long names ellipsize with the full name as a tooltip", async () => {
  const source = await readFile(new URL("../src/client/components/FileSidebar.js", import.meta.url), "utf8");
  const kit = await readFile(new URL("../../system-ui-server/src/client/assets/framework-base.css", import.meta.url), "utf8");
  const rule = (text, selector) => text.match(new RegExp(`\\n\\s*${selector.replace(/[.*>()]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] || "";
  // The sidebar is the shared kit; the kit is what keeps it from scrolling sideways.
  assert.match(source, /this\.el\("aside", "os-sidebar /);
  assert.match(source, /this\.button\("os-sidebar-item /);
  assert.match(rule(kit, ".os-sidebar"), /overflow-x:\s*hidden/);
  assert.match(rule(kit, ".os-sidebar-item"), /min-inline-size:\s*0/, "a button's min-content width would push the row past the edge");
  assert.match(rule(kit, ".os-sidebar-item > span:not(.os-sidebar-badge), .os-sidebar-label"), /text-overflow:\s*ellipsis/);
  assert.match(rule(source, ".ofm-sidebar-item-wrapper"), /min-inline-size:\s*0/, "removable media rows with an eject button");
  assert.equal((source.match(/itemBtn\.title = label\.textContent/g) || []).length, (source.match(/itemBtn\.dataset\.path = /g) || []).length, "every item carries its full name");
});
