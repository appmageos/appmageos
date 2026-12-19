// TASK-518: empty-conversation package proof; no account/contact/message writes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Chat", uid = process.argv[2];
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile), scratch = await mkdtemp(path.join(os.tmpdir(), "chat-package-test-"));
const windowInstanceId = `chat-test-${crypto.randomUUID()}`, jobs = [], launchMs = [];
const rootCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsChatApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
let target, desktop, preferences, sourceIds, failure, failureContext, attempted = false, checkedEmpty = false, cleanup = false;
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data;
    for (const output of [error.stdout, error.stderr]) { try { data = JSON.parse(output); break; } catch {} }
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
  const response = await cli(["ui", "batch", file, "--surface", owner.controllerInstanceId]);
  assert.equal(response.ok, true); assert.equal(response.generation, owner.generation, "STALE_TARGET");
  return response.results[0].value;
}
async function command(id, input = {}) {
  const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
  if (!id.startsWith("app.")) { assert.equal(result.verification.passed, true); jobs.push(id); }
  return result.data;
}
const state = async () => (await command("app.state.read", { id: "chat.state", input: {} })).value;
const saved = () => evaluate(desktop, `return Object.fromEntries(Object.keys(localStorage).filter(key=>key.startsWith('appmage.chat.')).sort().map(key=>[key,localStorage.getItem(key)]));`);
async function assertEmptyConversations() {
  const sources = await rpc("ChatRpc.getSources"); assert.ok(Array.isArray(sources));
  assert.ok(sources.every(row => row.providerType === "local"), "EXTERNAL_ACCOUNT_PRESENT: refuse provider fixture");
  const conversations = await rpc("ChatRpc.getConversations", { limit: 1, isArchived: null, isBlocked: null });
  assert.ok(Array.isArray(conversations)); assert.equal(conversations.length, 0, "CONVERSATION_PRESENT: refuse user data fixture");
  return sources.map(row => row.id).sort();
}
async function open() {
  attempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Chat must become operationally ready");
  launchMs.push(Date.now() - start); assert.equal((await state()).phase, "ready");
}
async function close() { await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc }); attempted = false; }
const activeFilter = () => evaluate(target, `${rootCode}return c.conversationList.container.querySelector('#menu-dropdown-status .chat-dropdown-item.active')?.dataset.status;`);
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "CHAT_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "CHAT_CONTROLLER_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
  sourceIds = await assertEmptyConversations(); checkedEmpty = true; preferences = await saved();
  await open();
  const mounted = await evaluate(target, `${rootCode}const css=[...document.styleSheets].find(sheet=>sheet.href?.endsWith('/chat/assets/chat.css'));return {route:location.pathname,mirror:Boolean(c.domain||c.commands),commands:c.applicationContract.describe().commands.length,states:c.applicationContract.describe().states.length,children:[c.conversationList,c.conversationHeader,c.timeline,c.composer,c.threadPanel,c.infoPanel].every(child=>child?.container?.isConnected),cssLoaded:Boolean(css?.cssRules?.length),cssDisplay:getComputedStyle(c.workspace).display,menus:c.agentMenuState().entries.map(entry=>entry.stableId).filter(Boolean),globalStore:window.__AB_CHAT_STORE__===c.store};`);
  assert.equal(mounted.route, "/chat"); assert.equal(mounted.mirror, false); assert.equal(mounted.commands, 1); assert.equal(mounted.states, 1);
  assert.equal(mounted.children, true); assert.equal(mounted.globalStore, true); assert.equal(mounted.cssLoaded, true); assert.equal(mounted.cssDisplay, "flex");
  assert.deepEqual(mounted.menus, ["chat.compose.open", "chat.refresh"]); jobs.push("package-style-real-store-children-and-menu-mount");
  for (const filter of ["unread", "blocked", "all"]) {
    await command("chat.filter.set", { filter }); assert.equal((await state()).filter, filter);
    await wait(async () => await activeFilter() === filter, "Mounted status mark must follow the actual view");
  }
  await evaluate(target, `${rootCode}const button=c.conversationList.container.querySelector('#btn-dropdown-status');if(!button?.isConnected)throw new Error('CONTROL_NOT_FOUND');button.click();const item=c.conversationList.container.querySelector('#menu-dropdown-status.open [data-status=read]');if(!item)throw new Error('CONTROL_NOT_FOUND');item.click();return true;`);
  await wait(async () => (await state()).filter === "read" && await activeFilter() === "read", "Human status dropdown must use the same helper");
  jobs.push("human-status-filter-binding"); await command("chat.filter.set", { filter: "all" });
  await assert.rejects(command("chat.filter.set", { filter: "invented" }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "chat.filter.set", "--value", JSON.stringify({ filter: "unread" })]), { code: "STALE_TARGET" });
  assert.equal((await state()).filter, "all");
  assert.ok((await command("app.events.read")).events.some(row => row.stateId === "chat.state")); jobs.push("events-invalid-and-stale-refusal");
  const first = target; await close(); await open(); assert.notEqual(target.controllerInstanceId, first.controllerInstanceId);
  assert.equal((await state()).filter, "all"); jobs.push("fresh-remount");
} catch (error) {
  failure = error;
  const rows = (await surfaces().catch(() => [])).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
  if (rows.length === 1) failureContext = await evaluate(rows[0], `return {route:location.pathname,mount:Boolean(document.getElementById('chat-app-host')),components:Object.values(app.layoutEngine?.componentManager?.componentInstances||{}).map(c=>c.constructor.name)};`).catch(() => null);
} finally {
  try {
    if (attempted) await close();
    if (checkedEmpty) assert.deepEqual(await assertEmptyConversations(), sourceIds, "Source membership changed");
    if (preferences) assert.deepEqual(await saved(), preferences, "Chat preferences changed; refuse stale blanket restoration");
    await rm(scratch, { recursive: true, force: true }); cleanup = true;
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureContext, exactTarget: target, jobs, launchMs, cleanup,
  scope: "Empty-conversation Chat package/style/real-store/filter/menu discovery and remount only. No contact modal, recipient selection, conversation/message/draft/provider mutations or sends. Remote account/media/delivery and exhaustive qualification remain separate." })}\n`);
process.exitCode = failure ? 1 : 0;
