// Read-only installed qualification of the shared desktop discovery contract.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
const exec = promisify(execFile);
const uid = process.argv[2];
const mode = process.argv[3] || "discovery";
if (!/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");
const selectedView = mode.startsWith("view-") ? mode.slice(5) : null;
if (!["discovery", "overlays", "power-preview"].includes(mode) && !["main", "power", "wifi", "bluetooth", "language", "pro-account"].includes(selectedView)) throw new Error("Unknown qualification mode");
async function cli(args) {
  const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 20000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}
const surfaces = await cli(["ui", "surfaces"]);
const evidence = [];
let overlayTarget;
for (const [surface, stateId] of [["desktop", "desktop.widgets.state"], ["shell:panel", "desktop.panel.state"], ["shell:system_overlay", "desktop.overlay.state"]]) {
  const matches = surfaces.filter(item => item.surface === surface);
  assert.equal(matches.length, 1, `${surface}: require one exact live target, never newest selection`);
  const target = Object.fromEntries(["surface", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
  assert.equal(matches[0].readinessPhase, "ready");
  assert.ok(matches[0].commands.some(item => (typeof item === "string" ? item : item.id) === "app.state.read"), `${surface}: shared state command missing`);
  const response = await cli(["ui", "semantic", JSON.stringify(target), "command", "app.state.read", "--value", JSON.stringify({ id: stateId })]);
  assert.equal(response.ok, true);
  const step = response.results[0];
  assert.equal(step.ok, true);
  assert.equal(step.value.after.controllerInstanceId, target.controllerInstanceId);
  assert.equal(step.value.after.generation, target.generation);
  const state = step.value.result.value;
  assert.ok(state && typeof state === "object");
  if (surface === "desktop") {
    assert.ok(Array.isArray(state.catalog));
    assert.ok(Array.isArray(state.widgets));
    assert.ok(state.widgets.length <= 128);
  }
  if (surface === "shell:panel") assert.ok(Array.isArray(state.applets));
  if (surface === "shell:system_overlay") assert.ok(Array.isArray(state.components));
  if (surface === "shell:system_overlay") overlayTarget = target;
  evidence.push({ surface, controllerInstanceId: target.controllerInstanceId, generation: target.generation, stateId, state });
}
if (selectedView) {
  assert.equal(evidence.find(item => item.surface === "shell:system_overlay").state.activeComponent, "quick", "Quick Settings must already be visible");
  const response = await cli(["ui", "semantic", JSON.stringify(overlayTarget), "command", "desktop.quick.view.select", "--value", JSON.stringify({ view: selectedView })]);
  assert.equal(response.ok, true);
  const step = response.results[0]; assert.equal(step.ok, true);
  assert.equal(step.value.after.controllerInstanceId, overlayTarget.controllerInstanceId);
  assert.equal(step.value.after.generation, overlayTarget.generation);
  assert.equal(step.value.verification.passed, true);
  const inspected = await cli(["ui", "semantic", JSON.stringify(overlayTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.quick.state" })]);
  assert.equal(inspected.ok, true); assert.equal(inspected.results[0].ok, true);
  assert.equal(inspected.results[0].value.after.controllerInstanceId, overlayTarget.controllerInstanceId);
  assert.equal(inspected.results[0].value.after.generation, overlayTarget.generation);
  assert.equal(inspected.results[0].value.result.value.view, selectedView);
  evidence.push({ selectedView, verification: step.value.verification, leftOpenForUser: true });
}
if (mode === "overlays" || mode === "power-preview") {
  assert.equal(evidence.find(item => item.surface === "shell:system_overlay").state.activeComponent, null, "Do not replace a user-owned overlay");
  const rpc = (method, value) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(value)).toString("base64url")]);
  async function command(id, value) {
    const response = await cli(["ui", "semantic", JSON.stringify(overlayTarget), "command", id, "--value", JSON.stringify(value)]);
    assert.equal(response.ok, true);
    const step = response.results[0]; assert.equal(step.ok, true);
    assert.equal(step.value.after.controllerInstanceId, overlayTarget.controllerInstanceId);
    assert.equal(step.value.after.generation, overlayTarget.generation);
    return step.value;
  }
  for (const component of mode === "power-preview" ? ["quick"] : ["launcher", "quick", "calendar", "systemmonitor"]) {
    let owned;
    try {
      const requestId = `desktop-contract-${crypto.randomUUID()}`;
      const opened = await rpc("DesktopWindowRpc.openTransientSurface", { requestId, component, behavior: { dismissOnFocusLoss: false }, ...(mode === "power-preview" ? {} : { deadlineMs: 20000 }) });
      assert.equal(opened.success, true);
      owned = { requestId, generation: opened.generation };
      assert.ok(Number.isInteger(owned.generation));
      const deadline = Date.now() + 10000;
      let state;
      do {
        state = (await command("app.state.read", { id: "desktop.overlay.state" })).result.value;
        if (state.target?.requestId === requestId && state.activeComponent === component && !state.transitioning) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.deepEqual(state.target, owned);
      assert.equal(state.activeComponent, component);
      assert.equal(state.transitioning, false);
      if (component === "launcher") {
        const searched = await command("desktop.launcher.search.set", { query: "Terminal" });
        assert.equal(searched.verification.passed, true);
        const launcher = (await command("app.state.read", { id: "desktop.launcher.state" })).result.value;
        assert.equal(launcher.active, true);
        assert.equal(launcher.query, "terminal");
        assert.equal(launcher.loading, false);
        assert.equal(launcher.error, null);
        assert.ok(launcher.results.length <= 128);
        assert.ok(launcher.results.every(item => !Object.hasOwn(item, "payload")));
        const selected = await command("desktop.launcher.category.select", { category: "All" });
        assert.equal(selected.verification.passed, true);
        assert.equal((await command("app.state.read", { id: "desktop.launcher.state" })).result.value.category, "All");
        await command("desktop.launcher.search.set", { query: "" });
        assert.equal((await command("app.state.read", { id: "desktop.launcher.state" })).result.value.query, "");
        evidence.push({ component, query: "terminal", queryVerified: true, categoryVerified: true });
      }
      if (component === "quick") {
        for (const view of mode === "power-preview" ? ["power"] : ["power", "main", "language", "main", "pro-account", "main", "wifi", "main", "bluetooth", "main", "power", "main"]) {
          const navigated = await command("desktop.quick.view.select", { view });
          assert.equal(navigated.verification.passed, true);
          const quick = (await command("app.state.read", { id: "desktop.quick.state" })).result.value;
          assert.equal(quick.active, true); assert.equal(quick.view, view);
          evidence.push({ component, command: "desktop.quick.view.select", view, verification: navigated.verification });
        }
      }
      if (mode === "power-preview") { evidence.push({ leftOpenForUser: true, target: owned }); owned = null; break; }
      const dismissed = await command("desktop.overlay.dismiss", owned);
      assert.equal(dismissed.verification.passed, true);
      await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "qualification-complete" });
      evidence.push({ component, target: owned, verification: dismissed.verification });
      owned = null;
    } finally {
      if (owned) await rpc("DesktopWindowRpc.closeTransientSurface", { ...owned, reason: "qualification-cleanup" });
    }
  }
}
process.stdout.write(JSON.stringify({ ok: true, scope: `${mode} desktop qualification, not full operation coverage`, evidence }, null, 2) + "\n");
