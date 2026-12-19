// 2026-12-11 test VM s08: every `measure` on "app:{{newApp}}" (the app the take built) recorded a plain beat with no rect,
// so the camera regions s08-app-hero/s08-app-form were never measured and build-cut stopped. An installed app's
// window (app-sdk ui-controller) refuses eval, the step the measure used. It measures with inspect there.
import test from "node:test";
import assert from "node:assert/strict";
import { measureElement } from "../src/bin/shot-runner.js";

const refused = { ok: false, results: [{ index: 0, action: "eval", ok: false, code: "OPERATION_NOT_SUPPORTED", error: "eval is not available in an installed app's window" }] };

test("an installed app's element is measured with inspect, with its page size", async () => {
  const sent = [];
  const call = async (method, params) => {
    sent.push(params.steps?.[0]?.action);
    if (params.steps[0].action === "eval") return refused;
    return { ok: true, results: [{ ok: true, value: { tag: "body", visible: true, rect: { x: 0, y: 0, width: 760, height: 768 }, viewport: { width: 760, height: 768 } } }] };
  };
  const m = await measureElement(call, "app:local.me.subscriptions-tracker", "body");
  assert.deepEqual(m, { rect: { x: 0, y: 0, width: 760, height: 768 }, viewport: { width: 760, height: 768 } });
  assert.deepEqual(sent, ["eval", "inspect"]);
});

test("a first-party page still measures with eval, and an element that is not there stays unmeasured", async () => {
  const call = async () => ({ ok: true, results: [{ ok: true, value: { rect: { x: 1, y: 2, width: 3, height: 4 }, viewport: { width: 10, height: 10 }, panel: null } }] });
  assert.deepEqual(await measureElement(call, "app:agent", "textarea"), { rect: { x: 1, y: 2, width: 3, height: 4 }, viewport: { width: 10, height: 10 } });
  const missing = async (_m, params) => (params.steps[0].action === "eval" ? refused : { ok: false, results: [{ ok: false, error: "No element matches form" }] });
  assert.equal(await measureElement(missing, "app:local.x", "form"), null);
});

import { markCursorTarget } from "../src/bin/shot-runner.js";

test("a click or type in an installed app's window is still marked for the cursor, measured with inspect", async () => {
  const marks = [];
  const call = async (method, params) => {
    if (method === "StudioRpc.captureMark") { marks.push(params); return { ok: true }; }
    if (params.steps[0].action === "eval") return refused;
    return { ok: true, results: [{ ok: true, value: { tag: "input", visible: true, rect: { x: 40, y: 220, width: 300, height: 36 }, viewport: { width: 760, height: 768 } } }] };
  };
  assert.equal(await markCursorTarget(call, "app:local.me.subscriptions-tracker", { action: "type", selector: "form input[name*=\"service\" i]", value: "Netflix", charDelayMs: 110 }), true);
  assert.deepEqual(marks, [{ kind: "cursor", label: "type form input[name*=\"service\" i]", data: { action: "type", surface: "app:local.me.subscriptions-tracker",
    rect: { x: 40, y: 220, width: 300, height: 36 }, viewport: { width: 760, height: 768 }, chars: 7, charDelayMs: 110 } }]);
});
