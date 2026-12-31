// The account step with a keyboard that has no a-z: it starts with the Latin layout, and says how to change it.
import test from "node:test";
import assert from "node:assert/strict";
import { MiniDocument } from "./helpers/mini-dom.js";
import { AccountKeyboard } from "../src/client/components/AccountKeyboard.js";

async function step(t, layouts) {
  const saved = { document: globalThis.document, window: globalThis.window };
  globalThis.document = new MiniDocument();
  globalThis.window = new EventTarget();
  t.after(() => Object.assign(globalThis, saved));
  let index = 0, release;
  const calls = [];
  const rpc = async (method, params) => {
    calls.push(method.split(".")[1]);
    if (method.endsWith("getKeyboardState")) return { layouts, switchKey: layouts.length > 1 ? "super-space" : "" };
    if (params.latin) index = layouts.findIndex((entry) => entry.latin);
    return { layouts, index };
  };
  const app = { appClient: { events: null, rpcClient: { call: rpc } }, rpc, log: { warn() {} }, keyboardApplied: new Promise((done) => { release = done; }),
    t: (key, values) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => values[name]) };
  const host = document.createElement("div");
  host.hidden = true;
  const keyboard = new AccountKeyboard(app);
  keyboard.attach(host);
  const settle = () => new Promise((done) => setTimeout(done, 10));
  await settle();
  return { keyboard, host, calls, settle, release, active: () => index, choose: (next) => { index = next; } };
}
const ARABIC = { name: "Arabic", short: "ar", latin: false }, ENGLISH = { name: "English (US)", short: "en", latin: true };

test("the user name can be typed: a-z is active on entry, once the picked keyboard is applied", async (t) => {
  const { keyboard, host, calls, settle, release, active, choose } = await step(t, [ARABIC, ENGLISH]);
  assert.equal(calls.includes("switchKeyboardLayout"), false, "not before the picked keyboard is there: that would undo it");
  release(); await settle();
  assert.equal(active(), 1);
  assert.equal(host.hidden, false);
  assert.equal(keyboard.words.textContent, "You are typing with English (US). Press Super + Space or click the button to change the keyboard.");
  choose(0);
  keyboard.attach(host); await settle();
  assert.equal(active(), 0, "a redraw of the page does not change what the person switched to");
  assert.match(keyboard.words.textContent, /Arabic\. The username and computer name need the letters a to z\./u);
  keyboard.leave();
  keyboard.attach(host); await settle();
  assert.equal(active(), 1, "coming back starts with a-z again");
});

test("with one keyboard nothing shows and nothing changes", async (t) => {
  const { host, calls, settle, release } = await step(t, [ENGLISH]);
  release(); await settle();
  assert.equal(host.hidden, true);
  assert.equal(calls.includes("switchKeyboardLayout"), false);
});
