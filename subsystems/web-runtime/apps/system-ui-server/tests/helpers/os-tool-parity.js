// The os-cfg / os tool parity gaps (os-cfg-os-tool-parity.test.js, which allows none). Also run
// directly to print them: node tests/helpers/os-tool-parity.js
import { CLI_GROUPS } from "../../src/server/ai/commands/cli/index.js";
import { commandPath, optionName } from "../../src/server/ai/commands/cli/CliGroup.js";

/** An os-cfg option's input name as commander gives it (--if-revision -> ifRevision, --no-x -> x). */
const inputName = (option) => optionName(option.long).name;

/** One-sided inputs declared in the spec (--wait, --file on os-cfg; an inline value in the os tool): not drift. */
function oneSidedInputs() {
  const out = new Map();
  for (const group of CLI_GROUPS) {
    for (const [name, spec] of Object.entries(group.commands)) {
      out.set(commandPath(group, name), new Set([...(spec.options || []), ...(spec.cliOptions || []).map((o) => ({ ...o, assistant: false }))].filter((o) => o.assistant === false || o.cli === false || optionName(o.flag).name === "actor").map((o) => optionName(o.flag).name)));
    }
  }
  return out;
}

/** A pack-shape command's own os-cfg flag (`flags: { calendarId: "-c, --cal <calendarId>" }`) is still its input: cal -> calendarId. */
function flagInputs() {
  const out = new Map();
  for (const group of CLI_GROUPS) {
    for (const [name, spec] of Object.entries(group.commands)) {
      out.set(commandPath(group, name), new Map(Object.entries(spec.flags || {}).map(([input, flag]) => [optionName(flag).name, input])));
    }
  }
  return out;
}

/** Commands the spec itself declares one-sided (surface: "cli-only" | "assistant-only"), by path. */
export function declaredSurfaces() {
  const out = new Map();
  for (const group of CLI_GROUPS) {
    for (const [name, spec] of Object.entries(group.commands)) if (spec.surface) out.set(commandPath(group, name), spec.surface);
  }
  return out;
}

export async function parityGaps({ cli, registry }) {
  const commands = cli.commands.filter((c) => c.action && c.path);
  const cliPaths = new Set(commands.map((c) => c.path));
  const osPaths = new Set(registry.commands.keys());
  const skip = oneSidedInputs();
  const surfaces = declaredSurfaces();
  const flags = flagInputs();
  const inputs = {};
  for (const c of commands.filter((x) => osPaths.has(x.path))) {
    const named = flags.get(c.path) || new Map();
    const own = new Set([...c.arguments.map((a) => a.name), ...c.options.filter((o) => o.long && o.long !== "--json").map(inputName).map((n) => named.get(n) || n)]
      .filter((n) => !skip.get(c.path)?.has(n)));
    const os = new Set(Object.keys(registry.schemaOf(c.path).properties || {}).filter((n) => !skip.get(c.path)?.has(n)));
    const diff = [...[...own].filter((n) => !os.has(n)).map((n) => `os-cfg only: ${n}`), ...[...os].filter((n) => !own.has(n)).map((n) => `os only: ${n}`)];
    if (diff.length) inputs[c.path] = diff.sort();
  }
  return {
    osCfgOnly: [...cliPaths].filter((p) => !osPaths.has(p) && surfaces.get(p) !== "cli-only").sort(),
    osOnly: [...osPaths].filter((p) => !cliPaths.has(p) && surfaces.get(p) !== "assistant-only").sort(),
    // A declared one-sided command that is on both sides after all: the declaration is wrong.
    misdeclared: [...surfaces].filter(([p, surface]) => (surface === "cli-only" ? osPaths.has(p) : cliPaths.has(p))).map(([p, surface]) => `${p} (${surface})`).sort(),
    inputs,
  };
}


if (import.meta.url === `file://${process.argv[1]}`) {
  const { agentSource } = await import("../../../../../../scripts/lib/agent-catalogue-sources.mjs");
  const { createCommandRegistry } = await import("../../src/server/ai/commands/index.js");
  const gaps = await parityGaps({ cli: await agentSource("cli"), registry: createCommandRegistry() });
  process.stdout.write(`${JSON.stringify(gaps, null, 2)}\n`);
}
