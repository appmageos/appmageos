// Every control saves on change, including ones that
// are not form fields. The wallpaper was changed and nothing was ever saved: Desktop Background's
// tiles were not form fields, so the old Apply never appeared. Each test presses the panel's own control
// and checks it asked the shell to save (shell.changed()); old code never did.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";
import { BackgroundSelector } from "../src/client/components/panels/helpers/BackgroundSelector.js";
import AppearancePanel from "../src/client/components/panels/AppearancePanel.js";
import DisplayPanel from "../src/client/components/panels/DisplayPanel.js";
import DockPanel from "../src/client/components/panels/DockPanel.js";
import DateTimePanel from "../src/client/components/panels/DateTimePanel.js";
import FirewallPanel from "../src/client/components/panels/FirewallPanel.js";
import SecurityPanel from "../src/client/components/panels/SecurityPanel.js";
import AudioPanel from "../src/client/components/panels/AudioPanel.js";
import MouseTouchpadPanel from "../src/client/components/panels/MouseTouchpadPanel.js";
import AiAgentSettingsPanel from "../src/client/components/panels/AiAgentSettingsPanel.js";
import KeyboardPanel from "../src/client/components/panels/KeyboardPanel.js";
import MeshPanel from "../src/client/components/panels/MeshPanel.js";
import LocalAiModelsPanel from "../src/client/components/panels/LocalAiModelsPanel.js";

ownGlobals({
  document: { createElement: () => ({}), getElementById: () => null, head: { appendChild() {} }, querySelector: () => null },
  window: { addEventListener() {}, removeEventListener() {} },
});

test("wallpaper tiles, type tabs, gradient, and query tags save at once (Desktop Background, Login Screen)", async () => {
  for (const target of ["desktop", "login"]) {
    const container = fakeContainer(), shell = countingShell();
    const config = { type: "image", value: "/assets/a.jpg" };
    new BackgroundSelector({ target }).render(shell, container, config);
    const press = async (selector, type = "click", event) => {
      const before = shell.changes;
      await container.querySelector(selector).fire(type, event);
      return shell.changes - before;
    };
    container.querySelector(".preset-item").dataset.val = "/assets/b.jpg";
    assert.equal(await press(".preset-item"), 1, `${target}: a wallpaper tile saves`);
    assert.equal(config.value, "/assets/b.jpg");
    container.querySelector(".bg-type-tab").dataset.type = "color";
    assert.equal(await press(".bg-type-tab"), 1, `${target}: the image/colour/gradient tab saves`);
    assert.equal(await press(`#btn-apply-custom-grad-${target}`), 1, `${target}: a custom gradient saves`);
    container.querySelector(`.suggested-tag-pill-${target}`).dataset.tag = "nature";
    assert.equal(await press(`.suggested-tag-pill-${target}`), 1, `${target}: a suggested tag saves`);
    container.querySelector(`#bg-tag-input-${target}`).value = "ocean";
    assert.equal(await press(`#bg-tag-input-${target}`, "keydown", { key: "Enter" }), 1, `${target}: a typed tag saves on Enter`);
    assert.equal(await press(`#bg-tag-input-${target}`, "keydown", { key: "a" }), 0, "typing a tag does not save");
  }
});

