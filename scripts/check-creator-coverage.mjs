#!/usr/bin/env node
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { CREATOR_SCHEMAS, CreatorCoverageMatrixSchema } from "../subsystems/web-runtime/apps/system-ui-server/src/server/creator/CreatorSchemas.js";
import { buildSchemaCatalog } from "../subsystems/web-runtime/apps/system-ui-server/src/server/shared/SchemaCatalog.js";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";

const require = createRequire(new URL("../subsystems/web-runtime/apps/system-ui-server/package.json", import.meta.url));
const { parse: parseYaml } = require("yaml");

const rootOption = process.argv.indexOf("--repository-root");
const repositoryRoot = rootOption >= 0 ? path.resolve(process.argv[rootOption + 1]) : path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const coveragePath = path.join(repositoryRoot, "project", "creator", "coverage.yaml");
const releaseGate = process.argv.includes("--release");

const sha256 = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const schemaAliases = Object.freeze({
  CreatorProjectManifestSchema: "project",
  CreatorAssetMetadataSchema: "asset",
  CreatorPackageManifestSchema: "package"
});

async function declaredFile(reference, label) {
  if (!reference || path.isAbsolute(reference) || reference.includes("..") || reference.includes("\\")) throw new Error(`${label} must be a repository-relative file path`);
  const resolved = await realpath(path.join(repositoryRoot, reference));
  if (!resolved.startsWith(`${repositoryRoot}${path.sep}`)) throw new Error(`${label} escapes the repository`);
  if (!(await stat(resolved)).isFile()) throw new Error(`${label} is not a regular file`);
  return resolved;
}

async function verifyJobEvidence(job, manifest, cli, catalog) {
  const problems = [];
  const expectedDigests = {};
  const evidence = job.evidence;
  const check = async (field, callback) => {
    try {
      const digest = await callback(evidence[field]);
      if (digest) expectedDigests[field] = digest;
    } catch (error) { problems.push(`${field}: ${error.message}`); }
  };
  await check("guide", async reference => {
    const topic = manifest.topics.find(item => item.id === reference);
    if (!topic) throw new Error(`unknown immutable guide ${reference}`);
    return sha256(await readFile(await declaredFile(`project/docs/ai-agent/${topic.path}`, "guide")));
  });
  await check("schema", async reference => {
    const name = schemaAliases[reference] || reference;
    if (!CREATOR_SCHEMAS[name]) throw new Error(`unknown public creator schema ${reference}`);
    return sha256(JSON.stringify(buildSchemaCatalog(CREATOR_SCHEMAS, name).schemas[name]));
  });
  await check("action", async reference => {
    const [namespace, id] = String(reference).split(":", 2);
    if (namespace !== "system") throw new Error("release-qualified Actions must use a digest-verified system catalog reference");
    const artifact = catalog.artifacts.find(item => item.kind === "action" && item.id === id);
    if (!artifact) throw new Error(`unknown system Action ${reference}`);
    const source = await declaredFile(`mkosi.extra/usr/share/appmage/automation/${artifact.path}`, "Action");
    if (sha256(await readFile(source)) !== artifact.digest) throw new Error(`stale Action digest ${reference}`);
    return artifact.digest;
  });
  for (const field of ["source", "tests"]) await check(field, async reference => sha256(await readFile(await declaredFile(reference, field))));
  await check("discovery", async reference => {
    const command = String(reference || "").trim();
    if (command.startsWith("os-cfg ")) {
      const pathName = command.slice(7);
      const paths = new Set(cli.commands.map(item => item.path));
      if (!paths.has(pathName)) throw new Error(`discovery must name one exact installed os-cfg command path: ${command}`);
    } else if (command.startsWith("just ")) {
      const recipe = command.slice(5).split(/\s+/u)[0];
      const justfile = await readFile(path.join(repositoryRoot, "Justfile"), "utf8");
      if (!new RegExp(`^${recipe.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:\\s|:|$)`, "mu").test(justfile)) throw new Error(`unknown just recipe ${recipe}`);
    } else throw new Error("discovery must name an installed os-cfg command or just recipe");
    return sha256(command);
  });
  await check("releaseImage", async reference => {
    const file = await declaredFile(reference, "release-image evidence");
    const result = JSON.parse(await readFile(file, "utf8"));
    if (result.schemaVersion !== 1 || result.release !== manifest.version || result.jobId !== job.id || result.status !== "passed" || !/^sha256:[a-f0-9]{64}$/u.test(result.imageDigest || "")) {
      throw new Error("release-image result must bind this job/release to a passed image digest");
    }
    if (result.permission !== evidence.permissions) throw new Error("release-image permission observation differs from the coverage entry");
    for (const [field, digest] of Object.entries(expectedDigests)) {
      if (result.evidenceDigests?.[field] !== digest) throw new Error(`stale ${field} digest in release-image evidence`);
    }
  });
  return problems;
}

