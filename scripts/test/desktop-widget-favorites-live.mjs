import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile), uid = process.argv[2]; assert.match(uid || "", /^\d+$/u);
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (cause) {
    let result; try { result = JSON.parse(cause.stdout); } catch {}
    const step = result?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(step?.error || result?.error || (cause.stderr || cause.message).slice(0,400)), { code: step?.code || result?.code || "CLI_FAILED" });
  }
}
const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const target = await cli(["ui", "resolve", "--surface", "desktop"]), overlay = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const command = async (live, id, value = {}) => semanticResult(await cli(["ui", "semantic", JSON.stringify(live), "command", id, "--value", JSON.stringify(value)]), live, id).data;
const state = async () => (await command(target, "app.state.read", { id: "desktop.widgets.state" })).value;
const popup = async () => (await command(overlay, "app.state.read", { id: "desktop.overlay.state" })).value;
const initial = await state(), saved = await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" });
assert.ok(Array.isArray(saved.widgetFavorites)); assert.equal((await popup()).activeComponent, null);
const type = initial.catalog.find(item => item.installed && !item.favorite)?.type;
assert.ok(type, "Require an installed unshortlisted fixture to preserve existing favorite order");
const original = saved.widgetFavorites.includes(type), workspace = initial.workspace;
const directory = await mkdtemp("/tmp/appmage-widget-favorites-");
const marker = `owned-favorites-${crypto.randomUUID()}`;
let ownsGallery = false, menu = null;
const ownerCode = `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopCanvas');
  if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const owner = owners[0];`;
async function evaluate(code, live = target) { const file = `${directory}/step.js`; await writeFile(file, code); return cli(["ui", "eval", file, "--surface", live.controllerInstanceId]); }
const checks = [];
try {
  assert.deepEqual(await evaluate(`${ownerCode} return { composer: Boolean(owner.element.querySelector('.desktop-composer')) };`), { composer: false });
  await command(target, "desktop.widget.favorite.set", { type, workspace, value: !original });
  assert.equal((await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgetFavorites.includes(type), !original);
  await command(target, "desktop.widget.favorite.set", { type, workspace, value: original });
  await assert.rejects(command(target, "desktop.widget.favorite.set", { type, workspace: "stale", value: !original }), { code: "STALE_TARGET" });
  checks.push("semantic-saved-membership-and-stale-refusal");
  // Existing root menu entry opens the local widget gallery; no new product entry point.
  const requestId = `favorites-menu-${crypto.randomUUID()}`;
  await evaluate(`const roots = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopRoot');
    if (roots.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const root = roots[0], original = root.rpc;
    root.rpc = function(method, params) { return original.call(this, method, method === 'DesktopWindowRpc.openTransientSurface' ? { ...params, requestId: ${JSON.stringify(requestId)}, requireIdle: true, expectedController: ${JSON.stringify(overlay)}, notAfter: Date.now()+5000, deadlineMs: 10000 } : params); };
    try { root.showDesktopContextMenu(30,50); } finally { root.rpc = original; } return { opened: true };`);
  for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
    const current = await popup(); if (current.target?.requestId === requestId && current.activeComponent === "context_menu" && current.menu?.type === "desktop") { menu = current.target; break; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(menu, "Owned desktop menu must mount");
  await evaluate(`const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1 || owners[0].activeTransient?.requestId !== ${JSON.stringify(menu.requestId)} || owners[0].activeTransient?.generation !== ${JSON.stringify(menu.generation)}) throw new Error('STALE_TARGET');
    const buttons = [...document.querySelectorAll('[data-command-id]')].filter(item => item.dataset.commandId === 'desktop_manage_widgets');
    if (buttons.length !== 1) throw new Error('AMBIGUOUS_TARGET'); buttons[0].click(); return { clicked: true };`, overlay);
  await evaluate(`${ownerCode} const gallery = owner.element.querySelector('.desktop-composer .widget-gallery');
    if (!gallery) throw new Error('TARGET_NOT_READY'); gallery.parentElement.dataset.ownedFavorites = ${JSON.stringify(marker)}; return { marked: true };`);
  ownsGallery = true;
  await evaluate(`${ownerCode} const dialog = owner.element.querySelector('.desktop-composer');
    if (dialog?.dataset.ownedFavorites !== ${JSON.stringify(marker)}) throw new Error('STALE_TARGET');
    const buttons = [...dialog.querySelectorAll('[data-favorite-widget]')].filter(item => item.dataset.favoriteWidget === ${JSON.stringify(type)});
    if (buttons.length !== 1 || buttons[0].dataset.command !== 'desktop.widget.favorite.set') throw new Error('AMBIGUOUS_TARGET');
    buttons[0].click(); return { clicked: true };`);
  for (const deadline = Date.now() + 5000; Date.now() < deadline && (await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgetFavorites.includes(type) === original;) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })).widgetFavorites.includes(type), !original);
  const active = await evaluate(`${ownerCode} const dialog = owner.element.querySelector('.desktop-composer');
    if (!dialog?.querySelector('.widget-gallery')) throw new Error('TARGET_NOT_READY'); dialog.dataset.ownedFavorites = ${JSON.stringify(marker)};
    const star = [...dialog.querySelectorAll('[data-favorite-widget]')].find(item => item.dataset.favoriteWidget === ${JSON.stringify(type)});
    return { active: star?.classList.contains('active') };`);
  assert.equal(active.active, !original);
  checks.push("existing-Manage-Widgets-menu-and-mounted-favorite-star");
} finally {
  try {
    const current = await popup(); if (menu && current.target?.requestId === menu.requestId && current.target?.generation === menu.generation) await rpc("DesktopWindowRpc.closeTransientSurface", { ...menu, reason: "owned-favorites-cleanup" });
    if (ownsGallery) await evaluate(`${ownerCode} const dialog = owner.element.querySelector('.desktop-composer');
      if (dialog?.dataset.ownedFavorites !== ${JSON.stringify(marker)}) { if (dialog?.querySelector('.widget-gallery')) throw new Error('Unmarked newer gallery'); return { absent: true }; }
      owner.releaseCommandBindings(dialog); dialog.remove(); return { cleaned: true };`);
    await command(target, "desktop.widget.favorite.set", { type, workspace, value: original });
    assert.equal(fixtureFingerprint(await rpc("OSConfigurationRpc.getSettings", { name: "desktop-canvas" })), fixtureFingerprint(saved), "Original layout/favorites order changed");
    assert.equal((await popup()).activeComponent, null);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
process.stdout.write(`${JSON.stringify({ ok: true, checks, target: { controllerInstanceId: target.controllerInstanceId, generation: target.generation }, cleanup: true },null,2)}\n`);
