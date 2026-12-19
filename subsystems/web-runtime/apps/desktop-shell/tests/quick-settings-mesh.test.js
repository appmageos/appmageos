// P1-AC14: the Quick Settings mesh tile reads the §7.6 status object and opens Settings ›
// Mesh; a computer whose meshd isn't running shows no tile.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { applyMeshTile, meshTileHtml, meshTileState, sameMeshTile } from "../src/client/components/overlays/QuickMeshTile.js";

const t = (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? "");
const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

test("the tile's words and tone follow the mesh state", () => {
  assert.equal(meshTileState({ ok: false, code: "MESH_OFF" }, t), null);
  assert.equal(meshTileState(null, t), null);
  assert.deepEqual(meshTileState({ ok: true, state: "connected", peersOnline: 3 }, t), { active: true, warning: false, text: "3 online" });
  assert.deepEqual(meshTileState({ ok: true, state: "disabled" }, t), { active: false, warning: false, text: "Off" });
  assert.deepEqual(meshTileState({ ok: true, state: "enrolling" }, t), { active: true, warning: true, text: "Connecting" });
  assert.deepEqual(meshTileState({ ok: true, state: "degraded" }, t), { active: true, warning: true, text: "Degraded" });
  assert.deepEqual(meshTileState({ ok: true, state: "revoked" }, t), { active: false, warning: true, text: "Removed from the mesh" });
  assert.deepEqual(meshTileState({ ok: false, code: "MESH_UNAVAILABLE" }, t), { active: false, warning: true, text: "Unavailable" });
  assert.equal(meshTileState({ ok: true, state: "bogus" }, t).text, "Error");
});

test("the tile is a pressable grid button, escaped, and nothing when hidden", () => {
  assert.equal(meshTileHtml(null, t, esc), "");
  const html = meshTileHtml({ active: true, warning: false, text: "<b>" }, t, esc);
  assert.match(html, /<button class="grid-toggle-btn active " id="quick-mesh" type="button"/);
  assert.match(html, /Mesh<br><small>&lt;b&gt;<\/small>/);
});

test("Quick Settings asks MeshRpc.status alongside the rest and the tile opens Settings › Mesh", async () => {
  const src = await readFile(new URL("../src/client/components/overlays/OsQuickSettings.js", import.meta.url), "utf8");
  assert.match(src, /const meshPromise = this\.rpc\("MeshRpc\.status"\)\.catch\(\(\) => null\);/);
  assert.match(src, /this\.meshTile = meshTileState\(await meshPromise/);
  assert.match(src, /\$\{meshTileHtml\(this\.meshTile/);
  assert.match(src, /querySelector\("#quick-mesh"\)\?\.addEventListener\("click", \(\) => this\.openSettingsPanel\("mesh", closeOverlay\)\)/);
});

// Run 6: the tile was worked out only when the overlay page first rendered, so after the mesh was
// turned off (or connected) it kept showing the old state until the page reloaded. Each opening
// asks again: a changed tile is updated in place, and one that appears or goes re-renders.
test("each opening of Quick Settings asks MeshRpc.status again and updates the tile", async () => {
  const src = await readFile(new URL("../src/client/components/overlays/OsQuickSettings.js", import.meta.url), "utf8");
  const activate = src.slice(src.indexOf("  activate() {"), src.indexOf("  batteryPillHtml("));
  assert.match(activate, /this\.refreshMeshTile\(\)/);
  assert.match(src, /async refreshMeshTile\(\) \{[\s\S]*?this\.rpc\("MeshRpc\.status"\)[\s\S]*?sameMeshTile\([\s\S]*?applyMeshTile\([\s\S]*?this\.render\(\)/);
});

test("a changed tile is updated in place: classes and words", () => {
  const cls = new Set(["grid-toggle-btn", "active", "warning"]);
  const small = { textContent: "Connecting" };
  const button = { classList: { toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) }, querySelector: (q) => (q === "small" ? small : null) };
  applyMeshTile(button, meshTileState({ ok: true, state: "disabled" }, t));
  assert.equal(small.textContent, "Off");
  assert.deepEqual([...cls].sort(), ["grid-toggle-btn"]);
  applyMeshTile(button, meshTileState({ ok: true, state: "connected", peersOnline: 2 }, t));
  assert.equal(small.textContent, "2 online");
  assert.ok(cls.has("active") && !cls.has("warning"));
  assert.equal(sameMeshTile(null, null), true);
  assert.equal(sameMeshTile(null, { active: false, warning: false, text: "Off" }), false);
  assert.equal(sameMeshTile({ active: true, warning: true, text: "Connecting" }, { active: true, warning: true, text: "Connecting" }), true);
  assert.equal(sameMeshTile({ active: true, warning: true, text: "Connecting" }, { active: false, warning: false, text: "Off" }), false);
});
