#!/usr/bin/env node
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { validateAgentSourceMap } from "./lib/check-agent-source-map.mjs";
import { topLevelCommandNames, unroutedAgentCategories } from "./lib/check-agent-category-routing.mjs";
import { semanticGuideExampleFindings } from "./lib/check-agent-semantic-guide-examples.mjs";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";
import { linesThatAskPerson } from "./lib/guides-ask-person.mjs";
import { voiceClipFindings } from "./lib/voice-clips.mjs";
import { appDocFile, appDocRefsIn, markdownSection } from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/catalogue/AgentDocRefs.js";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const docsRoot = path.join(repoRoot, "project/docs/ai-agent");
const bootstrapPath = path.join(repoRoot, "mkosi.extra/etc/skel/agents.md");
const requiredMetadata = ["title", "description", "guide", "version", "last_updated", "maturity", "topic_id", "token_budget"];
const errors = [];

const rootRouter = await readFile(path.join(repoRoot, "mkosi.extra/AGENTS.md"), "utf8");
const claudeRouter = await readFile(path.join(repoRoot, "mkosi.extra/etc/claude-code/CLAUDE.md"), "utf8");
if (!rootRouter.includes("/usr/share/doc/appmage/ai-agent/README.md") || !rootRouter.includes("os-cfg system facts --json")) errors.push("Root AGENTS.md must route to installed guidance and observed OS facts.");
if (!claudeRouter.includes("@/AGENTS.md")) errors.push("Managed Claude CLAUDE.md must import the shared OS entry point.");
if (rootRouter.split(/\s+/u).length > 150 || claudeRouter.split(/\s+/u).length > 30) errors.push("Root harness adapters must remain compact routers, not duplicated guides.");

function fail(message) {
  errors.push(message);
}

function approximateTokens(text) {
  const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
  return Math.ceil(words * 1.35);
}

function parseFrontmatter(text, relativePath) {
  if (!text.startsWith("---\n")) {
    fail(`${relativePath}: missing YAML frontmatter`);
    return {};
  }
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) {
    fail(`${relativePath}: unterminated YAML frontmatter`);
    return {};
  }
  const metadata = {};
  for (const line of text.slice(4, end).split("\n")) {
    const match = line.match(/^([a-z_]+):\s*(.+)$/u);
    if (match) metadata[match[1]] = match[2].trim();
  }
  for (const key of requiredMetadata) {
    if (!metadata[key]) fail(`${relativePath}: missing frontmatter '${key}'`);
  }
  return metadata;
}

const [manifestText, bootstrap, cliSource, names, appContracts] = await Promise.all([
  readFile(path.join(docsRoot, "manifest.json"), "utf8"),
  readFile(bootstrapPath, "utf8"),
  readAgentSources(repoRoot, "cli"),
  readdir(docsRoot),
  readAgentSources(repoRoot, "apps")
]);

let semanticCommandIds = [];
try {
  semanticCommandIds = appContracts.apps.flatMap(app => app.commands.map(command => command.id));
} catch (error) {
  fail(`apps.json: cannot validate guide semantic examples (${error.message})`);
}

let manifest;
try {
  manifest = JSON.parse(manifestText);
} catch (error) {
  fail(`manifest.json: invalid JSON (${error.message})`);
  manifest = { topics: [], sourceRoots: [] };
}

if (manifest.schemaVersion !== 1) fail("manifest.json: schemaVersion must be 1");
if (!Array.isArray(manifest.topics) || manifest.topics.length === 0) fail("manifest.json: topics must be non-empty");
if (!Array.isArray(manifest.sourceRoots) || manifest.sourceRoots.length === 0) fail("manifest.json: sourceRoots must be non-empty");

const markdownNames = names.filter(name => name.endsWith(".md")).sort();
const manifestNames = (manifest.topics || []).map(topic => topic.path).sort();
if (JSON.stringify(markdownNames) !== JSON.stringify(manifestNames)) {
  fail(`manifest.json: topic paths must exactly cover Markdown guides (docs=${markdownNames.join(",")}; manifest=${manifestNames.join(",")})`);
}