test("Appearance: light/dark, accent and icon-accent swatches, and the colour pickers save at once", async () => {
  const container = fakeContainer(), shell = countingShell({ settings: { theme: "dark" } });
  const panel = new AppearancePanel();
  await panel.bindEvents(shell, container);
  panel.render = async () => {}; panel.bindEvents = async () => {};
  const press = async (selector, type = "click", event) => {
    const before = shell.changes;
    await container.querySelector(selector).fire(type, event);
    return shell.changes - before;
  };
  container.querySelector(".theme-picker-group button").dataset.mode = "light";
  assert.equal(await press(".theme-picker-group button"), 1, "light/dark");
  assert.equal(shell.settings.theme, "light");
  container.querySelector(".accent-swatch").dataset.color = "#ff0000";
  assert.equal(await press(".accent-swatch"), 1, "accent swatch");
  assert.equal(shell.settings.accent, "#ff0000");
  container.querySelector(".icon-accent-swatch").dataset.color = "#00ff00";
  assert.equal(await press(".icon-accent-swatch"), 1, "icon accent swatch");
  container.querySelector("#custom-accent-color-picker").value = "#123456";
  assert.equal(await press("#custom-accent-color-picker", "input"), 1, "accent colour picker");
  container.querySelector("#custom-icon-accent-color-picker").value = "#654321";
  assert.equal(await press("#custom-icon-accent-color-picker", "input"), 1, "icon accent colour picker");
  container.querySelector("#theme-id-select").value = "default";
  assert.equal(await press("#theme-id-select", "change", { target: { value: "default" } }), 1, "a theme saves again once its tokens are read");
  const rpcs = [];
  shell.rpc = async (method) => { rpcs.push(method); return {}; };
  await press(".accent-swatch");
  assert.equal(rpcs.includes("OSConfigurationRpc.saveSettings"), false, "no silent save of its own: the shell saves and reports");
});

test("Display: position buttons save, and every display change asks Keep / Revert", async () => {
  const container = fakeContainer(), shell = countingShell({ settings: { monitors: [{ name: "A", enabled: true, mode: "1920x1080@60", position: "500,0" }, { name: "B", enabled: true, mode: "1280x720@60", position: "1920,0" }] } });
  const panel = new DisplayPanel();
  panel.renderDisplayContent = () => {};
  await panel.bindEvents(shell, container);
  container.querySelector(".btn-mon-pos").dataset.action = "reset";
  const before = shell.changes;
  await container.querySelector(".btn-mon-pos").fire("click");
  assert.equal(shell.changes - before, 1, "moving a display saves (and so asks Keep / Revert)");
  assert.equal(shell.settings.monitors[0].position, "0,0");
  assert.equal(DisplayPanel.REVERT_SECONDS, 15);
});

/** The Keep / Revert dialog each save opens (a new one each time); `dialog.current` is the open one. */
function displayDialog() {
  const dialog = { current: null };
  Object.assign(globalThis.document, {
    createElement: () => (dialog.current = fakeContainer()), body: { appendChild() {} }, querySelector: () => null,
    addEventListener() {}, removeEventListener() {},
  });
  return dialog;
}

test("Display: a change applies at once and reverts by itself when nobody keeps it", async () => {
  const dialog = displayDialog();
  const saved = [];
  const shell = countingShell({ settings: { monitors: [{ name: "A", scale: 2 }] }, rpc: async (method, params) => { saved.push(params.settings); return true; } });
  const panel = new DisplayPanel();
  panel.initialDisplaySettings = { monitors: [{ name: "A", scale: 1 }] };
  panel.revertSeconds = 1;
  const started = Date.now();
  const kept = await panel.save(shell);
  assert.equal(kept, false, "nobody pressed Keep: reverted");
  assert.ok(Date.now() - started >= 900, "after the countdown");
  assert.deepEqual(saved.map((s) => s.monitors[0].scale), [2, 1], "applied at once, then the old values saved back");
  assert.equal(shell.settings.monitors[0].scale, 1);
  assert.equal(shell.statuses.at(-1).text, "Display settings reverted.");
  assert.match(dialog.current.innerHTML, /Keep these display settings\?/u);
  assert.match(dialog.current.innerHTML, /role="alertdialog"/u);
});

