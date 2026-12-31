// Night light on the Display page: warmth, times and the sunset, saved by the section itself.
import test from "node:test";
import assert from "node:assert/strict";
import { NightLightSection } from "../src/client/components/panels/NightLightSection.js";

const PLACE = { latitude: 38.7, longitude: -9.1, location: "Lisbon <b>" };
async function setUp(state, answer = { ok: true }) {
  const calls = [], said = [], listeners = {};
  const shell = {
    t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, name) => values[name]),
    showStatus: (text, kind) => said.push([text, kind]),
    rpc: async (method, params) => { if (method === "SystemRpc.getNightLight") return { ok: true, ...state }; calls.push([method, params]); return answer; },
  };
  const section = new NightLightSection({ shell, panel: { log: { warn() {} } } });
  await section.load();
  const host = { innerHTML: "", addEventListener: (type, fn) => { listeners[type] = fn; }, querySelector: () => null };
  section.attach(host);
  const change = async (target) => { let stopped = false; listeners.change({ target, stopPropagation() { stopped = true; } }); await new Promise((done) => setImmediate(done)); return stopped; };
  return { host, calls, said, change };
}
const STATE = { on: true, warmth: 4000, schedule: "always", from: "20:00", until: "07:00", place: null };

test("without a known place the sunset is not offered, and the page says where to choose one", async () => {
  const { host } = await setUp(STATE);
  assert.doesNotMatch(host.innerHTML, /value="sun"|type="time"/u);
  assert.match(host.innerHTML, /choose your place in the Clock &amp; Weather widget/u);
  const known = await setUp({ ...STATE, place: PLACE, schedule: "times" });
  assert.match(known.host.innerHTML, /value="sun" >From sunset to sunrise in Lisbon &lt;b&gt;</u);
  assert.match(known.host.innerHTML, /id="night-light-from" value="20:00"/u);
});

test("each change is saved once by itself and never reaches the monitors' Keep question", async () => {
  const { change, calls, said } = await setUp(STATE);
  assert.equal(await change({ id: "night-light-warmth", value: "5500" }), true);
  await change({ id: "night-light-schedule", value: "times" });
  await change({ id: "night-light-from", value: "21:00" });
  await change({ id: "night-light-until", value: "" });
  await change({ id: "night-light-until", value: "630" }); // typed as digits
  await change({ id: "night-light-on", checked: false });
  assert.deepEqual(calls, [
    ["SystemRpc.setNightLight", { warmth: 2500 }],
    ["SystemRpc.setNightLight", { schedule: "times" }],
    ["SystemRpc.setNightLight", { schedule: "times", from: "21:00" }],
    ["SystemRpc.setNightLight", { schedule: "times", until: "06:30" }],
    ["SystemRpc.setSystemControl", { type: "nightLight", value: false }],
  ]);
  assert.deepEqual(said[0], ["Saved", "success"]);
  await change({ id: "night-light-from", value: "soon" });
  assert.deepEqual(said.at(-1), ["Enter a time, for example 9:30.", "error"]);
});

test("a refused change says why", async () => {
  const { change, said } = await setUp(STATE, { ok: false, code: "NIGHT_LIGHT_TIMES", error: "raw" });
  await change({ id: "night-light-from", value: "03:00" });
  assert.deepEqual(said, [["The warm time has to run past midnight: start in the evening and end in the morning.", "error"]]);
  const failed = await setUp(STATE, false);
  await failed.change({ id: "night-light-on", checked: true });
  assert.equal(failed.said[0][0], "Night light could not be changed. Try again.");
});
