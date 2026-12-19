import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
const human = process.argv[3] === "human";
async function cli(args) {
  try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 })).stdout); }
  catch (error) {
    let response; try { response = JSON.parse(error.stdout || error.stderr); } catch {}
    const failed = response?.results?.find(item => item.ok === false);
    throw Object.assign(new Error(failed?.error || response?.error || "Panel CLI failed"), { code: failed?.code || response?.code || "CLI_FAILED" });
  }
}
const rpc = (method, value) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(value)).toString("base64url")]);
const panel = await cli(["ui", "resolve", "--surface", "shell:panel"]);
const host = await cli(["ui", "resolve", "--surface", "shell:system_overlay"]);
const command = async (target, id, value) => semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
const state = async () => (await command(host, "app.state.read", { id: "desktop.overlay.state" })).data.value;
assert.equal((await state()).activeComponent, null, "Do not replace a user overlay");
const evidence = [];
const directory = await mkdtemp("/tmp/appmage-panel-live-");
async function dispatchApplet(component) {
  const current = await cli(["ui", "resolve", "--surface", "shell:panel"]);
  assert.equal(current.controllerInstanceId, panel.controllerInstanceId); assert.equal(current.generation, panel.generation);
  const file = `${directory}/event.js`;
  await writeFile(file, `
    const owners = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item.constructor.name === 'OsDesktopPanel');
    if (owners.length !== 1) throw new Error('AMBIGUOUS_TARGET');
    const id = ${JSON.stringify(({ launcher: "launcher", quick: "quicksettings", calendar: "clock", systemmonitor: "systemmonitor", tasks: "taskrunner", cloudsync: "cloudsync", agent: "agenttrigger" })[component])};
    const applet = owners[0].applets.get(id);
    if (!applet?.element?.isConnected) throw new Error('TARGET_NOT_FOUND: mounted applet');
    const button = applet.element.matches('button') ? applet.element : applet.element.querySelector('button');
    if (!button?.isConnected || button.disabled) throw new Error('TARGET_NOT_READY');
    button.dispatchEvent(new MouseEvent(${JSON.stringify(component === "agent" ? "contextmenu" : "click")}, { bubbles: true, cancelable: true, button: ${component === "agent" ? 2 : 0} }));
    return { dispatched: true };
  `);
  assert.deepEqual(await cli(["ui", "eval", file, "--surface", panel.controllerInstanceId]), { dispatched: true });
}
async function waitFor(component) {
  const deadline = Date.now() + 5000;
  let current;
  do { current = await state(); if (current.activeComponent === component && !current.transitioning) return current;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.equal(current.activeComponent, component); assert.equal(current.transitioning, false);
  return current;
}
let owned, phase = "initial-state";
try {
  for (const component of ["launcher", "quick", "calendar", "systemmonitor", "tasks", "cloudsync", "agent"]) {
    phase = `${component}:before-open`;
    assert.equal((await state()).activeComponent, null);
    if (human) {
      await dispatchApplet(component);
      const opened = await waitFor(component);
      owned = opened.target;
      assert.ok(owned?.requestId); assert.ok(Number.isInteger(owned.generation));
      await dispatchApplet(component);
      await waitFor(null);
      evidence.push({ component, event: component === "agent" ? "contextmenu" : "click", opened: true, closed: true, verified: true });
      owned = null;
      continue;
    }
    owned = { requestId: `panel-test-${crypto.randomUUID()}` };
    phase = `${component}:open`;
    const opened = await command(panel, "desktop.panel.overlay.toggle", { component, requestId: owned.requestId });
    owned = { requestId: opened.data.requestId, generation: opened.data.generation };
    assert.equal(opened.data.operation, "open");
    assert.equal(opened.verification.passed, true);
    phase = `${component}:opened-state`;
    assert.equal((await state()).activeComponent, component);
    assert.deepEqual((await state()).target, owned);
    phase = `${component}:close`;
    const closed = await command(panel, "desktop.panel.overlay.toggle", { component });
    assert.equal(closed.data.operation, "close");
    assert.equal(closed.verification.passed, true);
    phase = `${component}:closed-state`;
    assert.equal((await state()).activeComponent, null);
    evidence.push({ component, opened: true, closed: true, verified: true });
    owned = null;
  }
} catch (error) {
  process.stderr.write(`${JSON.stringify({ passed: false, phase, completed: evidence, code: error.code, message: error.message })}\n`);
  throw error;
} finally {
  await rm(directory, { recursive: true, force: true });
  if (owned) {
    const current = await state();
    if (current.target?.requestId === owned.requestId && (owned.generation === undefined || current.target?.generation === owned.generation)) await rpc("DesktopWindowRpc.closeTransientSurface", { ...current.target, reason: "owned-panel-test-cleanup" });
  }
}
assert.equal((await state()).activeComponent, null, "Panel test left a popup active");
process.stdout.write(JSON.stringify({ ok: true, scope: human ? "mounted applet human event bindings and exact transient-host state" : "shared panel toggle and exact transient-host verification", panel: { controllerInstanceId: panel.controllerInstanceId, generation: panel.generation }, evidence }) + "\n");
