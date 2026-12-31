// Rule (AGENTS.md, 2026-12-11): os-cfg and the Assistant's os tool never diverge. Every
// agent-usable os-cfg command is the same command in the in-process os tool, built from one
// definition (src/server/ai/commands/cli/CliGroup.js). This compares the catalogue's os-cfg
// commands (sources.cli, generated from os-cfg itself) with the os tool's commands, both ways and
// input by input. There is no list of allowed gaps: a command on one side says so in its own spec
// (surface and reason), and any other difference fails here.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/index.js";
import { parityGaps } from "./helpers/os-tool-parity.js";
import { flagLines, inOsCfg, inOsTool } from "./helpers/os-tool-flags.js";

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

// 2026-12-25: `calendar update --notify`, `calendar delete --notify`, `web search --category` and `create context
// --project/--task/--kind` worked in os-cfg and were refused by the os tool, which made an input's name from the flag's
// spelling. Both read the definition now, so every flag is tried: each spelling, `--flag=value`, and its name in `args`.
test("every declared flag gives the command the same on both sides", async () => {
  const lines = await flagLines();
  const wrong = [], tried = new Set();
  for (const { path, input, words, beside } of lines) {
    const typed = await inOsCfg(words);
    const said = beside ? await inOsTool(beside.words, beside.args) : await inOsTool(words);
    const line = `${words.join(" ")}${beside ? ` (as ${JSON.stringify(beside.args)})` : ""}`;
    tried.add(`${path} ${input}`);
    // Where both refuse the line (one of two inputs is missing), what reached the command is compared.
    if (typed?.refused && said.refused) {
      if (!typed.seen || !(input in typed.seen)) wrong.push(`${line}: os-cfg did not hand over ${input}: ${typed.refused}`);
      else if (!isDeepStrictEqual(typed.seen, said.seen)) wrong.push(`${line}: os-cfg ${JSON.stringify(typed.seen)}, os ${JSON.stringify(said.seen)}`);
    } else if (!typed || typed.refused || !isDeepStrictEqual(typed, said)) wrong.push(`${line}: os-cfg ${JSON.stringify(typed)}, os ${JSON.stringify(said)}`);
  }
  assert.deepEqual(wrong, [], "os-cfg / os tool flags");
  for (const flag of ["calendar update notifyAttendees", "calendar delete notifyAttendees", "web search categories", "create context projectId", "create context taskId", "create context artifactKind"]) assert.ok(tried.has(flag), flag);
  assert.ok(tried.size > 600, `only ${tried.size} flags were tried`);
}, 120_000);

test("a conversation named by --title takes the one word left as the text, on both sides", async () => {
  const both = async (words) => { const typed = await inOsCfg(words); assert.deepEqual(typed, await inOsTool(words), words.join(" ")); return typed; };
  const text = "Water the tomatoes";
  assert.deepEqual((await both(["thread", "send", "--title", "Garden jobs", text])).params, { title: "Garden jobs", text });
  assert.deepEqual((await both(["thread", "send", text, "--title=Garden jobs"])).params, { title: "Garden jobs", text });
  assert.deepEqual((await both(["thread", "send", "t-1", text])).params, { threadId: "t-1", text });
  assert.deepEqual((await both(["thread", "send", "t-1", text, "--title", "Garden jobs"])).params, { threadId: "t-1", title: "Garden jobs", text });
  assert.deepEqual((await inOsTool(["thread", "send", text], { title: "Garden jobs" })).params, { title: "Garden jobs", text });
  for (const words of [["thread", "send", "t-1"], ["thread", "send", "--title", "Garden jobs"]]) for (const side of [inOsCfg, inOsTool]) assert.match(JSON.stringify((await side(words)).refused), /text/u);
});

test("a flag without its value, and one the command does not have, are refused by name", async () => {
  const registry = createCommandRegistry();
  const problems = async (cmd, args) => (await registry.resolve({ cmd, args }, {})).result?.problems?.join() ?? null;
  assert.match(await problems("calendar update e42 --title"), /title: its flag needs a value/u);
  assert.equal(await problems("calendar update e42 --title", { title: "Lunch" }), null);
  assert.match(await problems("calendar update e42 --title Lunch --colour red"), /colour: not taken/u);
  // os-cfg's own switch, and who made the change, are never the Assistant's.
  assert.match(await problems("studio render app-launch --wait"), /wait: not taken/u);
  assert.match(await problems("studio narrate app-launch --id n1 --text Hi --actor somebody"), /actor: not taken/u);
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