test("Display: Keep stops the countdown and keeps the new values; Revert puts the old ones back at once", async () => {
  const dialog = displayDialog();
  const saved = [];
  const shell = countingShell({ settings: { monitors: [{ name: "A", scale: 2 }] }, rpc: async (method, params) => { if (params.settings) saved.push(params.settings); return true; } });
  const panel = new DisplayPanel();
  panel.initialDisplaySettings = { monitors: [{ name: "A", scale: 1 }] };
  const keeping = panel.save(shell);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await dialog.current.querySelector("#btn-keep-display").fire("click");
  assert.equal(await keeping, true);
  assert.deepEqual(saved.map((s) => s.monitors[0].scale), [2]);
  assert.equal(panel.initialDisplaySettings.monitors[0].scale, 2, "the kept values are what a later revert goes back to");

  shell.settings = { monitors: [{ name: "A", scale: 3 }] };
  const reverting = panel.save(shell);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await dialog.current.querySelector("#btn-revert-display").fire("click");
  assert.equal(await reverting, false);
  assert.deepEqual(saved.map((s) => s.monitors[0].scale), [2, 3, 2]);
});

test("Display: only Keep remembers the scale for the sign-in screen, and a refusal does not undo Keep", async () => {
  const dialog = displayDialog();
  const calls = [];
  const rpc = async (method) => { calls.push(method); if (method.endsWith("rememberSignInScale")) throw new Error("refused"); return true; };
  const shell = countingShell({ settings: { monitors: [{ name: "A", scale: 1.5 }] }, rpc });
  const panel = new DisplayPanel();
  panel.initialDisplaySettings = { monitors: [{ name: "A", scale: 1 }] };
  const answer = async (button) => {
    const asking = panel.save(shell);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls.includes("OSConfigurationRpc.rememberSignInScale"), false, "not before an answer");
    await dialog.current.querySelector(button).fire("click");
    return asking;
  };
  assert.equal(await answer("#btn-revert-display"), false);
  assert.equal(calls.includes("OSConfigurationRpc.rememberSignInScale"), false, "a reverted scale is not remembered");
  shell.settings = { monitors: [{ name: "A", scale: 1.5 }] };
  assert.equal(await answer("#btn-keep-display"), true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls.slice(-2), ["OSConfigurationRpc.saveSettings", "OSConfigurationRpc.rememberSignInScale"]);
});

/** Press one of a panel's own controls; how many times it asked the shell to save. */
async function pressCount(shell, container, selector, type = "click", event) {
  const before = shell.changes;
  await container.querySelector(selector).fire(type, event);
  return shell.changes - before;
}

test("Dock & Panels: moving and removing applets save at once", async () => {
  const created = [];
  globalThis.document.createElement = () => { const el = fakeContainer(); created.push(el); return el; };
  const container = fakeContainer(), shell = countingShell();
  const panel = new DockPanel();
  panel.shell = shell;
  panel.installedMarketplaceApplets = new Set();
  panel.panels = [{ id: "p1", position: "bottom", height: 48, layout: { left: ["launcher", "clock"], center: [], right: [] } }];
  panel.selectedPanelId = "p1";
  panel.renderAppletColumn(container, "left", panel.panels[0].layout.left);
  const item = created.find((el) => el.elements.has(".btn-reorder-down"));
  assert.equal(await pressCount(shell, item, ".btn-reorder-down"), 1, "move an applet");
  assert.equal(await pressCount(shell, item, ".btn-delete-applet"), 1, "remove an applet");
});

test("Date & Time: a time zone or world clock picked in the shared picker saves at once", async () => {
  const container = fakeContainer(), shell = countingShell({ settings: { worldClocks: ["UTC"] } });
  const panel = new DateTimePanel();
  await panel.bindEvents(shell, container);
  assert.ok(panel.timezonePicker && panel.worldClockPicker, "time zone and world clock pickers");
  panel.timezonePicker.onChange("Asia/Kolkata");
  assert.equal(shell.settings.timezone, "Asia/Kolkata");
  panel.worldClockPicker.onChange("Europe/Paris");
  assert.deepEqual(shell.settings.worldClocks, ["UTC", "Europe/Paris"]);
  panel.worldClockPicker.onChange("Europe/Paris");
  assert.deepEqual(shell.settings.worldClocks, ["UTC", "Europe/Paris"], "a clock is added once");
  assert.equal(shell.changes, 2);
  assert.equal(await pressCount(shell, container, ".delete-tag", "click"), 1, "removing a world clock saves");
});

