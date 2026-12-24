import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { followLockKeys, refusePaste } from "../src/client/LockKeys.js";

function page() {
  let time = 10_000;
  const target = new EventTarget(), input = { disabled: false, focused: 0, focus() { this.focused++; } };
  followLockKeys(target, input, { now: () => time });
  const send = (type, code, key, from = input, more = {}) => {
    const event = new Event(type, { cancelable: true });
    Object.defineProperties(event, { target: { value: from }, code: { value: code }, key: { value: key }, ...Object.fromEntries(Object.entries(more).map(([name, value]) => [name, { value }])) });
    target.dispatchEvent(event);
    return event.defaultPrevented ? "blocked" : "typed";
  };
  return { input, send, wait: (ms) => { time += ms; } };
}

test("Super and a key type nothing, as our WebKit reports them", () => {
  const { send } = page();
  send("keydown", "OSLeft", "Super");
  assert.equal(send("keydown", "KeyL", "l", undefined, { metaKey: false }), "blocked");
  send("keyup", "OSLeft", "Super");
  assert.equal(send("keydown", "KeyL", "l"), "typed");
});

test("a release of Super that never arrives does not take the keys away", () => {
  const { send, wait } = page();
  send("keydown", "OSLeft", "Super");
  wait(2_001);
  assert.equal(send("keydown", "KeyA", "a"), "typed");
});

test("text typed on the button goes into the field; Space, Enter and Tab stay with the button", () => {
  const { input, send } = page(), button = {};
  for (const [code, key] of [["Space", " "], ["Enter", "Enter"], ["Tab", "Tab"]]) send("keydown", code, key, button);
  assert.equal(input.focused, 0);
  assert.equal(send("keydown", "KeyA", "a", button), "typed");
  assert.equal(input.focused, 1);
  input.disabled = true; // a password is being checked
  send("keydown", "KeyA", "a", button);
  assert.equal(input.focused, 1);
});

test("nothing is pasted or dropped on the lock page, and typing still works", () => {
  const target = new EventTarget();
  const stop = refusePaste(target);
  const send = (type, more = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), more);
    target.dispatchEvent(event);
    return event.defaultPrevented ? "refused" : "allowed";
  };
  for (const type of ["paste", "drop"]) assert.equal(send(type), "refused", type);
  for (const inputType of ["insertFromPaste", "insertFromDrop"]) assert.equal(send("beforeinput", { inputType }), "refused", inputType);
  // Keyboard layouts, dead keys and the on-screen keyboard.
  for (const inputType of ["insertText", "insertCompositionText", "insertFromComposition", "deleteContentBackward"]) assert.equal(send("beforeinput", { inputType }), "allowed", inputType);
  stop();
  assert.equal(send("paste"), "allowed");
});

test("the lock page follows its keys and lets go of them", async () => {
  const source = await readFile(new URL("../src/client/components/lock/OsLockScreen.js", import.meta.url), "utf8");
  assert.match(source, /followLockKeys\(document, passwordInput\)/u);
  assert.match(source, /_stopKeys\?\.\(\)/u);
  assert.doesNotMatch(source, /metaKey/u);
  assert.match(source, /this\._stopPaste = refusePaste\(document\);/u);
  assert.match(source, /destroy\(\) \{[\s\S]*?this\._stopPaste\?\.\(\);/u);
});
