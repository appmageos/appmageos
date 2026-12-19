// Every command declares what it does to the system. Workers lock and log by it;
// shortcuts accept only read and change steps and never a command that controls the Assistant.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { EFFECTS, EFFECT_KINDS, ASSISTANT_SELF, effectOf, targetOf } from "../src/server/ai/commands/effects.js";
import { grantMatches } from "../src/server/ai/commands/CommandRegistry.js";

const registry = createCommandRegistry();
const paths = [...registry.commands.keys()];

test("every command has an effect, and every effect entry names a real command", () => {
  const missing = paths.filter((p) => !EFFECTS[p]);
  const stale = Object.keys(EFFECTS).filter((p) => !registry.commands.has(p));
  assert.deepEqual(missing, [], `add these to commands/effects.js: ${missing.join(", ")}`);
  assert.deepEqual(stale, [], `these no longer exist: ${stale.join(", ")}`);
  for (const p of paths) assert.ok(EFFECT_KINDS.includes(effectOf(p, {})), p);
  for (const p of paths) assert.equal(registry.commands.get(p).effects, EFFECTS[p], `${p} carries its effects`);
});

test("an unknown command is treated as destructive (the safe default)", () => {
  assert.equal(effectOf("nope nothing"), "destructive");
});

test("effects follow the args where they matter", () => {
  assert.equal(effectOf("web fetch", { url: "https://x" }), "read");
  assert.equal(effectOf("web fetch", { url: "https://x", mode: "download" }), "change");
});

test("changes name what they touch", () => {
  assert.equal(targetOf("controls set", { type: "brightness", value: "40" }), "settings:control.brightness");
  assert.equal(targetOf("calendar update", { eventId: "e42" }), "calendar:event:e42");
  assert.equal(targetOf("files delete", { paths: ["/a", "/b"] }), "file:/a,file:/b");
  assert.equal(targetOf("controls status"), null);
});

test("the Assistant's own controls and the raw surfaces are listed, and each pattern matches", () => {
  for (const pattern of ASSISTANT_SELF) assert.ok(paths.some((p) => grantMatches(pattern, p)), `${pattern} matches no command`);
  for (const p of ["agent spawn", "agent triggers create", "voice end", "rpc call", "ui act", "secrets type", "admin run", "files grant"]) {
    assert.ok(ASSISTANT_SELF.some((pattern) => grantMatches(pattern, p)), `${p} must be walled off`);
  }
});

test("anything that leaves the machine or can't be undone is never 'change' or 'read'", () => {
  for (const p of ["chat send", "voip call", "calendar respond"]) assert.equal(effectOf(p), "outward", p);
  for (const p of ["files delete", "files write", "files edit", "shell run", "rpc call", "automate run", "calendar delete", "contacts delete"]) assert.equal(effectOf(p), "destructive", p);
});
