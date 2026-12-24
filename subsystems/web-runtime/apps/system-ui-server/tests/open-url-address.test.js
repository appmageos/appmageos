import test from "node:test";
import assert from "node:assert/strict";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

function registry() {
  const launched = [];
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.configuration = { getSettings: async () => ({}) };
  service.getApps = async () => [{ id: "org.appmage.Browser" }];
  service.launchApp = async (id, options) => { launched.push(options.url); return { success: true }; };
  Object.defineProperty(service, "log", { value: { info() {}, warn() {}, error() {} } });
  return { service, launched };
}

test("openUrl opens websites, a developer's own server and other apps' schemes", async () => {
  const { service, launched } = registry();
  const urls = ["https://example.org/", "http://localhost:3000/", "http://192.168.1.4:7070/", "mailto:a@example.org", "steam://run/1"];
  for (const url of urls) await service.openUrl(url);
  assert.deepEqual(launched, urls);
});

test("openUrl refuses the system's own pages, script and inline documents", async () => {
  const { service, launched } = registry();
  for (const url of ["http://localhost:7070/settings", "http://LOCALHOST.:7070/", "http://127.1:7070/", "http://0:7070/", "http://[::1]:7070/", "http://[::ffff:127.0.0.1]:7070/",
    "http://experience.localhost:7070/", "javascript:alert(1)", "data:text/html,x", "blob:http://localhost:7070/1", "view-source:http://localhost:7070/"]) {
    await assert.rejects(service.openUrl(url), { code: "INVALID_INPUT" }, url);
  }
  assert.deepEqual(launched, []);
});
