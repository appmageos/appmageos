// Date & Time: automatic network time is the computer's, changed by an administrator; the switch shows what the computer does.
import test from "node:test";
import assert from "node:assert/strict";
import { AutomaticTimeSwitch } from "../src/client/components/panels/AutomaticTimeSwitch.js";

function setUp({ ntp = true, answer, approves = true } = {}) {
  const calls = [], said = [];
  const box = { checked: ntp, disabled: false, addEventListener: (_type, listener) => { box.changed = listener; } };
  const shell = { settings: { ntp }, elevationToken: "t", t: (text) => text, showStatus: (text, kind) => said.push([text, kind]),
    ensureElevated: async () => { if (!approves) throw new Error("raw"); return "t"; }, rpc: async (...call) => { calls.push(call); const next = Array.isArray(answer) ? answer.shift() : answer; if (next instanceof Error) throw next; return next; } };
  const drawn = [];
  const control = new AutomaticTimeSwitch({ shell, panel: { log: { warn() {} }, clockByHand: { draw: () => drawn.push(shell.settings.ntp) } } });
  control.attach(box);
  return { control, shell, box, calls, said, drawn };
}

test("an administrator turns it off, and the clock by hand appears", async () => {
  const { control, shell, box, calls, said, drawn } = setUp({ answer: { ok: true, automatic: false } });
  box.checked = false;
  assert.equal(await control.change(false), true);
  assert.deepEqual(calls, [["SystemRpc.setAutomaticTime", { enabled: false }, { elevationToken: "t" }]]);
  assert.deepEqual([shell.settings.ntp, box.checked, box.disabled, drawn, said], [false, false, false, [false], [["Saved", "success"]]]);
});

test("a refusal or a failure is said, and the switch shows what the computer does", async () => {
  const cases = [
    [{ approves: false }, "Only an administrator can change automatic network time.", "t"],
    [{ answer: { ok: false, code: "ADMIN_REQUIRED", error: "raw" } }, "Only an administrator can change automatic network time.", null],
    [{ answer: { ok: false, code: "AUTOMATIC_TIME_FAILED", error: "raw", automatic: true } }, "Automatic network time could not be changed. Try again.", "t"],
    [{ answer: new Error("raw") }, "Automatic network time could not be changed. Try again.", "t"],
  ];
  for (const [options, text, token] of cases) {
    const { control, shell, box, said } = setUp(options);
    box.checked = false;
    assert.equal(await control.change(false), false);
    assert.deepEqual([shell.settings.ntp, box.checked, box.disabled, said, shell.elevationToken], [true, true, false, [[text, "error"]], token]);
  }
});

test("an approval that ended a moment ago is asked for again, once", async () => {
  const ended = { ok: false, code: "ADMIN_REQUIRED", automatic: true };
  const { control, shell, box, calls, said } = setUp({ answer: [ended, { ok: true, automatic: false }] });
  let asked = 0; shell.ensureElevated = async () => { if (!shell.elevationToken) { asked += 1; shell.elevationToken = "new"; } return shell.elevationToken; };
  assert.equal(await control.change(false), true);
  assert.deepEqual([asked, calls.map((call) => call[2].elevationToken), box.checked, said], [1, ["t", "new"], false, [["Saved", "success"]]]);
  const never = setUp({ answer: ended });
  assert.equal(await never.control.change(false), false);
  assert.equal(never.calls.length, 2, "not for ever");
});
