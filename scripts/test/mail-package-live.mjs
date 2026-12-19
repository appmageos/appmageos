// TASK-518: empty-account package/lifecycle proof, never a real mailbox fixture.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Mail", uid = process.argv[2];
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile), scratch = await mkdtemp(path.join(os.tmpdir(), "mail-package-test-"));
const windowInstanceId = `mail-test-${crypto.randomUUID()}`, jobs = [], launchMs = [];
const rootCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsMailApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
let target, desktop, preferences, failure, failureContext, attempted = false, checkedEmpty = false, cleanup = false;
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data;
    for (const output of [error.stdout, error.stderr]) {
      try { data = JSON.parse(output); break; } catch {}
    }
    const step = data?.results?.find(row => row.ok === false);
    throw Object.assign(new Error(step?.error || data?.error || error.stderr || error.message), { code: step?.code || data?.code });
  }
}
const rpc = (id, params = {}) => cli(["rpc", "call", id, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
const surfaces = () => cli(["ui", "surfaces", "--compact"]);
const listWindows = () => rpc("DesktopWindowRpc.listWindows");
async function wait(check, label) {
  const deadline = Date.now() + 20000;
  for (;;) { const value = await check(); if (value) return value; assert.ok(Date.now() < deadline, label); await new Promise(resolve => setTimeout(resolve, 100)); }
}
async function evaluate(owner, code) {
  const file = path.join(scratch, `${crypto.randomUUID()}.json`);
  await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code }] }));
  const result = await cli(["ui", "batch", file, "--surface", owner.controllerInstanceId]);
  assert.equal(result.ok, true); assert.equal(result.generation, owner.generation, "STALE_TARGET");
  return result.results[0].value;
}
const semantic = (id, value) => cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
async function command(id, value = {}) {
  const result = semanticResult(await semantic(id, value), target, id);
  if (!id.startsWith("app.")) { assert.equal(result.verification.passed, true); jobs.push(id); }
  return result.data;
}
const state = async () => (await command("app.state.read", { id: "mail.state", input: {} })).value;
const saved = () => evaluate(desktop, `return Object.fromEntries(Object.keys(localStorage).filter(key=>key.startsWith('appmage.mail.')).sort().map(key=>[key,localStorage.getItem(key)]));`);
async function assertEmptyMailbox() {
  const inboxes = await rpc("MailRpc.getInboxes");
  assert.ok(Array.isArray(inboxes.accounts));
  assert.equal(inboxes.accounts.length, 0, "ACCOUNT_PRESENT: refuse real mailbox fixture");
  const messages = await rpc("MailRpc.getMessages", { limit: 1 });
  const drafts = await rpc("MailRpc.getMessages", { virtualFolder: "drafts", limit: 1 });
  const outbox = await rpc("MailRpc.getOutbox");
  for (const rows of [messages, drafts, outbox]) {
    assert.ok(Array.isArray(rows)); assert.equal(rows.length, 0, "MAIL_DATA_PRESENT: refuse real mailbox fixture");
  }
}
async function open() {
  attempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Mail must become operationally ready");
  launchMs.push(Date.now() - start);
  assert.equal((await state()).phase, "ready");
}
async function close() {
  await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc });
  attempted = false;
}
async function closeBlankComposer() {
  await evaluate(target, `${rootCode}const value=c.store.getState().composer;const draft=value.draft;if(!value.isOpen||value.isDirty||draft?.subject||draft?.bodyText||draft?.bodyHtml||draft?.to?.length||draft?.attachments?.length)throw new Error('NONEMPTY_COMPOSER');const close=c.composerModal.container.querySelector('#btn-close-composer');if(!close?.isConnected)throw new Error('CONTROL_NOT_FOUND');close.click();return true;`);
  assert.equal((await state()).composer.open, false);
}
async function menu(stableId) {
  const token = await evaluate(target, `${rootCode}const entries=c.agentMenuState().entries.filter(entry=>entry.stableId===${JSON.stringify(stableId)});if(entries.length!==1||!entries[0].enabled)throw new Error('MENU_NOT_ACTIONABLE');return entries[0].token;`);
  const response = await semantic("app.menu.invoke", token), step = response.results?.[0];
  assert.equal(response.ok, true); assert.equal(step?.ok, true);
  assert.equal(step.value.after.controllerInstanceId, target.controllerInstanceId);
  assert.equal(step.value.after.generation, target.generation);
  assert.equal(step.value.result.dispatched, true);
  // Menu dispatch has no generic verifier. Check the actual owning state below.
}
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "MAIL_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "MAIL_CONTROLLER_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
  await assertEmptyMailbox(); checkedEmpty = true; preferences = await saved();
  await open();
  const mounted = await evaluate(target, `${rootCode}return {route:location.pathname,mirror:Boolean(c.domain||c.commands),commands:c.applicationContract.describe().commands.length,states:c.applicationContract.describe().states.length,children:[c.sidebar,c.messageList,c.detailPane,c.composerModal].every(child=>child?.container?.isConnected),overlay:c.overlayEl?.style.display,menus:c.agentMenuState().entries.map(entry=>entry.stableId).filter(Boolean)};`);
  assert.equal(mounted.route, "/mail"); assert.equal(mounted.mirror, false);
  assert.equal(mounted.commands, 1); assert.equal(mounted.states, 1); assert.equal(mounted.children, true);
  assert.equal(mounted.overlay, "flex"); assert.equal(mounted.menus.length, 8); jobs.push("package-real-store-children-and-menus");
  const opened = await command("mail.compose.open"); assert.equal(opened.sent, false); assert.equal(opened.saved, false);
  assert.equal((await state()).composer.open, true);
  await assert.rejects(command("mail.compose.open"), { code: "CONTROL_NOT_ACTIONABLE" });
  await closeBlankComposer(); jobs.push("mounted-blank-composer-close");
  await menu("mail.compose.open"); assert.equal((await state()).composer.open, true);
  await closeBlankComposer(); jobs.push("menu-shared-new-message-binding");
  for (const filter of ["unread", "starred", "all"]) {
    await menu(`mail.filter.${filter}`); assert.equal((await state()).filter, filter);
    assert.equal((await state()).messageCount, 0);
  }
  jobs.push("menu-filter-independent-state");
  await assert.rejects(command("mail.compose.open", { extra: true }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "mail.compose.open", "--value", "{}"]), { code: "STALE_TARGET" });
  assert.equal((await state()).composer.open, false);
  assert.ok((await command("app.events.read")).events.some(row => row.stateId === "mail.state")); jobs.push("events-invalid-and-stale-refusal");
  const first = target; await close(); await open(); assert.notEqual(target.controllerInstanceId, first.controllerInstanceId);
  assert.equal((await state()).composer.open, false); jobs.push("fresh-remount");
} catch (error) {
  failure = error;
  const rows = (await surfaces().catch(() => [])).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
  if (rows.length === 1) failureContext = await evaluate(rows[0], `return {route:location.pathname,mount:Boolean(document.getElementById('mail-app-host')),components:Object.values(app.layoutEngine?.componentManager?.componentInstances||{}).map(c=>c.constructor.name)};`).catch(() => null);
} finally {
  try {
    if (attempted) await close();
    if (checkedEmpty) await assertEmptyMailbox();
    if (preferences) assert.deepEqual(await saved(), preferences, "Mail preferences changed; no stale blanket restoration allowed");
    await rm(scratch, { recursive: true, force: true }); cleanup = true;
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureContext, exactTarget: target, jobs, launchMs, cleanup,
  scope: "Empty-account Mail package/real-store/menu/composer binding and remount only. No message content, drafts, send, provider sync, credentials or account changes. Binding proof is not pointer hit-testing through the no-accounts overlay or exhaustive Mail qualification." })}\n`);
process.exitCode = failure ? 1 : 0;
