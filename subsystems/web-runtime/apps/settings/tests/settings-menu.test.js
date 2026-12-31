// The app menu does what its entries say, through the same commands as the rest of the window.
import test from "node:test";
import assert from "node:assert/strict";
import { settingsComponent } from "./helpers/settings-component-fixture.js";

test("each menu entry runs its command: two pages, Help, the administrator lock, and closing", async () => {
  const app = settingsComponent(), did = [];
  const base = Object.getPrototypeOf(Object.getPrototypeOf(app));
  const initialize = base.initialize;
  base.initialize = async () => {};
  try {
    Object.assign(app, { el: () => ({}), workspaceHost: { appendChild() {} }, titlebar: null, createManagedComponent: async () => ({ destroy() {} }),
      openSettingsPanel: ({ panelId }) => did.push(panelId), toggleAdmin: () => did.push("lock"), closeWindow: () => did.push("closed"), openHelp: () => did.push("the app Help") });
    let menu;
    app.setMenuModel = (model) => { menu = model.filter((entry) => entry.id); };
    await app.initialize();
    for (const entry of menu) entry.action();
    assert.deepEqual(Object.fromEntries(menu.map((entry, at) => [entry.id, did[at]])), {
      "settings.open-keyboard": "keyboard", "settings.open-about": "about", "settings.open-documentation": "the app Help",
      "settings.toggle-admin": "lock", "settings.close": "closed",
    });
  } finally { base.initialize = initialize; app.destroy(); }
});

test("the page id help, which saved tasks may name, opens the app Help and leaves the page shown", async () => {
  const app = settingsComponent(), calls = [];
  let answer = { success: true };
  app.rpc = async (...call) => { calls.push(call); return answer; };
  app.settingsShell = { openPanel: () => assert.fail("a page of Settings was opened") };
  try {
    const result = await app.openPanel("help");
    assert.deepEqual(calls, [["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Help", tab: "org.appmage.Settings" }]]);
    assert.equal(app.verifyPanel("help", result).passed, true);
    answer = { success: false };
    await assert.rejects(app.openPanel("help"), { code: "LAUNCH_FAILED" });
  } finally { app.settingsShell = null; app.destroy(); }
});
