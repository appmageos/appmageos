// Appearance and Dock & Panel: a theme that can't be opened changes nothing, the person's own accent and pinned apps stay,
// and an applet is added once, to the panel that is shown.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null, createElement: () => fakeContainer() }, Event: class { constructor(type) { this.type = type; } } });
const { default: AppearancePanel } = await import("../src/client/components/panels/AppearancePanel.js");
const { default: DockPanel } = await import("../src/client/components/panels/DockPanel.js");
const down = new Error("EIO raw");
const THEME = { id: "a", name: "A", tokens: { light: { "--os-accent-default": "#111111" }, dark: { "--os-accent-default": "#222222" } } };

async function appearance(settings, answers = {}) {
  const calls = [];
  const shell = countingShell({ settings, dialogs: [], alertDialog: async (text) => { shell.dialogs.push(text); }, destructiveDialog: async () => true, rpc: async (method, params) => {
    calls.push([method, params]);
    const answer = { "ThemeRpc.listThemes": [{ ...THEME, default: true }, { id: "b", name: "B" }], "ThemeRpc.getTheme": THEME, ...answers }[method];
    if (answer instanceof Error) throw answer;
    return structuredClone(answer ?? {});
  } });
  const panel = Object.assign(new AppearancePanel(), { shell }), container = fakeContainer();
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  return { shell, container, calls };
}

test("a theme that can't be opened is said, and the theme in use stays", async () => {
  const { shell, container } = await appearance({ themeId: "a", accent: "#111111" }, { "ThemeRpc.getTheme": down });
  const select = container.querySelector("#theme-id-select");
  select.value = "b";
  await select.fire("change");
  assert.deepEqual([shell.settings.themeId, select.value, shell.changes], ["a", "a", 0]);
  assert.equal(shell.statuses.at(-1)?.text, "This theme could not be opened. The one you had stays.");
});

test("light and dark change the theme's own accent, never one the person chose", async () => {
  for (const [accent, after] of [["#111111", "#222222"], ["#EF4444", "#EF4444"]]) {
    const { shell, container } = await appearance({ themeId: "a", theme: "light", accent });
    const dark = container.querySelector(".theme-picker-group button");
    dark.dataset.mode = "dark";
    await dark.fire("click");
    assert.deepEqual([shell.settings.theme, shell.settings.accent], ["dark", after]);
  }
});

test("themes that can't be read are not an empty list; more themes open App Center", async () => {
  await assert.rejects(appearance({}, { "ThemeRpc.listThemes": down }), down);
  const { container, calls } = await appearance({ themeId: "a" });
  await container.querySelector("#appearance-more-themes").fire("click");
  assert.deepEqual(calls.at(-1), ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.AppCenter" }]);
  assert.doesNotMatch(container.innerHTML, /href="\/app-center"/u);
});

test("saving the dock keeps everything else of it", async () => {
  const saved = [];
  const shell = countingShell({ rpc: async (method, params) => { if (method === "OSConfigurationRpc.saveSettings") { saved.push(params); return true; } return params?.name === "dock" ? { pinnedAppIds: ["mine"], monitor: "HDMI-A-1" } : {}; } });
  const container = fakeContainer(), before = globalThis.document.querySelector;
  globalThis.document.querySelector = () => container;
  try { await Object.assign(new DockPanel(), { shell }).save(shell); } finally { globalThis.document.querySelector = before; }
  const { settings } = saved.find(({ name }) => name === "dock");
  assert.deepEqual([settings.pinnedAppIds, settings.monitor], [["mine"], "HDMI-A-1"]);
});

test("an applet is added once, and only to the panel that is shown", async () => {
  const panel = Object.assign(new DockPanel(), { shell: countingShell() }), container = fakeContainer();
  panel.panels = ["p1", "p2"].map((id) => ({ id, position: "top", height: 48, layout: { left: [], center: [], right: [] } }));
  for (const id of ["p1", "p2"]) { panel.selectedPanelId = id; panel.renderSelectedPanel(container); }
  const select = container.querySelector(".add-applet-select");
  select.value = "clock";
  for (const run of [...(select.listeners.change || []), select.onchange].filter(Boolean)) run();
  const count = (panelAt) => Object.values(panel.panels[panelAt].layout).flat().length;
  assert.deepEqual([count(0), count(1)], [0, 1]);
});
