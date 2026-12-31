// Library must not say "All applications are up to date." when a source could not be asked.
import test from "node:test";
import assert from "node:assert/strict";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

async function library(t, answer) {
  const app = appCenterComponent();
  t.after(() => app.destroy());
  const grid = { innerHTML: "", again: null, setAttribute() {}, removeAttribute() {}, replaceChildren() { this.innerHTML = ""; },
    querySelector(selector) { return selector === ".ac-check-again" && this.innerHTML.includes("ac-check-again") ? { addEventListener: (_type, run) => { this.again = run; } } : null; },
    querySelectorAll: () => [] };
  app.workspaceHost = { querySelector: selector => (selector === ".ac-grid" ? grid : null), querySelectorAll: () => [] };
  app.t = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
  app.titlebar = { sync() {}, destroy() {} };
  app.wireCatalogDetails = app.wireCatalogActions = () => {};
  Object.assign(app, { view: "manage", state: { providers: [], appTypes: [] } });
  app.rpc = async method => (method === "AppCenterRpc.listUpdates" ? answer : []);
  await app.loadApps();
  return { app, grid };
}

test("an unreachable source is named, with the network's part and a way to try again", async t => {
  const { app, grid } = await library(t, { apps: [], unchecked: [{ provider: "flatpak", name: "Flatpak" }], problem: "offline" });
  assert.doesNotMatch(grid.innerHTML, /up to date/);
  assert.match(grid.innerHTML, /Updates could not be checked for: Flatpak\./);
  assert.match(grid.innerHTML, /You(&#39;|')re offline/);
  const asked = [];
  app.runCommand = id => asked.push(id);
  grid.again();
  assert.deepEqual(asked, ["appcenter.refresh"]);
});

test("everything asked: it is up to date", async t => {
  const { grid } = await library(t, { apps: [], unchecked: [] });
  assert.match(grid.innerHTML, /All applications are up to date\./);
  assert.doesNotMatch(grid.innerHTML, /could not be checked/);
});
