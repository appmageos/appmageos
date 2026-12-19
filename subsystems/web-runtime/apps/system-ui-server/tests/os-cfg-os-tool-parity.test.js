// Rule (AGENTS.md, 2026-12-11): os-cfg and the Assistant's os tool never diverge. Every
// agent-usable os-cfg command is the same command in the in-process os tool, built from one
// definition (src/server/ai/commands/cli/CliGroup.js). This compares the catalogue's os-cfg
// commands (sources.cli, generated from os-cfg itself) with the os tool's commands, both ways and
// input by input. There is no list of allowed gaps: a command on one side says so in its own spec
// (surface and reason), and any other difference fails here.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/index.js";
import { parityGaps } from "./helpers/os-tool-parity.js";

test("os-cfg and the os tool do not drift apart", async () => {
  const gaps = await parityGaps({ cli: await agentSource("cli"), registry: createCommandRegistry() });
  assert.deepEqual(gaps.misdeclared, [], "a command declared one-sided is on both sides");
  assert.deepEqual([
    ...gaps.osCfgOnly.map((p) => `os-cfg ${p} has no os tool command (define it once in commands/cli/, or declare it cli-only with a reason)`),
    ...gaps.osOnly.map((p) => `os ${p} has no os-cfg command (define it once in commands/cli/, or declare it assistant-only with a reason)`),
    ...Object.entries(gaps.inputs).flatMap(([p, diff]) => diff.map((d) => `${p}: ${d}`)),
  ], [], "os-cfg / os tool drift");
});

test("every shared os-cfg group command runs in the os tool with the same words", async () => {
  const registry = createCommandRegistry();
  for (const group of CLI_GROUPS) {
    for (const [name, spec] of Object.entries(group.commands)) {
      const path = name ? `${group.namespace} ${name}` : group.namespace;
      assert.equal(registry.commands.has(path), spec.surface !== "cli-only", path);
    }
  }
  // The Studio guide's own lines, typed into the os tool (2026-12-11 default VM: UNKNOWN_COMMAND).
  const out = await registry.resolve({ cmd: 'studio narrate app-launch --id n1 --text "Meet Subscriptions." --style "Warm narrator"' }, {});
  assert.equal(out.ops?.[0]?.args?.method, "StudioRpc.generateNarration");
  // The Assistant signs its own changes (actor), never a name the model picks.
  assert.deepEqual(out.ops[0].args.params, { project: "app-launch", id: "n1", text: "Meet Subscriptions.", style: "Warm narrator", actor: "assistant:assistant" });
  const imported = await registry.resolve({ cmd: "studio import app-launch ~/Videos/Launch/logo.png --id logo --license own" }, {});
  assert.equal(imported.ops[0].args.method, "StudioRpc.assetsImport");
  assert.ok(path.isAbsolute(imported.ops[0].args.params.file) && imported.ops[0].args.params.file.endsWith("/Videos/Launch/logo.png"));
  assert.deepEqual(imported.ops[0].args.params.license, { id: "own" });
  const refused = await registry.resolve({ cmd: "studio captions app-launch" }, {});
  assert.equal(refused.result?.ok, false);
  assert.match(refused.result.error, /--style/u);
});

test("text and background grants expose the shared App Center and Box commands", async () => {
  const { PROFILES } = await import("../src/server/ai/tools/AgentProfiles.js");
  const registry = createCommandRegistry();
  for (const path of registry.commands.keys()) {
    if (!path.startsWith("app ") && !path.startsWith("machines box ")) continue;
    for (const profile of [PROFILES.text, PROFILES.background]) {
      assert.equal(registry.granted(path, profile.grants), true, profile.id + " " + path);
    }
    assert.equal(registry.granted(path, PROFILES.phone.grants), false, path);
  }
});
