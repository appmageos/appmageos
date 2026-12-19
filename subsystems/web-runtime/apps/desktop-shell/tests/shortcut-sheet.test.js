// The Super+/ shortcut sheet: search and arrow keys, and its place in the system overlay.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { rowMatches, nextIndex, mergeRows } from "../src/client/components/overlays/shortcutSheetKeys.js";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

test("search keeps the rows that hold every word typed, in any order and case", () => {
  const row = "open files open files (the file manager) super + e";
  assert.equal(rowMatches(row, ""), true);
  assert.equal(rowMatches(row, "FILES"), true);
  assert.equal(rowMatches(row, "super files"), true);
  assert.equal(rowMatches(row, "files lock"), false);
  assert.equal(rowMatches(row, "super + e"), true, "search by keys");
});

test("arrow keys move from the search into the list and back", () => {
  assert.equal(nextIndex("ArrowDown", -1, 5), 0, "down from the search: first row");
  assert.equal(nextIndex("ArrowDown", 4, 5), 4, "stays on the last row");
  assert.equal(nextIndex("ArrowUp", 0, 5), -1, "up from the first row: back to the search");
  assert.equal(nextIndex("End", 1, 5), 4);
  assert.equal(nextIndex("Home", 3, 5), 0);
  assert.equal(nextIndex("PageDown", 0, 20), 8);
  assert.equal(nextIndex("Home", -1, 5), null, "Home/End in the search move the text cursor");
  assert.equal(nextIndex("a", 2, 5), null);
  assert.equal(nextIndex("ArrowDown", -1, 0), null, "nothing to move to");
});

test("two bindings that do the same show as one row with both keys", () => {
  const rows = mergeRows([
    { id: "command:agent", does: "open the Assistant", keys: "Super + A" },
    { id: "command:files", does: "open Files", keys: "Super + E" },
    { id: "command:agent", does: "open the Assistant", keys: "Super + C" },
  ], (item) => item.does);
  assert.deepEqual(rows.map((r) => [r.title, r.keys]), [["open the Assistant", ["Super + A", "Super + C"]], ["open Files", ["Super + E"]]]);
});

test("the card never grows past the screen (its list scrolls instead)", async () => {
  const sheet = await read("../src/client/components/overlays/OsShortcutSheet.js");
  assert.match(sheet, /max-block-size:min\(820px,calc\(100dvh - 2 \* var\(--oss-pad\)\)\)/u);
  assert.match(sheet, /\.oss-body\{min-block-size:0;flex:1 1 auto;overflow:auto/u);
});

test("the sheet is a registered system-overlay surface that a click outside its card closes", async () => {
  const overlay = await read("../src/client/components/overlays/OsSystemOverlay.js");
  assert.match(overlay, /shortcuts: this\.el\("div", "overlay-container container-shortcuts"\)/u);
  assert.match(overlay, /shortcuts: \{ type: "OsShortcutSheet"/u);
  assert.match(overlay, /\.os-workspace-overview, \.oss-card,/u, "inside the card is not 'outside'");
  const manifest = JSON.parse(await read("../app.json"));
  const entry = manifest.contributions?.find?.((c) => c.id === "os-shortcut-sheet")
    || JSON.stringify(manifest).includes("\"os-shortcut-sheet\"");
  assert.ok(entry, "app.json declares the component");
  const sheet = await read("../src/client/components/overlays/OsShortcutSheet.js");
  assert.match(sheet, /OSConfigurationRpc\.listShortcuts", \{ grouped: true \}/u, "built from the live bindings");
  assert.match(sheet, /event\.key === "Escape" && search\?\.value[\s\S]*stopPropagation/u, "first Escape clears the search");
});

test("The list is two balanced flex columns, not CSS multi-column (slow first frame)", async () => {
  const { OsShortcutSheet } = await import("../src/client/components/overlays/OsShortcutSheet.js");
  const source = await read("../src/client/components/overlays/OsShortcutSheet.js");
  assert.doesNotMatch(source, /[{;]columns:/u, "no multi-column layout on the list");
  const sheet = Object.create(OsShortcutSheet.prototype);
  sheet.t = (s) => s; sheet.escape = (s) => String(s);
  const area = (name, n) => ({ area: name, shortcuts: Array.from({ length: n }, (_, i) => ({ id: `command:${name}${i}`, does: `${name} ${i}`, keys: "Super + X" })) });
  sheet.areas = [area("apps", 10), area("windows", 6), area("workspaces", 4), area("media", 3), area("system", 5)];
  sheet.element = { innerHTML: "", querySelector: () => null };
  sheet.renderSheet();
  const cols = sheet.element.innerHTML.split('<div class="oss-col">').slice(1);
  assert.equal(cols.length, 2);
  const areasIn = (html) => [...html.matchAll(/data-area="(\w+)"/gu)].map((m) => m[1]);
  assert.deepEqual([...areasIn(cols[0]), ...areasIn(cols[1])], ["apps", "windows", "workspaces", "media", "system"], "reading order kept");
  assert.deepEqual(areasIn(cols[0]), ["apps", "windows"], "first column holds about half the rows");
});
