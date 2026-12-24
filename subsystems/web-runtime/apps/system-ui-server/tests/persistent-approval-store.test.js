// A remembered yes covers what was named, not everything that begins with the same letters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PersistentApprovalStore } from "../src/server/ai/permissions/PersistentApprovalStore.js";

const answer = (rule, toolName, args) => Object.assign(new PersistentApprovalStore("/nonexistent"), { rules: [{ toolName, ...rule }] }).matches(toolName, args);

test("an allow rule reaches whole folders and services only", () => {
  const allow = (pattern) => ({ pattern, action: "allow" });
  assert.equal(answer(allow("/home/u/Notes/*"), "write_file", { path: "/home/u/Notes/a.md" }), "allow");
  assert.equal(answer(allow("/home/u/Notes*"), "write_file", { path: "/home/u/Notes-private/a.md" }), null);
  assert.equal(answer(allow("/home/u/a.md"), "write_file", { path: "/home/u/a.md" }), "allow");
  assert.equal(answer(allow("CalendarRpc.*"), "os_rpc_call", { method: "CalendarRpc.list" }), "allow");
  assert.equal(answer(allow("CalendarRpc.get*"), "os_rpc_call", { method: "CalendarRpc.getAndDelete" }), null);
  assert.equal(answer(allow('{"query":"weather*'), "web_search", { query: "weather and more" }), null);
  assert.equal(answer(allow("*"), "web_search", { query: "x" }), "allow");
});

test("a deny rule keeps its wide reach", () => {
  assert.equal(answer({ pattern: "/home/u/Notes*", action: "deny" }, "write_file", { path: "/home/u/Notes-private/a.md" }), "deny");
});
