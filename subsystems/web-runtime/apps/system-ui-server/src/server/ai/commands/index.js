// The command set behind the Assistant's `os` tool, built from the same specs as os-cfg.
import { CommandRegistry } from "./CommandRegistry.js";
import { CLI_PACKS } from "./cli/index.js";
import { leftOutCommands } from "./cli/leftOut.js";

// Every group, defined once for os-cfg and the os tool (cli/CliGroup.js).
export const PACKS = [...CLI_PACKS];

export function createCommandRegistry(options = {}) {
  const registry = new CommandRegistry(options);
  for (const pack of PACKS) registry.register(pack);
  for (const { path, reason } of leftOutCommands()) options.log?.error?.(`The command "${path}" is left out, its definition is wrong: ${reason}`);
  return registry;
}

export { CommandRegistry };