test("Firewall and Security: segmented switches and default/custom modes save at once", async () => {
  for (const [Panel, prefix, groups, modes] of [
    [FirewallPanel, "fw", ["#fw-master-toggle-group .fw-toggle-btn", ".fw-zone-toggle-group .fw-toggle-btn"], ["#btn-workloads-mode-default", "#btn-workloads-mode-custom"]],
    [SecurityPanel, "sec", ["#sec-master-toggle-group .sec-toggle-btn", ".ingress-toggle-group .sec-toggle-btn"], ["#btn-ingress-mode-default", "#btn-ingress-mode-custom"]],
  ]) {
    const container = fakeContainer(), shell = countingShell();
    const panel = new Panel();
    panel.renderWorkloadContent = () => ""; panel.renderIngressContent = () => "";
    // Each toggle group finds its own buttons.
    for (const group of ["#fw-master-toggle-group", ".fw-zone-toggle-group", "#sec-master-toggle-group", ".ingress-toggle-group"]) {
      const host = container.querySelector(group);
      host.querySelectorAll = (sel) => [container.querySelector(`${group} ${sel}`)];
    }
    await panel.bindEvents(shell, container).catch(() => {});
    for (const selector of groups) assert.equal(await pressCount(shell, container, selector), 1, `${prefix}: ${selector}`);
    for (const selector of modes) assert.equal(await pressCount(shell, container, selector), 1, `${prefix}: ${selector}`);
  }
});

test("Audio and Mouse: mute buttons and sliders save through the shell (one save, with Saved), not on their own", async () => {
  const container = fakeContainer(), saves = [];
  const shell = countingShell({ settings: { muted: false }, rpc: async (method) => { saves.push(method); return {}; } });
  await new AudioPanel().bindEvents(shell, container).catch(() => {});
  assert.equal(await pressCount(shell, container, "#audio-mute-toggle"), 1);
  assert.equal(shell.settings.muted, true);
  assert.equal(await pressCount(shell, container, "#audio-input-mute-toggle"), 1);
  assert.equal(saves.includes("OSConfigurationRpc.saveSettings"), false, "the page no longer saves by itself");
  const mouse = fakeContainer(), mouseShell = countingShell({ settings: {}, rpc: async (method) => { saves.push(method); return {}; } });
  await new MouseTouchpadPanel().bindEvents(mouseShell, mouse).catch(() => {});
  const slider = [...mouse.elements.values()].find((el) => el.listeners.change && el.listeners.input);
  assert.ok(slider, "a slider");
  await slider.fire("change");
  assert.equal(mouseShell.changes, 1);
  assert.equal(saves.includes("OSConfigurationRpc.saveSettings"), false);
});

test("pages that save each change themselves are marked so (no shell save on top)", () => {
  for (const Panel of [KeyboardPanel, MeshPanel, LocalAiModelsPanel]) assert.equal(Panel.immediate, true, Panel.id);
});

test("AI Assistant: choosing a model in a picker saves at once", async () => {
  const container = fakeContainer(), shell = countingShell();
  const panel = new AiAgentSettingsPanel();
  let onChange = null;
  panel._mountModelPickers = (root, disabled, handler) => { onChange = handler; };
  Object.assign(panel, { shell, _providers: [], _keyStatuses: {}, _backends: [], _capabilities: {}, _modelsConfig: { providers: {}, models: [] },
    _voiceCaps: {}, _localModels: [], _localDefaultSet: {}, _choices: {} });
  await panel._render(shell, container, {}).catch((error) => console.log("RENDER", error.stack.split("\n").slice(0,3).join(" | ")));
  assert.equal(typeof onChange, "function", "the page mounts its pickers with a change handler");
  onChange("chat", { model: "m" });
  assert.equal(shell.changes, 1);
});
