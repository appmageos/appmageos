import test from "node:test";
import assert from "node:assert/strict";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";

const id = "org.appmage.Browser";
const browserProfileId = "2809be2e-3c97-448a-90dc-11bf3b86c2dd";
function registry(own) {
  const launches = [];
  const service = Object.create(DesktopAppRegistryService.prototype);
  service.getApps = async () => [{ id, name: "Browser", launchMode: "component", launchPolicy: "shared", route: "/browser" }];
  service.appServer = { getService: async () => null, io: { emit: (name, payload) => launches.push([name, payload]) } };
  service.resolveAppRoute = route => new URL(route, "http://localhost").href;
  service.residentWindows = () => ({ hiddenWindow: () => null });
  service.openInBrowserProcess = async payload => {
    if (own) launches.push(["process", payload]);
    return own;
  };
  Object.defineProperty(service, "log", { value: { info() {}, warn() {} } });
  return { service, launches };
}

for (const own of [false, true]) test("named profile launches a distinct window in " + (own ? "Browser" : "shell"), async () => {
  const { service, launches } = registry(own);
  const url = "https://example.org/?browserProfileId=default&incognito=true";
  const result = await service.launchApp(id, { browserProfileId, url });
  const route = new URL(result.url);
  assert.equal(route.searchParams.get("browserProfileId"), browserProfileId);
  assert.equal(route.searchParams.get("initialUrl"), url);
  assert.equal(route.searchParams.has("incognito"), false);
  assert.equal(route.searchParams.get("startup"), "new");
  assert.equal(launches[0][1].url, result.url);
  assert.equal(launches.at(-1)[1].windowInstanceId, result.windowInstanceId);
  assert.notEqual(result.windowInstanceId, "shared-" + id);
  const second = await service.launchApp(id, { browserProfileId, incognito: true });
  assert.notEqual(second.windowInstanceId, result.windowInstanceId);
  assert.equal(new URL(second.url).searchParams.get("incognito"), "true");
});

test("implicit default keeps the old route and malformed profiles never launch", async () => {
  const { service, launches } = registry(false);
  for (const bad of [null, "", "../work", browserProfileId.toUpperCase(), "default "]) {
    await assert.rejects(service.launchApp(id, { browserProfileId: bad }), /profile/i);
  }
  assert.equal(launches.length, 0);
  const result = await service.launchApp(id);
  assert.equal(result.windowInstanceId, "shared-" + id);
  assert.equal(new URL(result.url).searchParams.has("browserProfileId"), false);
});
