#!/usr/bin/env node
// os-cfg and the Assistant's `os` tool never diverge (AGENTS.md): every
// command of either is defined once, as a CLI group spec in
// subsystems/web-runtime/apps/system-ui-server/src/server/ai/commands/cli/ (CliGroup.js), and both
// sides are built from it. This fails the build (and `just sync`) on a command defined any other way:
//   - a commander definition in os-cfg.js (`.command(`, `.option(`, ...) or commander used elsewhere;
//   - an os-cfg command whose path no spec defines (run os-cfg and compare its tree);
//   - a command pack made outside cli/index.js (`definePack(`), or a registry filled by hand;
//   - a pack in the os tool's registry that was not built from a spec;
//   - a command whose definition is wrong: at run time it is left out and named in the log (cli/leftOut.js).
// Run: node scripts/check-cli-single-definition.mjs
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "subsystems/web-runtime/apps/system-ui-server");
const src = path.join(app, "src");
const osCfg = path.join(src, "bin/os-cfg.js");
const commandsDir = path.join(src, "server/ai/commands");
const problems = [];

async function filesUnder(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else if (/\.(m?js)$/u.test(entry.name) && !entry.name.includes(".transpiled.")) out.push(full);
  }
  return out;
}

const rel = (file) => path.relative(root, file);
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

// 1. Commander is os-cfg.js's alone, and os-cfg.js defines no command: it hands every group to
//    registerCliGroups (CliGroup.js builds the commander commands from the specs).
// (A call with nothing in it reads: `command.aliases()` lists what a spec declared.)
const COMMANDER_CALL = /\.(command|addCommand|option|requiredOption|addOption|argument|addArgument|alias|aliases)\((?!\))/gu;
const cliText = await readFile(osCfg, "utf8");
for (const m of cliText.matchAll(COMMANDER_CALL)) problems.push(`${rel(osCfg)}:${lineOf(cliText, m.index)}: .${m[1]}( defines an os-cfg command by hand; define it in server/ai/commands/cli/ (CliGroup.js)`);
if ((cliText.match(/new Command\(/gu) || []).length > 1) problems.push(`${rel(osCfg)}: more than one commander program`);
if (!/registerCliGroups\(program, CLI_GROUPS,/u.test(cliText)) problems.push(`${rel(osCfg)}: must register its commands with registerCliGroups(program, CLI_GROUPS, ...)`);
for (const file of await filesUnder(src)) {
  if (file === osCfg) continue;
  const text = await readFile(file, "utf8");
  if (/from\s+["']commander["']|require\(["']commander["']\)/u.test(text)) problems.push(`${rel(file)}: imports commander; only os-cfg.js builds commands, from the specs`);
}

// 2. The os tool's commands: one pack factory (cli/index.js), one registry filler (commands/index.js).
const factory = path.join(commandsDir, "cli/index.js");
const registryFile = path.join(commandsDir, "CommandRegistry.js");
const registryIndex = path.join(commandsDir, "index.js");
for (const file of await filesUnder(src)) {
  const text = await readFile(file, "utf8");
  for (const m of text.matchAll(/\bdefinePack\(/gu)) {
    if (file === factory) continue;
    if (file === registryFile && /export function definePack\(/u.test(text.slice(Math.max(0, m.index - 16), m.index + 12))) continue;
    problems.push(`${rel(file)}:${lineOf(text, m.index)}: definePack( makes an os tool command outside the specs; use defineCliGroup in server/ai/commands/cli/`);
  }
  if (file !== registryIndex && file !== registryFile) {
    for (const m of text.matchAll(/new CommandRegistry\(|\.register\(\s*(?:pack|[A-Za-z]+Pack)\b/gu)) {
      problems.push(`${rel(file)}:${lineOf(text, m.index)}: fills a command registry by hand; createCommandRegistry() is the only one`);
    }
  }
  if (file !== registryFile && file.startsWith(path.join(src, "server"))) {
    for (const m of text.matchAll(/\b(?:registry|_commands|commands)\.commands\.set\(|\bthis\.commands\.set\(/gu)) problems.push(`${rel(file)}:${lineOf(text, m.index)}: adds an os tool command by hand`);
  }
}

// 3. What the two sides really have: the os tool's packs are all built from specs, and every os-cfg
//    command is a spec's (os-cfg's own tree, as the catalogue generator reads it).
let specCount = 0;
let packCount = 0;
try {
  const { CLI_GROUPS } = await import(path.join(commandsDir, "cli/index.js"));
  const { commandPath, onCli } = await import(path.join(commandsDir, "cli/CliGroup.js"));
  const { PACKS } = await import(registryIndex);
  for (const pack of PACKS) {
    if (!pack.__fromCliGroup) problems.push(`os tool pack ${pack.namespace} was not built from a CLI group spec`);
  }
  const specPaths = new Set();
  const specGroups = new Set();
  for (const group of CLI_GROUPS) {
    specGroups.add(group.namespace);
    for (const [name, spec] of Object.entries(group.commands)) {
      if (!onCli(spec)) continue;
      const words = commandPath(group, name).split(" ");
      specPaths.add(words.join(" "));
      for (let n = 1; n < words.length; n += 1) specGroups.add(words.slice(0, n).join(" "));
    }
  }
  const { stdout } = await promisify(execFile)(process.execPath, [osCfg, "commands", "--json"], { cwd: root, maxBuffer: 1 << 26 });
  const { leftOutCommands } = await import(path.join(commandsDir, "cli/leftOut.js"));
  const tree = JSON.parse(stdout), wrong = new Map([...leftOutCommands(), ...(tree.leftOut || [])].map((item) => [item.path, item.reason]));
  for (const [command, reason] of wrong) problems.push(`${command}: ${reason}`);
  for (const command of tree.commands) {
    if (command.action && !specPaths.has(command.path)) problems.push(`os-cfg ${command.path} is not defined by a CLI group spec (server/ai/commands/cli/)`);
    if (!command.action && !specGroups.has(command.path)) problems.push(`os-cfg ${command.path} is a command group no spec defines`);
  }
  specCount = specPaths.size;
  packCount = PACKS.length;
} catch (error) {
  problems.push(`the command specs or os-cfg do not load: ${error.message}`);
}

if (problems.length) {
  process.stderr.write(`One definition for os-cfg and the os tool (scripts/check-cli-single-definition.mjs):\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`os-cfg and the os tool: ${specCount} os-cfg commands, ${packCount} packs, one definition each.\n`);
