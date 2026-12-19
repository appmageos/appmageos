// Installed package migration proof, not external SIP/media qualification.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";

export function phonePreflight({ windows, surfaces, calls }) {
  assert.ok(Array.isArray(windows) && Array.isArray(surfaces) && Array.isArray(calls), "UNREADABLE_PREFLIGHT");
  assert.ok(!windows.some(row => (row.appId || row.nativeAppId) === "org.appmage.Phone"), "PHONE_WINDOW_OPEN");
  assert.ok(!surfaces.some(row => row.appId === "org.appmage.Phone"), "PHONE_CONTROLLER_OPEN");
  assert.ok(!calls.some(row => !["ENDED", "FAILED"].includes(row.state)), "CALL_ACTIVE");
}

async function main() {
  const uid = process.argv[2];
  assert.match(uid || "", /^\d+$/u, "explicit session UID required");
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-phone-test-"));
  const windowInstanceId = `phone-test-${crypto.randomUUID()}`;
  const exec = promisify(execFile);
  let target, failure, launchAttempted = false;
  const jobs = [];
  async function cli(args) {
    const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 60000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  }
  const rpc = (id, params = {}) => cli(["rpc", "call", id, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const surfaces = () => cli(["ui", "surfaces"]);
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  async function command(id, value = {}) {
    return semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]), target, id);
  }
  const state = async () => (await command("app.state.read", { id: "phone.state" })).data.value;
  async function batch(label, steps) {
    const file = path.join(directory, `${label}.json`);
    await writeFile(file, JSON.stringify({ steps }));
    const response = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId]);
    assert.equal(response.ok, true);
    assert.equal(response.generation, target.generation, "STALE_TARGET");
    assert.ok(response.results.every(row => row.ok === true));
    return response.results.map(row => row.value);
  }
  try {
    phonePreflight({ windows: await listWindows(), surfaces: await surfaces(), calls: await rpc("VoipRpc.listCalls") });
    launchAttempted = true;
    await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Phone", startupIntent: "new", windowInstanceId });
    const deadline = Date.now() + 20000;
    while (!target && Date.now() < deadline) {
      const rows = (await surfaces()).filter(row => row.appId === "org.appmage.Phone" && row.windowInstanceId === windowInstanceId);
      assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
      if (rows[0]?.readinessPhase === "ready") target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]]));
      else await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(target, "owned Phone must become ready");
    const inspect = await batch("inspect", [{ action: "eval", code: `
      const controls = [...document.querySelectorAll('.phone-nav [data-view]')];
      return controls.map(node => ({ view: node.dataset.view, disabled: node.disabled, visible: node.getBoundingClientRect().width > 0 }));` }]);
    assert.deepEqual(inspect[0].map(row => row.view), ["dialpad", "recents", "contacts", "favorites", "voicemail"]);
    assert.ok(inspect[0].every(row => row.visible && !row.disabled));
    for (const view of inspect[0].map(row => row.view)) {
      const result = await command("phone.view.select", view);
      assert.equal(result.verification.passed, true);
      assert.equal((await state()).currentView, view);
      const selector = `.phone-nav [data-view="${view}"]`;
      const live = (await batch(`verify-${view}`, [{ action: "eval", code: `return document.querySelector(${JSON.stringify(selector)}).classList.contains('active');` }]))[0];
      assert.equal(live, true);
      jobs.push(`semantic:${view}`);
    }
    await batch("human-dialpad", [{ action: "click", selector: '.phone-nav [data-view="dialpad"]' }]);
    assert.equal((await state()).currentView, "dialpad");
    jobs.push("human:panel-navigation");
    await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "phone.view.select", "--value", JSON.stringify("contacts")]));
    assert.equal((await state()).currentView, "dialpad", "stale command must not change panel");
    jobs.push("stale-target-rejection");
  } catch (error) { failure = error; }
  finally {
    try {
      if (launchAttempted) await closeOwnedAppFixture({ appId: "org.appmage.Phone", windowInstanceId, listWindows, surfaces, rpc });
      await rm(directory, { recursive: true, force: true });
    } catch (error) { failure = new Error(`${failure?.message || ""} cleanup: ${error.message}`); }
  }
  if (failure) {
    process.stderr.write(`${JSON.stringify({ passed: false, failure: failure.message, code: failure.code })}\n`);
    process.exitCode = 1;
  } else process.stdout.write(`${JSON.stringify({ passed: true, exactTarget: target, jobs, cleanup: true, externalCallsTested: false })}\n`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
