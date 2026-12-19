// Run 27: "is the media app installed?" read the same truncated outline four times and
// gave up; "switch to power saver mode" was refused five times for the wording of the value.
import test from "node:test";
import assert from "node:assert/strict";
import { CommandRegistry, compactPage } from "../src/server/ai/commands/CommandRegistry.js";
import { resolveDirect } from "../src/server/ai/tools/DirectTools.js";
import { controlValue } from "../src/server/ai/commands/cli/controls.js";

const apps = Array.from({ length: 28 }, (_, i) => ({ id: `org.appmage.App${i}`, name: `App ${i}`, icon: "x".repeat(600), category: "Utility", keywords: ["a", "b"] }));

test("reading a stored list with no view gives each item's main fields, not the outline again", () => {
  const registry = new CommandRegistry({ packs: [] });
  const first = registry.shape({ ok: true, result: apps }, {}, { threadId: "t" });
  assert.equal(first.truncated, true);
  const page = registry.readRef(first.ref, {}, { threadId: "t" });
  assert.equal(page.total, 28);
  assert.deepEqual(page.items[3], { id: "org.appmage.App3", name: "App 3" });
  assert.equal(compactPage({ hello: "world" }), null);
});

test("a view written inside args shapes the result instead of going to the RPC", async () => {
  const commands = { resolve: async (call) => ({ ops: [{ tool: "os_rpc_call", args: { method: "X.list", params: call.args } }], command: "do" }) };
  const out = await resolveDirect("os", { cmd: "do rpc:X.list", args: { search: "media", view: { search: "media", limit: 5 } } }, { commands });
  assert.deepEqual(out.view, { search: "media", limit: 5 });
  assert.deepEqual(out.ops[0].args.params, { search: "media" });
});

test("power modes accept the words people use", () => {
  for (const said of ["power saver", "power-saver", "battery saver", "low power", "Power_Saver", "power saver mode"]) assert.equal(controlValue("powerMode", said), "power-saver", said);
  assert.equal(controlValue("powerMode", "high performance"), "performance");
  assert.equal(controlValue("powerMode", "normal"), "balanced");
  assert.equal(controlValue("powerMode", "turbo-nonsense"), undefined);
});

test("next and previous workspace are counted from the current one", async () => {
  const { workspaceTarget } = await import("../src/server/desktop/WindowActions.js");
  const ws = [{}, { current: true }, {}];
  assert.deepEqual(workspaceTarget(ws, { direction: "next" }), { ok: true, index: 3 });
  assert.deepEqual(workspaceTarget(ws, { direction: "previous" }), { ok: true, index: 1 });
  assert.equal(workspaceTarget([{ current: true }], { direction: "next" }).code, "NO_SUCH_WORKSPACE");
  assert.deepEqual(workspaceTarget(ws, { index: 2 }), { ok: true, index: 2 });
  assert.equal(workspaceTarget(ws, { index: 5 }).ok, false);
});
