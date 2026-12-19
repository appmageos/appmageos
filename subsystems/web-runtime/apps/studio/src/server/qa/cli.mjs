#!/usr/bin/env bun
// The QA gate on a workstation (qa/hostRun.js):
//   bun subsystems/web-runtime/apps/studio/src/server/qa/cli.mjs <state.json> [--bundle dir] [--render file.mp4]
//       [--backups dir] [--looks file.json] [--catalogue file.json] [--expected file.json] [--name NAME ...]
//       [--engine-rev HEAD | --no-engine] [--only a,b] [--skip a,b] [--json out.json] [--verbose]
// Prints the report as text (and writes the JSON with --json); exits 1 when the gate fails, 2 on a usage error.
import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runHostQa, hostEngine } from "./hostRun.js";
import { reportText } from "./QaGate.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../../..");

export function parseArgs(argv) {
  const o = { names: [], positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--bundle") o.bundle = val();
    else if (a === "--render") o.render = val();
    else if (a === "--backups") o.backups = val();
    else if (a === "--looks") o.looks = val();
    else if (a === "--catalogue") o.catalogue = val();
    else if (a === "--expected") o.expected = val();
    else if (a === "--name") o.names.push(val());
    else if (a === "--engine-rev") o.engineRev = val();
    else if (a === "--no-engine") o.noEngine = true;
    else if (a === "--only") o.only = val().split(",");
    else if (a === "--skip") o.skip = val().split(",");
    else if (a === "--json") o.json = val();
    else if (a === "--format") o.format = val();
    else if (a === "--verbose") o.verbose = true;
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else o.positional.push(a);
  }
  return o;
}

const maybeJson = async f => (f ? JSON.parse(await readFile(f, "utf8")) : undefined);

export async function main(argv = process.argv.slice(2)) {
  let o;
  try { o = parseArgs(argv); if (!o.positional[0]) throw new Error("give the document state (os-cfg studio state --json)"); } catch (e) { process.stderr.write(`studio qa: ${e.message}\n`); return 2; }
  const raw = await maybeJson(o.positional[0]);
  const state = raw.data ?? raw;
  const engine = o.noEngine ? undefined : await hostEngine({ repo: REPO, rev: o.engineRev ?? "HEAD" });
  const { report } = await runHostQa({ state, format: o.format, bundle: o.bundle, render: o.render, backupRoot: o.backups, looks: await maybeJson(o.looks), catalogue: await maybeJson(o.catalogue),
    expected: await maybeJson(o.expected), names: o.names, engine, only: o.only, skip: o.skip });
  process.stdout.write(`${reportText(report, { verbose: o.verbose })}\n`);
  if (o.json) { await writeFile(`${o.json}.tmp`, JSON.stringify(report, null, 2)); await rename(`${o.json}.tmp`, o.json); }
  return report.pass ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
