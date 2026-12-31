#!/usr/bin/env node
// A yes is given for the work the person saw. An app command that can discard or replace work (risk "destructive", or
// `loses`) therefore takes `document`: tab, name and version, held until the command runs. The commands that were there
// before the rule are in losing-commands.json, each with its reason. That list only gets shorter: it can't have more
// than AT_MOST names, and a name that no longer needs to be there fails too. Take one out and lower the number.
// Rule: project/docs/architecture/design/subsystems/ai-abstraction/agent-capability-catalogue-and-full-coverage.md,
// "An open document is held the same way". Run: node scripts/check-losing-commands.mjs
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";

export const AT_MOST = 52;

/** @returns {string[]} what is wrong. APPS as in the catalogue, EXCEPTIONS as { reason: [command ids] }. */
export function losingCommandProblems(apps, exceptions, atMost = AT_MOST) {
  const losing = new Map(apps.flatMap((app) => [...(app.commands || []), ...(app.controls || [])])
    .filter((command) => command.risk === "destructive" || command.loses)
    .map((command) => [command.id, Boolean(command.inputSchema?.properties?.document)]));
  const excepted = Object.values(exceptions).flat(), known = new Set(excepted), problems = [];
  for (const [id, takesDocument] of losing) {
    if (!takesDocument && !known.has(id)) problems.push(`${id} can discard or replace work: let it take document: DOCUMENT_SCHEMA and check it with requireDocument()`);
  }
  for (const id of known) {
    if (!losing.has(id)) problems.push(`${id} is no command that loses work (any more): take it out of losing-commands.json`);
    else if (losing.get(id)) problems.push(`${id} takes document now: take it out of losing-commands.json`);
  }
  if (known.size !== excepted.length) problems.push("losing-commands.json names a command twice");
  if (excepted.length > atMost) problems.push(`losing-commands.json has ${excepted.length} names, at most ${atMost}: the list only gets shorter`);
  if (excepted.length < atMost) problems.push(`losing-commands.json has ${excepted.length} names: lower AT_MOST to that`);
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { exceptions } = JSON.parse(await readFile(path.join(root, "scripts/losing-commands.json"), "utf8"));
  const problems = losingCommandProblems((await readAgentSources(root, "apps")).apps, exceptions);
  for (const problem of problems) process.stderr.write(`check-losing-commands: ${problem}\n`);
  if (problems.length) process.exit(1);
  process.stdout.write(`check-losing-commands: ok (${AT_MOST} commands from before the rule)\n`);
}
