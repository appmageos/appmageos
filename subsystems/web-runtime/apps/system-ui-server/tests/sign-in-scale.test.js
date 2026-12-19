// What is sent for the sign-in screen after Keep (project/docs/architecture/specs/sign-in-screen-scale.md).
import test from "node:test";
import assert from "node:assert/strict";
import { keptScreens, rememberSignInScale } from "../src/server/helpers/sign-in-scale.js";

const DISPLAYS = [
  { name: "eDP-1", enabled: true, scale: 1.5 }, { name: "HDMI-A-1", enabled: false, scale: 2 },
  { name: "DP-1", enabled: true, scale: 1.3 }, { name: "DP-2", enabled: true, scale: 1 }
];

test("only screens that are on, with a step Settings offers", () => {
  assert.deepEqual(keptScreens(DISPLAYS), [{ output: "eDP-1", scale: 1.5 }, { output: "DP-2", scale: 1 }]);
  assert.deepEqual(keptScreens(null), []);
  assert.equal(keptScreens(Array.from({ length: 12 }, (_, i) => ({ name: `DP-${i}`, enabled: true, scale: 1 }))).length, 8, "Root1's limit");
});

test("one request through the session agent: connectors and scales, no identity, no path", async () => {
  const calls = [];
  const root1 = { run: async args => { calls.push(args); return { ok: true, saved: ["eDP-1", "DP-2"] }; } };
  assert.deepEqual(await rememberSignInScale({ displays: DISPLAYS, root1 }), { ok: true, saved: ["eDP-1", "DP-2"] });
  assert.deepEqual(calls, [["sign-in-scale-set", '{"screens":[{"output":"eDP-1","scale":1.5},{"output":"DP-2","scale":1}]}']]);
  assert.deepEqual(await rememberSignInScale({ displays: [], root1 }), { ok: false, code: "NO_SCREENS" });
  assert.equal(calls.length, 1, "nothing to say, nothing asked");
});

test("a refusal is logged and never thrown: the kept display change stands", async () => {
  const warnings = [];
  const root1 = { run: async () => { throw new Error("Only someone using this computer's own screen can change this."); } };
  assert.deepEqual(await rememberSignInScale({ displays: DISPLAYS, root1, log: { warn: name => warnings.push(name) } }), { ok: false, code: "NOT_SAVED" });
  assert.deepEqual(warnings, ["display.sign-in-scale.not-saved"]);
});
