// Settings > Startup Applications: one press does one thing, a refusal is said in the person's words and changes nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null } });
const { default: StartupPanel } = await import("../src/client/components/panels/StartupPanel.js");
const down = new Error("EACCES: /home/x raw");
const LISTS = { "SystemRpc.listStartupApps": [{ id: "chat.desktop", name: "Chat", exec: "chat" }], "AppWindowOptionsRpc.list": { ok: true, apps: [{ appId: "web.x", name: "X", options: { tray: true } }] } };

/** The page as the shell opens it: drawn, then bound. */
async function open(answers = {}) {
  const calls = [];
  const shell = countingShell({ dialogs: [], alertDialog: async (text) => { shell.dialogs.push(text); }, rpc: async (method, params) => {
    calls.push([method, params]);
    const answer = { ...LISTS, ...answers }[method] ?? { success: true };
    if (answer instanceof Error) throw answer;
    return structuredClone(answer);
  } });
  const panel = new StartupPanel(), container = fakeContainer();
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  const said = () => [...shell.statuses.map(({ text }) => text), ...shell.dialogs, container.querySelector("#startup-error").textContent].filter(Boolean);
  return { calls, container, said, count: (method) => calls.filter(([name]) => name === method).length };
}

test("Don't start at login is asked for once", async () => {
  const page = await open();
  await page.container.querySelector(".btn-delete-startup").fire("click");
  assert.equal(page.count("SystemRpc.removeStartupApp"), 1);
});

test("an app that was not added, removed or changed is said without the system's own words", async () => {
  const page = await open({ "SystemRpc.addStartupApp": down, "SystemRpc.removeStartupApp": down, "AppWindowOptionsRpc.set": { ok: false, error: "No web app raw" } });
  page.container.querySelector("#startup-name").value = "A";
  page.container.querySelector("#startup-exec").value = "a";
  await page.container.querySelector("#btn-submit-add-startup").fire("click");
  await page.container.querySelector(".btn-delete-startup").fire("click");
  const box = page.container.querySelector(".startup-window-option");
  box.checked = true;
  await box.fire("change");
  assert.equal(box.checked, false);
  assert.deepEqual(new Set(page.said()), new Set(["The application was not added. Try again.", "The application still starts at login. Try again.", "Could not save that change."]));
});

test("options of apps that can't be read are not left out without a word", async () => {
  await assert.rejects(open({ "AppWindowOptionsRpc.list": down }), down);
});
