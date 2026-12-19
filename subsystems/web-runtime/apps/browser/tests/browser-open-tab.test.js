// "open a new browser tab" opened a whole new Browser window with one tab.
import { test, expect } from "bun:test";
import OsBrowserRpc from "../src/server/rpc/OsBrowserRpc.js.transpiled.mjs";

function rpcWith(launches) {
  const self = Object.create(OsBrowserRpc.prototype);
  self.appServer = { getService: async (name) => name === "DesktopAppRegistryService"
    ? { launchApp: async (id, options) => { launches.push({ id, ...options }); return { success: true, windowInstanceId: "shared-org.appmage.Browser" }; } }
    : {} };
  return self;
}

test("a new tab goes to the open Browser; only a private tab gets its own window", async () => {
  const launches = [];
  const rpc = rpcWith(launches);
  await rpc.openTab({ url: "https://example.com/", privateMode: false }, {});
  await rpc.openTab({ url: "https://example.com/", privateMode: true }, {});
  expect(launches.map((l) => [l.url, l.startupIntent, l.incognito])).toEqual([
    ["https://example.com/", "default", false], ["https://example.com/", "new", true]]);
});
