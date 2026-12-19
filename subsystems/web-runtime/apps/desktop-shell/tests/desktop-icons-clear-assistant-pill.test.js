// The desktop's default icon grid starts below where the Assistant's pill opens: under a top
// panel whose pill column crosses the icon column, the grid's top inset is gap + the pill's default height + gap;
// elsewhere (the orb far from the icons, a bottom panel) it stays 24. Defaults only: saved positions never move.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ISLAND_ANCHOR_KEY, ISLAND_DEFAULT_HEIGHT, ISLAND_GAP, islandIconTopInset, islandGeometry } from "@appmage/app-sdk/voice";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";

const looks = {
  orion: { x: 175.265625, width: 40, edge: "top", thickness: 48 },        // left, after the workspaces
  ubuntu: { x: 170, width: 24, edge: "top", thickness: 32 },
  mac: { x: 1229.0625, width: 24, edge: "top", thickness: 32 },           // right side of the top bar
  windows: { x: 8, width: 40, edge: "bottom", thickness: 48 },            // the pill rises from the bottom
};

test("the default grid clears the pill only where its column crosses the icons", () => {
  const lowered = ISLAND_GAP + ISLAND_DEFAULT_HEIGHT + ISLAND_GAP;
  const inset = (anchor) => islandIconTopInset({ anchor, viewportWidth: 1536, columnLeft: 24, columnWidth: 92 });
  assert.equal(inset(looks.orion), lowered);
  assert.equal(inset(looks.ubuntu), lowered);
  assert.equal(inset(looks.mac), 24, "the Mac look's orb is far right: icons stay");
  assert.equal(inset(looks.windows), 24, "a bottom panel: the pill never reaches the top-left icons");
  assert.equal(inset(null), 24, "no orb: the usual grid");
  // Derived, not hard-coded: a theme with another gap moves it.
  assert.equal(islandIconTopInset({ anchor: looks.orion, viewportWidth: 1536, columnLeft: 24, columnWidth: 92, gap: 12 }), 12 + ISLAND_DEFAULT_HEIGHT + 12);
  // The first icon's top is below the bottom of the default pill, by a gap.
  const g = islandGeometry({ anchor: { ...looks.orion, visible: true }, size: { width: 360, height: ISLAND_DEFAULT_HEIGHT }, viewport: { width: 1536, height: 816 } });
  assert.equal(inset(looks.orion) - (g.y + g.height), ISLAND_GAP);
});

test("the canvas uses it for default positions and Align, never for saved ones", async () => {
  const store = new Map([[ISLAND_ANCHOR_KEY, JSON.stringify(looks.orion)]]);
  const prior = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null };
  try {
    const owner = { getDesktopWorkArea: () => ({ left: 0, top: 0, right: 1536, bottom: 816 }) };
    owner.iconTopInset = OsDesktopCanvas.prototype.iconTopInset.bind(owner);
    const first = OsDesktopCanvas.prototype.defaultIconPoint.call(owner, 0);
    assert.deepEqual(first, { x: 24, y: ISLAND_GAP + ISLAND_DEFAULT_HEIGHT + ISLAND_GAP });
    store.set(ISLAND_ANCHOR_KEY, JSON.stringify(looks.mac));
    assert.deepEqual(OsDesktopCanvas.prototype.defaultIconPoint.call(owner, 0), { x: 24, y: 24 });
  } finally { globalThis.localStorage = prior; }
  const src = await readFile(new URL("../src/client/components/desktop/OsDesktopCanvas.js", import.meta.url), "utf8");
  for (const saved of ["this.layout.positions[key] || this.defaultIconPoint(index)", "this.layout.positions[file.path] || this.defaultIconPoint(index)"]) assert.ok(src.includes(saved), saved);
  assert.match(src, /y = topFor\(x\) \+ row \* cellH;/, "Align starts each column where the default grid does");
});
