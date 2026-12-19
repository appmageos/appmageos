// The source facts inside the agent catalogue (TASK-640): os-cfg commands (cli), RPC methods
// (rpc), apps with their commands, states and controls (apps), and UI primitives and batches
// (ui). Written only by scripts/generate-agent-catalogue.mjs (`just agent-catalogue`); every
// tool and test reads them here, so there is one file and one generator.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CATALOGUE_PATH = "project/agent-contracts/generated/catalogue.json";
export const SOURCE_KINDS = Object.freeze(["cli", "rpc", "apps", "ui"]);

/** All sources ({ cli, rpc, apps, ui }), or one kind, from the catalogue under `root`. */
export async function readAgentSources(root, kind = null) {
  const document = JSON.parse(await readFile(path.join(root, CATALOGUE_PATH), "utf8"));
  if (!document.sources) throw new Error(`${CATALOGUE_PATH} has no sources; run 'just agent-catalogue'`);
  if (kind === null) return document.sources;
  if (!SOURCE_KINDS.includes(kind)) throw new Error(`Unknown agent source kind: ${kind}`);
  return document.sources[kind];
}

/** A catalogue file holding only the given sources, for test fixtures. */
export function sourcesDocument(sources) {
  return `${JSON.stringify({ schemaVersion: 2, entries: [], sources }, null, 2)}\n`;
}

// For tests in this repository: the sources of the checked-in catalogue.
const REPOSITORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** One kind of source from the repository's catalogue. */
export function agentSource(kind) {
  return readAgentSources(REPOSITORY_ROOT, kind);
}

/** The same, synchronously (test setup only). */
export function agentSourceSync(kind) {
  const document = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, CATALOGUE_PATH), "utf8"));
  if (!SOURCE_KINDS.includes(kind) || !document.sources?.[kind]) throw new Error(`No agent source ${kind}; run 'just agent-catalogue'`);
  return document.sources[kind];
}

/** The same as JSON text, for a test that parses what it reads. */
export async function agentSourceText(kind) {
  return JSON.stringify(await agentSource(kind));
}

/** Test fixtures: merge these sources into the catalogue under a temporary `root`. */
export async function writeAgentSourcesFixture(root, patch) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const file = path.join(root, CATALOGUE_PATH);
  let sources = {};
  try { sources = JSON.parse(await readFile(file, "utf8")).sources || {}; } catch { /* a new fixture */ }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, sourcesDocument({ ...sources, ...patch }));
}
