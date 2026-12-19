// A dev machine enrolled with a self-hosted portal got its agent-manager and Supernet URLs rewritten
// from localhost to 10.0.2.2 -- the QEMU host address -- so real hardware (a test laptop, enrolling with
// a portal on the LAN) was handed an address that does not exist there (2026-12-04). Loopback
// addresses now become the host of the portal the machine actually reached.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

process.env.NODE_ENV = "development";
const { reachableFromHere } = await import("../src/server/services/portalUrlDefaults.js");

test("loopback URLs from a dev portal point at the portal's own host", () => {
  assert.equal(reachableFromHere("ws://localhost:4036/agent", "http://192.168.1.49:4035"), "ws://192.168.1.49:4036/agent");
  assert.equal(reachableFromHere("http://127.0.0.1:33073", "http://192.168.1.49:4035/"), "http://192.168.1.49:33073");
  // Inside a QEMU VM the portal is reached at 10.0.2.2, as before.
  assert.equal(reachableFromHere("ws://localhost:4036", "http://10.0.2.2:4035"), "ws://10.0.2.2:4036");
  // No usable portal host: the VM default.
  assert.equal(reachableFromHere("ws://localhost:4036", "not a url"), "ws://10.0.2.2:4036");
  assert.equal(reachableFromHere("wss://agents.example.com", "http://192.168.1.49:4035"), "wss://agents.example.com");
  assert.equal(reachableFromHere(null, "http://192.168.1.49:4035"), null);
});

test("OSSupernet no longer hardcodes the QEMU host address", async () => {
  const src = await fs.readFile(new URL("../src/server/services/OSSupernet.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /'10\.0\.2\.2'/u);
});

// The quick menu said "Control channel: Offline, Remote access: Disabled" while the user was
// connected through it (2026-12-04): the machine agent's link changes were never announced, so the
// desktop kept the value it fetched during a brief drop. A change is now pushed when it happens.
test("a change in the machine agent's link is pushed to the desktop", async () => {
  const { default: OSSupernet } = await import("../src/server/services/OSSupernet.js");
  const emitted = [];
  const svc = Object.create(OSSupernet.prototype);
  svc.appServer = { io: { emit: (name, payload) => emitted.push([name, payload]) } };
  svc.log = { info() {}, warn() {}, debug() {} };
  let linked = false;
  svc._isAgentConnected = async () => linked;
  svc.getStatus = async () => ({ agentConnected: linked, remoteAccessEnabled: linked });
  await svc._checkAgentLink();          // first look: remembers, nothing to announce
  assert.equal(emitted.length, 0);
  linked = true;
  await svc._checkAgentLink();
  assert.deepEqual(emitted, [["pro-status-changed", { agentConnected: true, remoteAccessEnabled: true }]]);
  await svc._checkAgentLink();          // unchanged: quiet
  assert.equal(emitted.length, 1);
});
