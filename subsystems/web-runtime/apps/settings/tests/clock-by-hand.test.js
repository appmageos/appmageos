// Date & Time: the clock by hand, only while automatic network time is off.
import test from "node:test";
import assert from "node:assert/strict";
import { ClockByHandSection } from "../src/client/components/panels/ClockByHandSection.js";

function setUp({ ntp = false, answer = { ok: true }, approves = true } = {}) {
  const calls = [], said = [], fields = { "#clock-date": { value: "2026-12-23" }, "#clock-time": { value: "14:05", style: {}, setAttribute() {}, addEventListener() {} } };
  const shell = { settings: { ntp, timezone: "Asia/Tokyo" }, elevationToken: "t", t: (text) => text, showStatus: (text, kind) => said.push([text, kind]),
    ensureElevated: async () => { if (!approves) throw new Error("raw"); return "t"; }, rpc: async (...call) => { if (call[0] === "OSConfigurationRpc.getSettings") return { use24h: false }; calls.push(call); return answer; } };
  const section = new ClockByHandSection({ shell, panel: { log: { warn() {} } } });
  const host = { innerHTML: "", hidden: true, addEventListener() {}, querySelector: (selector) => fields[selector] };
  section.attach(host);
  return { section, shell, host, calls, said, fields };
}

test("offered only while automatic time is off, with the computer's own time filled in", () => {
  const on = setUp({ ntp: true });
  assert.deepEqual([on.host.hidden, on.host.innerHTML], [true, ""]);
  on.shell.settings.ntp = false; on.section.draw();
  assert.equal(on.host.hidden, false);
  assert.match(on.host.innerHTML, /id="clock-date"[^>]*value="\d{4}-\d{2}-\d{2}"/u);
  assert.deepEqual(ClockByHandSection.now("Asia/Tokyo", new Date(Date.UTC(2026, 11, 23, 20, 5))), ["2026-12-24", "05:05"]);
});

test("it is set with the administrator's approval, which then ends", async () => {
  const { section, shell, calls, said } = setUp();
  assert.equal(await section.set(), true);
  assert.deepEqual(calls, [["SystemRpc.setClock", { date: "2026-12-23", time: "14:05" }, { elevationToken: "t" }]]);
  assert.equal(shell.elevationToken, null);
  assert.equal(said[0][1], "success");
});

test("a refusal or a failure is said, never a success", async () => {
  const no = setUp({ approves: false });
  assert.equal(await no.section.set(), false);
  assert.deepEqual([no.calls.length, no.said], [0, [["Setting the clock needs an administrator of this computer.", "error"]]]);
  for (const [answer, text] of [[{ ok: false, code: "CLOCK_AUTOMATIC" }, /automatic/u], [{ ok: false, code: "CLOCK_FAILED", error: "raw" }, /could not be set/u]]) {
    const { section, said } = setUp({ answer });
    assert.equal(await section.set(), false);
    assert.match(said[0][0], text);
  }
  // Root1 has ended the approval, or may have: the next try asks for the password instead of being refused once more.
  for (const [answer, token] of [[null, null], [{ ok: false, code: "CLOCK_FAILED" }, null], [{ ok: false, code: "CLOCK_AUTOMATIC" }, "t"]]) {
    const { section, shell } = setUp({ answer });
    assert.equal(await section.set(), false);
    assert.equal(shell.elevationToken, token, JSON.stringify(answer));
  }
  const typed = setUp(); typed.fields["#clock-time"].value = "930 pm"; await typed.section.set();
  assert.equal(typed.calls[0][1].time, "21:30", "a time typed as digits is that time");
  const empty = setUp(); empty.fields["#clock-time"].value = "";
  assert.deepEqual([await empty.section.set(), empty.calls.length], [false, 0]);
});
