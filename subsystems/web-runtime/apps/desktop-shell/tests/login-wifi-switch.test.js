// The Wi-Fi switch on the sign-in screen (project/docs/user/desktop/lock-screen-and-session.md): a press that fails is said in words.
import test from "node:test";
import assert from "node:assert/strict";
import { OsLoginShell } from "../src/client/components/login/OsLoginShell.js";

function login(rpc) {
  const it = Object.create(OsLoginShell.prototype);
  Object.defineProperties(it, { log: { value: { warn() {} } }, rpc: { value: rpc }, t: { value: (text) => text } });
  return { it, toggle: { disabled: false, classList: { contains: () => false } }, list: { textContent: "Loading…" } };
}

test("a Wi-Fi switch that fails says so without the system's words, and can be pressed again", async () => {
  const { it, toggle, list } = login(async () => { throw new Error("Wireless adapter not available."); });
  await it.switchWifi(toggle, list, () => assert.fail("nothing to list"));
  assert.equal(list.textContent, "That didn't work. Try again.");
  assert.equal(toggle.disabled, false);
});

test("a Wi-Fi switch that works lists the networks, and a second press waits for the first", async () => {
  const asked = [], { it, toggle, list } = login(async (...call) => { asked.push(call); assert.equal(toggle.disabled, true); });
  let listed = 0;
  await it.switchWifi(toggle, list, async () => { listed++; });
  assert.deepEqual([asked, listed, toggle.disabled], [[["SystemRpc.setWifiPower", { enabled: true }]], 1, false]);
});
