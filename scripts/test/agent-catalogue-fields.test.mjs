// TASK-640: the catalogue reads intents and checks from @rpcMethod text. Found 2026-12-05: an
// apostrophe inside a double-quoted intent ("what's on my clipboard") cut every intent of
// ClipboardRpc.read into ", " fragments, so the command could not be found by what people say.
import test from "node:test";
import assert from "node:assert/strict";
import { catalogueFields } from "../lib/agent-catalogue.mjs";

test("intents and checks are whole quoted strings, whatever quotes they contain", () => {
  const f = catalogueFields(`{ risk: "read", check: "ClipboardRpc.read", intents: ["what's on my clipboard", 'the "big" one', "a]b", "say \\"hi\\""], everyday: true }`);
  assert.deepEqual(f.intents, ["what's on my clipboard", 'the "big" one', "a]b", 'say "hi"']);
  assert.equal(f.check, "ClipboardRpc.read");
  assert.equal(f.everyday, true);
  assert.deepEqual(catalogueFields(`{ intents: ["side by side", "split"] }`).intents, ["side by side", "split"]);
  assert.deepEqual(catalogueFields(`{ description: "x" }`), {});
});
