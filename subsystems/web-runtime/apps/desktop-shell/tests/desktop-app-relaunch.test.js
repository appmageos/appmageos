import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopRoot } from "../src/client/components/desktop/OsDesktopRoot.js";

test("component relaunch never suppresses a native request using an old timed singleton key", async () => {
  const previous = globalThis.window;
  const calls = [];
  globalThis.window = { location: { port: "7070" }, webkit: { messageHandlers: { desktop: { postMessage: message => calls.push(JSON.parse(message)) } } } };
  const owner = Object.create(OsDesktopRoot.prototype);
  Object.defineProperty(owner, "log", { value: { info() {} } });
  const id = "singleton-org.appmage.Settings";
  try {
    await owner.openApp("org.appmage.Settings", "Settings", "OsSettingsShell", "gear", false, id, "http://localhost:7070/settings");
    await owner.openApp("org.appmage.Settings", "Settings", "OsSettingsShell", "gear", false, id, "http://localhost:7070/settings");
    assert.equal(calls.length, 2, "Native registry, not a stale five-second frontend cache, decides reuse/recreation");
    for (const call of calls) assert.equal(call.id, id);
  } finally { globalThis.window = previous; }
});