const seenIds = new Set();
const sourceRootIds = new Set((manifest.sourceRoots || []).map(source => source.id));
const knownTopLevelCommands = topLevelCommandNames(cliSource);
for (const category of unroutedAgentCategories(cliSource, manifest.topics)) {
  fail(`manifest.json: installed os-cfg category '${category}' has no routed guide`);
}

for (const topic of manifest.topics || []) {
  if (!topic.id || seenIds.has(topic.id)) fail(`manifest.json: missing or duplicate topic id '${topic.id || ""}'`);
  seenIds.add(topic.id);
  if (!topic.path || path.basename(topic.path) !== topic.path) fail(`manifest.json: topic '${topic.id}' path must be a filename`);
  if (!topic.route || topic.route.length > 140) fail(`manifest.json: topic '${topic.id}' needs a route of at most 140 characters`);
  if (!Number.isInteger(topic.tokenBudget) || topic.tokenBudget < 100) fail(`manifest.json: topic '${topic.id}' has invalid tokenBudget`);

  let textContent = "";
  try {
    textContent = await readFile(path.join(docsRoot, topic.path), "utf8");
  } catch {
    fail(`manifest.json: topic '${topic.id}' points to missing '${topic.path}'`);
    continue;
  }
  const metadata = parseFrontmatter(textContent, topic.path);
  if (metadata.topic_id !== topic.id) fail(`${topic.path}: topic_id does not match manifest '${topic.id}'`);
  if (Number(metadata.token_budget) !== topic.tokenBudget) fail(`${topic.path}: token_budget does not match manifest ${topic.tokenBudget}`);
  const tokens = approximateTokens(textContent);
  if (tokens > topic.tokenBudget) fail(`${topic.path}: approximately ${tokens} tokens exceeds budget ${topic.tokenBudget}`);
  for (const id of semanticGuideExampleFindings(textContent, semanticCommandIds, { topicIds: manifest.topics.map(item => item.id) })) {
    fail(`${topic.path}: documented semantic command '${id}' is absent from generated app contracts`);
  }
  if (topic.id === "agent.home") {
    for (const required of ["edit project source, assets, tasks and", "Use Projects for shared claims", "projects doctor` after direct task/doc metadata edits"]) {
      if (!textContent.includes(required)) fail(`${topic.path}: missing Assistant project-file invariant '${required}'`);
    }
  }

  for (const category of topic.osCfg || []) {
    if (!knownTopLevelCommands.has(category)) fail(`manifest.json: topic '${topic.id}' references missing os-cfg category '${category}'`);
  }
  if (!Array.isArray(topic.sources)) fail(`manifest.json: topic '${topic.id}' needs a sources array`);
  for (const source of topic.sources || []) {
    if (!sourceRootIds.has(source.root)) fail(`manifest.json: topic '${topic.id}' references unknown source root '${source.root}'`);
    if (typeof source.path !== "string" || source.path.startsWith("/") || source.path.split("/").includes("..")) {
      fail(`manifest.json: topic '${topic.id}' has unsafe source path '${source.path}'`);
    }
    if (!Array.isArray(source.symbols)) fail(`manifest.json: topic '${topic.id}' source '${source.path}' needs a symbols array`);
  }
}

// TASK-640: a topic gives the area and links the detail; every link must open, and no paragraph
// may be copied between the agent topics and the app or user guides (one home per fact).
const catalogueIds = new Set(JSON.parse(await readFile(path.join(repoRoot, "project/agent-contracts/generated/catalogue.json"), "utf8")).entries.map(entry => entry.id));
const appsRoot = path.join(repoRoot, "subsystems/web-runtime/apps");
const paragraphs = text => text.replace(/^---\n[\s\S]*?\n---\n/u, "").split(/\n\s*\n/u)
  .map(part => part.replace(/\s+/gu, " ").trim().toLowerCase()).filter(part => part.length > 120 && !part.startsWith("|"));
