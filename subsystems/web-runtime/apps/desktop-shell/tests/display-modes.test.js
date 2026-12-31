// The Super+P overlay: what it offers, what a choice does, and that a failure is said.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsDisplayModes } from "../src/client/components/overlays/OsDisplayModes.js";

const read = (p) => readFile(new URL(p, import.meta.url), "utf8");

function overlay(state, answers = {}) {
  const o = Object.create(OsDisplayModes.prototype);
  const calls = [];
  Object.assign(o, { state: null, busy: false, error: "", closed: 0 });
  Object.defineProperty(o, "log", { value: { warn() {} } });
  o.t = (s) => s; o.escape = (s) => String(s);
  o.close = () => { o.closed += 1; };
  o.element = { innerHTML: "", querySelector: () => null, contains: () => false };
  o.rpc = async (method, params) => { calls.push([method, params]); if (method === "OSConfigurationRpc.getDisplayMode") return state; const answer = answers[method]; if (answer instanceof Error) throw answer; return answer; };
  return { o, calls };
}
globalThis.document ||= { activeElement: null };
const both = { mode: "extend", modes: ["first", "mirror", "extend", "second"], laptop: true, lidClosed: false, presentation: false };

test("the four choices, the one in use marked", async () => {
  const { o } = overlay(both);
  await o.load();
  assert.deepEqual([...o.element.innerHTML.matchAll(/data-mode="(\w+)" aria-checked="(\w+)"/gu)].map((m) => m[1] + m[2]), ["firstfalse", "mirrorfalse", "extendtrue", "secondfalse"]);
  assert.doesNotMatch(o.element.innerHTML, /aria-disabled/u);
  assert.match(o.element.innerHTML, /Laptop screen only/u);
});

test("with one display it says so and still offers presentation mode; a closed lid leaves one choice", async () => {
  const one = overlay({ ...both, mode: null, modes: [] });
  await one.o.load();
  assert.match(one.o.element.innerHTML, /Connect another display/u);
  assert.equal([...one.o.element.innerHTML.matchAll(/aria-disabled/gu)].length, 4);
  const lid = overlay({ ...both, lidClosed: true });
  await lid.o.load();
  assert.deepEqual(["first", "mirror", "extend", "second"].map((m) => lid.o.offered(m)), [false, false, false, true]);
});

test("a choice closes the overlay; one that failed keeps it open and says so", async () => {
  const good = overlay(both, { "OSConfigurationRpc.setDisplayMode": { ok: true } });
  await good.o.choose("mirror");
  assert.deepEqual(good.calls, [["OSConfigurationRpc.setDisplayMode", { mode: "mirror" }]]);
  assert.equal(good.o.closed, 1);
  for (const answer of [{ ok: false, error: "x" }, new Error("refused")]) {
    const bad = overlay(both, { "OSConfigurationRpc.setDisplayMode": answer });
    await bad.o.choose("second");
    assert.equal(bad.o.closed, 0);
    assert.match(bad.o.element.innerHTML, /could not be changed/u);
  }
});

test("it is a registered overlay and a click inside its card keeps it open", async () => {
  const host = await read("../src/client/components/overlays/OsSystemOverlay.js");
  assert.match(host, /displays: \{ type: "OsDisplayModes"/u);
  assert.match(host, /\.odm-card,/u);
  assert.match(await read("../app.json"), /"os-display-modes"/u);
  assert.match(await read("../../system-ui-server/src/client/core/application-packages.generated.js"), /OsDisplayModes/u);
});
