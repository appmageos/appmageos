// Voice turns sent about 20,000 uncached tokens per model call (2026-12-04) and no log said
// which part; promptShape measures each call: characters per role, tool schemas, largest tools.
import test from "node:test";
import assert from "node:assert/strict";
import { promptShape } from "../src/server/ai/tools/AgentToolLoop.js";

test("promptShape measures roles, tool schemas and the largest tools", () => {
  const tools = [
    { type: "function", function: { name: "small", description: "x", parameters: {} } },
    { type: "function", function: { name: "big", description: "y".repeat(400), parameters: {} } },
  ];
  const shape = promptShape([
    { role: "system", content: "s".repeat(100) },
    { role: "user", content: "hello" },
    { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "small", arguments: "{}" } }] },
  ], tools);
  assert.equal(shape.messages, 3);
  assert.equal(shape.byRole.system.chars, 100);
  assert.equal(shape.byRole.user.count, 1);
  assert.ok(shape.byRole.assistant.chars > 0, "tool calls count toward the assistant");
  assert.equal(shape.tools, 2);
  assert.match(shape.largestTools[0], /^big:/);
  assert.equal(shape.approxTokens, Math.round((100 + 5 + shape.byRole.assistant.chars + shape.toolChars) / 4));
});
