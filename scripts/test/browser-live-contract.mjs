// TASK-518 package proof. Only owned private tabs and loopback content.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

const APP = "org.appmage.Browser", uid = process.argv[2];
assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
const exec = promisify(execFile), scratch = await mkdtemp(path.join(os.tmpdir(), "browser-package-test-"));
const windowInstanceId = `browser-test-${crypto.randomUUID()}`, jobs = [], launchMs = [], hits = new Map();
const rootCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsBrowserApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
const overlayCode = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsSystemOverlay');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
let target, desktop, overlay, originalDigest, attempted = false, failure, failureState, cleaned = false;
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 45000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let data; try { data = JSON.parse(error.stdout); } catch {}
    const step = data?.results?.find(row => row.ok === false);
    throw Object.assign(new Error(step?.error || error.stderr || error.message), { code: step?.code || data?.code });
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
async function command(id, input = {}, verified = true) {
  const result = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
  if (!id.startsWith("app.")) {
    if (verified) assert.equal(result.verification.passed, true);
    else assert.notEqual(result.verification?.passed, true, "Dispatch-only command must not claim semantic verification");
    jobs.push(id);
  }
  return result.data;
}
const state = async (id = "browser.state", input = {}) => (await command("app.state.read", { id, input })).value;
const native = async tabId => (await rpc("OsBrowserRpc.evaluateJs", { tabId, script: "({href:location.href,title:document.title,ready:document.readyState})" })).result;
async function nativeAt(tabId, url) {
  await wait(async () => { const page = await native(tabId); return page?.href === url && page.ready === "complete"; }, "Native content must reach the owned URL");
}
async function storageDigest() {
  return evaluate(desktop, `const rows=Object.keys(localStorage).filter(k=>k.startsWith('appmage.browser.')).sort().map(k=>[k,localStorage.getItem(k)]);return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(rows))))].map(n=>n.toString(16).padStart(2,'0')).join('');`);
}
async function open(url) {
  attempted = true; const start = Date.now();
  await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId, incognito: true, url });
  target = await wait(async () => {
    const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
    assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
    return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
  }, "Owned Browser must become operationally ready");
  launchMs.push(Date.now() - start);
  const tabId = (await state()).activeTabId;
  await wait(async () => (await rpc("OsBrowserRpc.listTabs")).tabs.some(tab => tab.id === tabId && tab.windowInstanceId === windowInstanceId), "Private backend must track the owned native tab");
  await nativeAt(tabId, url); return tabId;
}
async function close() {
  await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc });
  await wait(async () => !(await rpc("OsBrowserRpc.listTabs")).tabs.some(tab => tab.windowInstanceId === windowInstanceId), "Native controller must remove owned tab records");
  attempted = false;
}
const server = createServer((request, response) => {
  const pathname = new URL(request.url, "http://localhost").pathname;
  hits.set(pathname, (hits.get(pathname) || 0) + 1);
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(`<!doctype html><title>Owned Browser ${pathname.slice(1)}</title><main>Migration fixture ${pathname.slice(1)}</main>`);
});
try {
  assert.ok(!(await listWindows()).some(row => (row.appId || row.nativeAppId) === APP), "BROWSER_WINDOW_OPEN");
  assert.ok(!(await surfaces()).some(row => row.appId === APP), "BROWSER_CONTROLLER_OPEN");
  assert.equal((await rpc("OsBrowserRpc.listTabs")).tabs.length, 0, "BROWSER_NATIVE_TABS_OPEN");
  desktop = await cli(["ui", "resolve", "--surface", "desktop"]);
  overlay = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
  assert.equal(await evaluate(overlay, `${overlayCode}return c.activeTransient?.requestId || null;`), null, "USER_POPUP_OPEN");
  originalDigest = await storageDigest();
  assert.equal(await evaluate(overlay, `${overlayCode}return Boolean(c.instances?.browser_panel);`), false, "Browser contribution must remain unloaded until first use");
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`, urlA = `${origin}/a`, urlB = `${origin}/b`, urlC = `${origin}/c`;
  const tabId = await open(urlA);
  const mounted = await evaluate(target, `${rootCode}return {route:location.pathname,private:c.isIncognito,mirror:Boolean(c.domain||c.commands),commands:c.applicationContract.describe().commands.map(x=>x.id),states:c.applicationContract.describe().states.map(x=>x.id),children:[c.toolbarComponent,c.omniboxComponent,c.bookmarksBarComponent,c.downloadsComponent].map(x=>Boolean(x?.container||x?.element))};`);
  assert.equal(mounted.route, "/browser"); assert.equal(mounted.private, true); assert.equal(mounted.mirror, false);
  assert.equal(mounted.commands.length, 8); assert.equal(mounted.states.length, 3); assert.ok(mounted.children.every(Boolean)); jobs.push("owned-private-package-mount");
  assert.equal((await state()).activeTabUrl, "[incognito]");
  await command("browser.navigate", { tabId, url: urlB }); await nativeAt(tabId, urlB);
  await command("browser.navigate", { tabId, url: urlC }); await nativeAt(tabId, urlC);
  // Real mounted buttons, no substitute test callback or agent-only handler.
  await evaluate(target, `${rootCode}if(!c.toolbarComponent.btnBack?.isConnected)throw new Error('CONTROL_NOT_FOUND');c.toolbarComponent.btnBack.click();return true;`);
  await nativeAt(tabId, urlB); jobs.push("human:back-exactly-one-history-entry");
  await evaluate(target, `${rootCode}c.toolbarComponent.btnForward.click();return true;`);
  await nativeAt(tabId, urlC); jobs.push("human:forward-exactly-one-history-entry");
  const beforeReload = hits.get("/c") || 0;
  await command("browser.reload", { tabId }, false);
  await wait(() => (hits.get("/c") || 0) > beforeReload, "Reload must reach the owned HTTP fixture independently");
  await nativeAt(tabId, urlC); jobs.push("native:reload-observed-independently");
  const extra = await command("browser.tab.new", { url: urlA });
  await wait(async () => (await rpc("OsBrowserRpc.listTabs")).tabs.some(tab => tab.id === extra.id), "New owned tab registration");
  await nativeAt(extra.id, urlA); await command("browser.tab.select", { tabId });
  await command("browser.bookmark.toggle", { tabId: extra.id });
  assert.equal(await evaluate(target, `${rootCode}return c.omniboxComponent.btnBookmark.getAttribute('data-starred');`), "false", "Background bookmark must not mark active page");
  await command("browser.bookmark.toggle", { tabId: extra.id });
  assert.equal((await state("browser.tabs", { offset: 0, limit: 1 })).tabs.length, 1);
  await command("browser.tab.close", { tabId: extra.id }); jobs.push("private-tab-and-bookmark-targeting");
  await evaluate(target, `${rootCode}if(!c.toolbarComponent.btnFind?.isConnected)throw new Error('CONTROL_NOT_FOUND');c.toolbarComponent.btnFind.click();return true;`);
  await wait(async () => evaluate(overlay, `${overlayCode}return c.instances?.browser_panel?.request?.props?.kind === 'find';`), "Find contribution must mount in the existing shared host");
  await evaluate(target, `${rootCode}await c._closeBrowserPanel('find','test-cleanup');return true;`);
  jobs.push("human:lazy-app-owned-find-contribution");
  const newTab = await command("browser.tab.new", { url: "about:newtab" });
  await wait(async () => (await rpc("OsBrowserRpc.listTabs")).tabs.some(tab => tab.id === newTab.id), "New Tab native registration");
  await wait(async () => (await rpc("OsBrowserRpc.evaluateJs", { tabId: newTab.id, script: "Boolean(document.querySelector('.oba-newtab-root'))" })).result, "App-owned New Tab must render");
  assert.equal((await rpc("OsBrowserRpc.evaluateJs", { tabId: newTab.id, script: "typeof window.app?.layoutEngine" })).result, "undefined");
  await command("browser.tab.close", { tabId: newTab.id }); jobs.push("lightweight-new-tab-contribution");
  assert.ok((await command("app.events.read")).events.some(event => event.stateId === "browser.state"));
  await assert.rejects(command("browser.tab.select", { tabId: "missing-owned-tab" }), { code: "TARGET_NOT_READY" });
  await assert.rejects(command("browser.navigate", { tabId, url: urlA, extra: true }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "browser.tab.new", "--value", "{}"]));
  jobs.push("invalid-and-stale-refusal");
  const first = target; await close(); await open(urlA);
  assert.notEqual(target.controllerInstanceId, first.controllerInstanceId); jobs.push("fresh-remount");
} catch (error) { failure = error; if (target) failureState = await state().catch(() => null); }
finally {
  try {
    if (attempted) await close();
    if (originalDigest !== undefined) assert.equal(await storageDigest(), originalDigest, "Normal Browser storage changed; refuse silent restoration");
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true }); cleaned = true;
  } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
}
process.stdout.write(`${JSON.stringify({ passed: !failure, failure: failure?.message || null, failureStack: failure?.stack, failureState, exactTarget: target, jobs, launchMs, cleanup: cleaned,
  scope: "Browser package migration with owned private loopback content only. No external sites, downloads, credentials, clear-data, permissions, accounts or exhaustive browser security qualification." })}\n`);
process.exitCode = failure ? 1 : 0;
