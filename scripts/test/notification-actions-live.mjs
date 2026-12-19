// Local owned details fixtures only. No actual chat/phone/update mutations.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { fixtureFingerprint } from "./fixture-fingerprint.mjs";
const exec = promisify(execFile), uid = process.argv[2];
assert.match(uid || "", /^\d+$/);
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 20000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) { throw Object.assign(new Error("Notification CLI operation failed"), { code: "CLI_FAILED", cause: error }); }
}
const rpc = (method, value = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(value)).toString("base64url")]);
const exact = value => Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, value[key]]));
const host = exact(await cli(["ui", "resolve", "--surface", "shell:system_overlay"]));
const state = async id => semanticResult(await cli(["ui", "semantic", JSON.stringify(host), "command", "app.state.read", "--value", JSON.stringify({ id })]), host, "app.state.read").data.value;
assert.equal((await state("desktop.overlay.state")).activeComponent, null, "Refuse unrelated popup");
const original = await rpc("NotificationRpc.list"), windows = await rpc("DesktopWindowRpc.listWindows");
assert.ok(original.length < 45, "Refuse evicting existing notifications");
assert.equal(windows.some(win => win.appId === "org.appmage.Settings"), false, "Refuse changing an existing Settings view");
const identities = list => list.map(win => `${win.id}:${win.nativeIncarnation}`).sort();
const previousActive = windows.find(win => win.active), ownedNotifications = new Set(), ownedWindows = new Map(), checks = [];
const directory = await mkdtemp("/tmp/appmage-notification-actions-");
let popup;
async function wait(probe, message) {
  const deadline = Date.now() + 20000;
  do { const value = await probe(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 60)); } while (Date.now() < deadline);
  throw new Error(message);
}
async function evaluate(code) {
  const file = `${directory}/step.js`;
  await writeFile(file, `const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsSystemOverlay');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const owner = owners[0];
    if (owner.activeTransient?.requestId !== ${JSON.stringify(popup.requestId)} || owner.activeTransient?.generation !== ${JSON.stringify(popup.generation)}) throw new Error('STALE_TARGET');
    const center = owner.instances.calendar;
    if (!center?.root?.isConnected) throw new Error('TARGET_NOT_READY');
    ${code}`);
  return cli(["ui", "eval", file, "--surface", host.controllerInstanceId]);
}
async function add(extra) {
  const id = `notification-action-${crypto.randomUUID()}`;
  assert.ok((await rpc("NotificationRpc.list")).length < 49, "Refuse fixture eviction");
  ownedNotifications.add(id);
  await rpc("NotificationRpc.receiveNotification", { notif: { id, title: "Owned details fixture", text: "Synthetic local test", urgency: "low", ...extra } });
  await wait(async () => (await state("desktop.notifications.state")).notifications.some(item => item.notificationId === id), "Owned notification not visible");
  return id;
}
const cardCode = id => `const cards = [...center.root.querySelectorAll('.notif-card')].filter(node => node.dataset.id === ${JSON.stringify(id)});
  if (cards.length !== 1) throw new Error('AMBIGUOUS_TARGET'); const card = cards[0];`;
