import test from "node:test";
import assert from "node:assert/strict";
import { WebmClock } from "../src/client/WebmClock.js";

const bytes = hex => Buffer.from(hex.replace(/\s/gu, ""), "hex");
/** As WebKitGTK writes it: sizes of Segment and Cluster unknown, the cluster's time is the computer's clock. */
const file = (...times) => Buffer.concat([
  bytes("1a45dfa3 84 42868101"), bytes("18538067 01ffffffffffffff"), bytes("1549a966 87 2ad7b1 83 0f4240"),
  ...times.map(time => Buffer.concat([bytes("1f43b675 01ffffffffffffff"), bytes(`e7 84 ${time.toString(16).padStart(8, "0")}`), bytes("a3 88 81 0000 80 e7840102")]))
]);
const through = (input, step) => {
  const clock = new WebmClock(), out = [];
  for (let at = 0; at < input.length; at += step) out.push(Buffer.from(clock.push(new Uint8Array(input.subarray(at, at + step)))));
  return Buffer.concat([...out, Buffer.from(clock.end())]);
};

test("A recording starts at 0, whatever pieces it arrives in; the pictures themselves are not touched", () => {
  const input = file(40_671_576, 40_673_076, 40_676_576);
  for (let step = 1; step <= input.length; step += 1) assert.deepEqual(through(input, step), file(0, 1500, 5000), `in pieces of ${step}`);
});

test("What is not such a file passes through unchanged", () => {
  for (const input of [Buffer.from("no video at all, but long enough to look at"), Buffer.concat([bytes("1a45dfa3 84 42868101"), Buffer.from("and then something else entirely")]), Buffer.concat([file(5000), bytes("00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff")])]) {
    for (const step of [1, 5, input.length]) {
      const output = through(input, step);
      assert.equal(output.length, input.length);
      if (!input.includes(bytes("1f43b675"))) assert.deepEqual(output, input);
    }
  }
});
