// An app hidden in Settings: storing the choice tells the open page, which reads the list of apps at once. The list must say
// the new state by then, or the switch goes back to "shown" and the app can't be shown again on that page.
import test from "node:test";
import assert from "node:assert/strict";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

function registry(store) {
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.apps = [{ id: "org.example.One", visible: true }, { id: "org.example.Two", visible: true }]; service.hasInventory = true;
  service.findSessionUser = () => ({ username: "somebody" }); service.refresh = async () => service.apps;
  service.appServer = { getService: async () => ({ getSettings: async () => ({ hidden: [] }), saveSettings: () => store(service) }) };
  return service;
}
const shown = async (service) => (await service.getApps()).find((app) => app.id === "org.example.One").visible;

test("the list says that an app is hidden when the page is told about the change", async () => {
  const seen = [], service = registry(async (own) => { seen.push(await shown(own)); });
  await service.toggleAppVisibility("org.example.One", false);
  await service.toggleAppVisibility("org.example.One", true);
  assert.deepEqual(seen, [false, true]);
});

test("a choice that could not be stored changes nothing in the list", async () => {
  const service = registry(async () => { throw new Error("full"); });
  await assert.rejects(service.toggleAppVisibility("org.example.One", false), /full/u);
  assert.equal(await shown(service), true);
});