const otherDocs = new Map();
const { methods: rpcMethods } = await readAgentSources(repoRoot, "rpc");
async function checkAsksPerson(name, text) {
  for (const line of await linesThatAskPerson(text, rpcMethods)) fail(`${name}: shows "${line}", which is refused for the Assistant on a command line; name the os tool's command instead, without os-cfg`);
}
await checkAsksPerson("mkosi.extra/etc/skel/agents.md", bootstrap);
async function collect(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") await collect(full);
    else if (entry.name.endsWith(".md")) {
      const text = await readFile(full, "utf8");
      otherDocs.set(path.relative(repoRoot, full), new Set(paragraphs(text)));
      await checkAsksPerson(path.relative(repoRoot, full), text);
    }
  }
}
await collect(path.join(repoRoot, "project/docs/user"));
for (const app of await readdir(appsRoot)) await collect(path.join(appsRoot, app, "docs"));
for (const topic of manifest.topics || []) {
  const text = await readFile(path.join(docsRoot, topic.path), "utf8").catch(() => "");
  await checkAsksPerson(topic.path, text);
  for (const ref of appDocRefsIn(text)) {
    const found = appDocFile(ref, appContracts.apps, appsRoot);
    if (!found) { fail(`${topic.path}: links unknown app guide '${ref}'`); continue; }
    const guide = await readFile(found.file, "utf8").catch(() => { fail(`${topic.path}: links '${ref}', but ${path.relative(repoRoot, found.file)} does not exist`); return null; });
    if (guide !== null && found.section && markdownSection(guide, found.section) === null) fail(`${topic.path}: links '${ref}', but ${path.relative(repoRoot, found.file)} has no section #${found.section}`);
  }
  for (const ref of (text.match(/\bguide:[A-Za-z0-9/_.#-]+/gu) || []).map(item => item.replace(/\.+$/u, ""))) {
    if (!catalogueIds.has(ref)) fail(`${topic.path}: links '${ref}', which is not a guide in the catalogue`);
  }
  for (const paragraph of paragraphs(text)) {
    for (const [file, set] of otherDocs) if (set.has(paragraph)) fail(`${topic.path}: paragraph copied from ${file} ("${paragraph.slice(0, 60)}…"); link it instead`);
  }
}

if (approximateTokens(bootstrap) > 700) fail("mkosi.extra/etc/skel/agents.md: bootstrap exceeds 700 approximate tokens");
for (const required of ["os-cfg -h", "/usr/share/doc/appmage/ai-agent/README.md", "manifest.json", "Do not edit `/usr`", "Edit same-user source/assets/tasks/docs directly", "Run `projects doctor` after"] ) {
  if (!bootstrap.includes(required)) fail(`mkosi.extra/etc/skel/agents.md: missing bootstrap invariant '${required}'`);
}

for (const source of manifest.sourceRoots || []) {
  if (!source.id || !source.path || !source.repositoryPath || !source.description) fail("manifest.json: every sourceRoot needs id, installed path, repositoryPath, and description");
  if (source.path && !source.path.startsWith("/usr/share/appmage/")) fail(`manifest.json: sourceRoot '${source.id}' escapes the declared immutable source area`);
}

for (const sourceError of await validateAgentSourceMap(manifest, repoRoot)) fail(`manifest.json: ${sourceError}`);
// The Assistant's pre-recorded system sentences: a missing or stale clip fails (just voice-clips).
for (const finding of await voiceClipFindings()) fail(finding);

if (errors.length > 0) {
  process.stderr.write(`Agent runtime documentation validation failed with ${errors.length} issue(s):\n- ${errors.join("\n- ")}\n`);
  process.exit(1);
}

process.stdout.write(`Agent runtime documentation valid: ${manifest.topics.length} routed topics, ${knownTopLevelCommands.size} os-cfg categories, bootstrap ${approximateTokens(bootstrap)}/700 approximate tokens.\n`);
