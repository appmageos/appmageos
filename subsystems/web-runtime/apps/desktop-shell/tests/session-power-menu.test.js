// The lock screen's power button: it offers what the server says is allowed, asks once, and shows the server's refusal.
import test from "node:test";
import assert from "node:assert/strict";
import { SessionPowerMenu } from "../src/client/components/lock/SessionPowerMenu.js";

const element = () => ({ hidden: true, attributes: {}, parts: {}, setAttribute(name, value) { this.attributes[name] = value; }, focus() {}, querySelector(selector) { return (this.parts[selector] ||= element()); } });

function menu({ state = { canSuspend: true, lockScreenActions: true }, answer = { accepted: true } } = {}) {
  const calls = [], said = [];
  const power = new SessionPowerMenu({
    t: (text) => text, log: { warn() {} }, say: (text) => said.push(text), back() {},
    rpc: async (method, params) => {
      if (method === "DesktopSessionRpc.getSessionState") { if (!state) throw new Error("raw words"); return state; }
      calls.push([method, params]);
      if (!answer) throw new Error("raw words");
      return answer;
    },
  });
  Object.assign(power, { button: element(), menu: element(), question: element() });
  return { power, calls, said };
}
const offered = (power) => power.offered().map(({ action }) => action);

test("suspend asks nothing; the others ask once and tell the server that the lock screen asks", async () => {
  const { power, calls } = menu();
  await power.toggle(true);
  assert.deepEqual(offered(power), ["suspend", "logout", "reboot", "poweroff"]);
  power.choose("logout");
  assert.equal(power.question.hidden, false);
  assert.deepEqual(calls, []);
  await power.perform(power.asked);
  assert.deepEqual(calls, [["DesktopSessionRpc.requestAction", { action: "logout", atLockScreen: true }]]);
  power.choose("suspend");
  assert.equal(calls.length, 2);
});

test("the switch and a computer that can't suspend take their choices away; an unknown state offers nothing", async () => {
  const off = menu({ state: { canSuspend: true, lockScreenActions: false } });
  await off.power.toggle(true);
  assert.deepEqual(offered(off.power), ["suspend"]);
  off.power.choose("reboot");
  assert.deepEqual(off.calls, []);
  const unknown = menu({ state: null });
  await unknown.power.toggle(true);
  assert.equal(unknown.power.menu.hidden, true);
  assert.deepEqual(unknown.said, ["Unlock first to sign out, restart or shut down."]);
});

test("the refusal is the server's sentence, and no other error text is shown", async () => {
  const refused = menu({ answer: { accepted: false, code: "LOCKED_WITH_WORK", error: "The sentence." } });
  await refused.power.perform("reboot");
  const other = menu({ answer: { accepted: false, code: "SUSPEND_NOT_ALLOWED", error: "raw words" } });
  await other.power.perform("suspend");
  const broken = menu({ answer: null });
  await broken.power.perform("reboot");
  assert.deepEqual([refused.said, other.said, broken.said], [["The sentence."], ["That didn't work. Try again."], ["That didn't work. Try again."]]);
});
