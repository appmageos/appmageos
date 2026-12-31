// "Keep these display settings?" on the desktop, for a change of the Assistant.
import test from "node:test";
import assert from "node:assert/strict";
import { DisplayKeepPrompt } from "../src/client/components/desktop/DisplayKeepPrompt.js";

function desk({ claimed = true } = {}) {
  const calls = [], shown = [];
  let hear;
  const prompt = new DisplayKeepPrompt({
    t: (key) => key,
    rpc: async (method, params) => { calls.push([method.split(".")[1], params]); return method.endsWith("claimDisplayQuestion") ? { claimed, seconds: 15 } : { ok: true }; },
    showDialog: (_type, message, options) => new Promise((resolve) => { shown.push({ message, ...options, resolve }); }),
  });
  prompt.attach({ on: (_event, handler) => { hear = handler; } });
  return { calls, shown, ask: async (requestId) => { hear({ requestId }); await settle(); }, answers: () => calls.filter(([method]) => method === "answerDisplayQuestion").map(([, params]) => params) };
}
const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

test("the person's own press, a countdown, and Revert under the keyboard", async () => {
  const d = desk();
  await d.ask("a");
  assert.equal(d.shown[0].humanOnly, true);
  assert.equal(d.shown[0].focusCancel, true);
  assert.deepEqual(d.shown[0].countdown, { seconds: 15, text: "Reverting in {seconds} seconds..." });
  d.shown[0].resolve("keep");
  await settle();
  assert.deepEqual(d.answers(), [{ requestId: "a", keep: true }]);
  for (const answer of ["revert", null]) {
    const other = desk();
    await other.ask("b");
    other.shown[0].resolve(answer);
    await settle();
    assert.deepEqual(other.answers(), [{ requestId: "b", keep: false }], String(answer));
  }
});

test("a second change while the question is open is asked anew, whatever the answer to the first", async () => {
  const d = desk();
  await d.ask("a");
  await d.ask("b");
  assert.equal(d.shown.length, 1, "one question at a time");
  d.shown[0].resolve("keep");
  await settle();
  assert.equal(d.shown.length, 2);
  assert.deepEqual(d.answers(), []);
  d.shown[1].resolve("keep");
  await settle();
  assert.deepEqual(d.answers(), [{ requestId: "b", keep: true }]);
});

test("another surface has it: nothing is shown and nothing answered", async () => {
  const d = desk({ claimed: false });
  await d.ask("a");
  assert.deepEqual([d.shown.length, d.answers()], [0, []]);
});