async function settingsReady(receipt) {
  const win = await wait(async () => {
    const found = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Settings" && (!receipt || item.windowInstanceId === receipt.windowInstanceId));
    assert.ok(found.length <= 1, "AMBIGUOUS_TARGET"); return found[0]?.nativeIncarnation ? found[0] : null;
  }, "Owned Settings window not tracked");
  ownedWindows.set(win.windowInstanceId, win);
  const target = await wait(async () => {
    const found = (await cli(["ui", "surfaces", "--compact"])).filter(item => item.appId === "org.appmage.Settings" && item.windowInstanceId === win.windowInstanceId);
    assert.ok(found.length <= 1, "AMBIGUOUS_TARGET");
    return found[0]?.readinessPhase === "ready" && found[0].currentView === "updates" ? exact(found[0]) : null;
  }, "Owned Settings Updates view not ready");
  assert.equal((await cli(["ui", "resolve", "--window", win.windowInstanceId])).generation, target.generation);
  return win;
}
async function closeSettings(win) {
  const current = (await rpc("DesktopWindowRpc.listWindows")).find(item => item.windowInstanceId === win.windowInstanceId);
  if (current) {
    assert.deepEqual([current.id, current.nativeIncarnation], [win.id, win.nativeIncarnation], "STALE_TARGET");
    await rpc("DesktopWindowRpc.performAction", { id: win.id, expectedIncarnation: win.nativeIncarnation, action: "close" });
    await wait(async () => !(await rpc("DesktopWindowRpc.listWindows")).some(item => item.windowInstanceId === win.windowInstanceId), "Owned Settings cleanup failed");
  }
}
try {
  const direct = await rpc("UpdateRpc.openSettings");
  assert.equal(direct.phase, "launch-requested");
  await closeSettings(await settingsReady(direct)); checks.push("structured-update-owner-ready-view");
  const requestId = `notification-actions-${crypto.randomUUID()}`;
  const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component: "calendar", requireIdle: true, expectedController: host,
    behavior: { dismissOnFocusLoss: false }, deadlineMs: 180000 });
  assert.equal(opened.success, true); popup = { requestId, generation: opened.generation };
  await wait(async () => { const current = await state("desktop.notifications.state"); return current.active && current.target?.requestId === requestId; }, "Notification popup not ready");
  for (const human of [false, true]) {
    const id = await add({ persistent: human, actions: [{ id: "details", label: "Owned Details", rpc: "UpdateRpc.openSettings" }] });
    const available = (await state("desktop.notifications.state")).notifications.find(item => item.notificationId === id);
    assert.deepEqual(available.actionIds, ["details"]); assert.equal(available.replySupported, false);
    let receipt;
    if (human) await evaluate(`${cardCode(id)} const button = card.querySelector('[data-notification-action="details"]');
      if (!button || button.disabled) throw new Error('CONTROL_NOT_ACTIONABLE'); button.click(); return { dispatched: true };`);
    else receipt = await rpc("NotificationRpc.invokeAction", { id, actionId: "details" });
    await closeSettings(await settingsReady(receipt));
    await wait(async () => { const list = await rpc("NotificationRpc.list"); return human ? list.some(item => item.id === id) : !list.some(item => item.id === id); }, "Unexpected notification lifecycle");
    if (human) assert.equal((await evaluate(`${cardCode(id)} return { exists: true };`)).exists, true);
    checks.push(human ? "human-details-persistent-card-ready-view" : "structured-details-ready-view");
  }
  const failed = await add({ actions: [{ id: "refused", label: "Owned forbidden action", rpc: "UpdateRpc.notAllowed" }], replyTarget: { rpc: "UpdateRpc.notAllowed" } });
  await evaluate(`${cardCode(failed)} card.querySelector('[data-notification-action]').click(); return { dispatched: true };`);
  await wait(async () => (await evaluate(`${cardCode(failed)} return { retained: !card.querySelector('[data-notification-action]').disabled && !center.root.querySelector('.notif-operation-error').hidden };`)).retained, "Failed action did not retain card/error");
  assert.ok((await rpc("NotificationRpc.list")).some(item => item.id === failed)); checks.push("human-forbidden-action-retained");
  await evaluate(`${cardCode(failed)} const form = card.querySelector('.notif-reply'); const input = form.querySelector('input');
    input.value = 'Owned unsent draft'; form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); return { dispatched: true };`);
  await wait(async () => (await evaluate(`${cardCode(failed)} const input = card.querySelector('.notif-reply-input'); return { retained: !input.disabled && input.value === 'Owned unsent draft' };`)).retained, "Failed reply lost draft or stayed disabled");
  assert.ok((await rpc("NotificationRpc.list")).some(item => item.id === failed)); checks.push("human-forbidden-reply-draft-retained-no-send");
} finally {
  try {
    for (const win of ownedWindows.values()) await closeSettings(win);
    for (const id of ownedNotifications) if ((await rpc("NotificationRpc.list")).some(item => item.id === id)) await rpc("NotificationRpc.dismiss", { id });
    if (popup && (await state("desktop.overlay.state")).target?.requestId === popup.requestId) await rpc("DesktopWindowRpc.closeTransientSurface", { ...popup, reason: "owned-notification-actions-cleanup" });
    if (previousActive && (await rpc("DesktopWindowRpc.listWindows")).some(item => item.id === previousActive.id && item.nativeIncarnation === previousActive.nativeIncarnation)) await rpc("DesktopWindowRpc.performAction", { id: previousActive.id, expectedIncarnation: previousActive.nativeIncarnation, action: "activate" });
    assert.deepEqual(identities(await rpc("DesktopWindowRpc.listWindows")), identities(windows));
    assert.equal(fixtureFingerprint(await rpc("NotificationRpc.list")), fixtureFingerprint(original));
  } finally { await rm(directory, { recursive: true, force: true }); }
}
process.stdout.write(JSON.stringify({ ok: true, scope: "Owned update details, failed action/reply preservation; no external send, phone or update effects", exactTarget: host, checks, cleanup: true }) + "\n");
