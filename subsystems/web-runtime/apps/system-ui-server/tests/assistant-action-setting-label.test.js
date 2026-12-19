// 2026-12-10 showcase 06 (voice): the action strip read "Change ui font size to 1.2", the setting's
// key and raw value. A setting change now reads in the settings contract's own words: its label,
// the value's label or unit, and "bigger"/"smaller" for a step -- for every setting, none by name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantActionFrom } from "../src/server/helpers/assistant-actions.js";
import { loadSettingsSchema } from "../src/server/helpers/os-config/SettingsSchema.js";

const set = (group, key, value) => ({ callId: "c1", toolName: "os", phase: "started", args: { cmd: `do setting:${group}.${key}`, args: { value } } });

test("a setting change reads in the setting's own words", async () => {
  const schema = await loadSettingsSchema();
  const label = (group, key, value) => assistantActionFrom(set(group, key, value), { schema }).label;
  assert.equal(label("appearance", "uiFontSize", "+2"), "Make interface text bigger");
  assert.equal(label("appearance", "terminalFontSize", "-1"), "Make terminal text smaller");
  assert.equal(label("appearance", "uiFontSize", 18), "Interface text size: 18 px");
  assert.equal(label("appearance", "solidify", 60), "Solid windows: 60%");
  assert.equal(label("accessibility", "magnifierZoom", 4), "How much the magnifier zooms in: 4×");
  assert.equal(label("accessibility", "colorFilter", "grayscale"), "Colour filter for the whole screen: black and white");
});

test("every setting in the contract gets a plain line: no key words, no raw numbers without a unit", async () => {
  const schema = await loadSettingsSchema();
  for (const [group, { settings }] of Object.entries(schema.groups)) {
    for (const [key, spec] of Object.entries(settings)) {
      const value = spec.type === "boolean" ? true : spec.type === "integer" ? spec.min : spec.type === "enum" ? spec.values[0] : spec.type === "color" ? "#22c55e" : "Inter";
      const line = assistantActionFrom(set(group, key, value), { schema }).label;
      assert.ok(!line.includes("(") && !/^Change /u.test(line), `${group}.${key}: ${line}`);
      if (spec.type === "integer") assert.ok(spec.unit !== undefined, `${group}.${key} declares its unit ("" for a plain count)`);
    }
  }
});

test("the agent service shows a setting change on the desktop in plain words", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const sent = [];
  const self = Object.create(AIAgentService.prototype);
  self.log = { warn() {}, info() {} };
  self.appServer = { io: { emit: (event, payload) => sent.push([event, payload]) }, getService: async () => null };
  self._showAction("t1", { callId: "c1", toolName: "os_rpc_call", phase: "started", args: { method: "OSConfigurationRpc.setSetting", params: { group: "appearance", key: "uiFontSize", value: "+2" } } });
  await self._actionSchema;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(sent.map(([, p]) => p.label), ["Make interface text bigger"]);
});