try {
  const coverage = CreatorCoverageMatrixSchema.parse(parseYaml(await readFile(coveragePath, "utf8")));
  const essential = coverage.jobs.filter(job => job.priority === "essential");
  let rosterIssue = null;
  if (releaseGate) {
    const rosterPath = path.join(repositoryRoot, "project/creator/reviewed-essential-jobs.json");
    let roster;
    try { roster = JSON.parse(await readFile(rosterPath, "utf8")); } catch (error) {
      rosterIssue = error.code === "ENOENT"
        ? "reviewed essential-job roster is missing; freeze the reviewed inventory before release qualification"
        : `reviewed essential-job roster cannot be read: ${error.message}`;
    }
    if (roster) {
      const expected = [...(roster.essentialJobIds || [])].sort();
      const actual = essential.map(job => job.id).sort();
      if (roster.schemaVersion !== 1 || roster.release !== coverage.release || expected.length === 0 || new Set(expected).size !== expected.length || roster.digest !== sha256(JSON.stringify(expected)) || JSON.stringify(expected) !== JSON.stringify(actual)) {
        rosterIssue = "Reviewed essential-job roster differs from the release coverage matrix";
      }
    }
  }
  const manifest = JSON.parse(await readFile(path.join(repositoryRoot, "project/docs/ai-agent/manifest.json"), "utf8"));
  const cli = await readAgentSources(repositoryRoot, "cli");
  const catalog = parseYaml(await readFile(path.join(repositoryRoot, "mkosi.extra/usr/share/appmage/automation/manifest.yaml"), "utf8"));
  const findings = new Map();
  for (const job of essential) {
    const problems = [];
    if (job.status !== "verified") problems.push(`status is ${job.status}`);
    for (const [field, value] of Object.entries(job.evidence)) if (value === null) problems.push(`${field} is missing`);
    if (problems.length === 0) problems.push(...await verifyJobEvidence(job, manifest, cli, catalog));
    if (problems.length) findings.set(job.id, problems);
  }
  const blockers = essential.filter(job => findings.has(job.id));
  if (releaseGate && (coverage.maturity !== "frozen" || blockers.length > 0 || rosterIssue)) {
    process.stderr.write(`Creator release coverage blocked: maturity=${coverage.maturity}; ${blockers.length}/${essential.length} essential jobs lack complete verified evidence.\n`);
    if (rosterIssue) process.stderr.write(`- inventory: ${rosterIssue}\n`);
    for (const job of blockers) process.stderr.write(`- ${job.id}: ${findings.get(job.id).join("; ")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`Creator coverage valid: ${coverage.artifactKinds.length} artifact kinds, ${essential.length} essential jobs, ${blockers.length} release blocker(s).\n`);
  }
} catch (error) {
  process.stderr.write(`Creator coverage invalid: ${error.message}\n`);
  process.exitCode = 1;
}
