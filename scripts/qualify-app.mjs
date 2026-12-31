#!/usr/bin/env node
import { readFile, writeFile, mkdir, rename, realpath, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {readQualificationPlan} from "./lib/app-qualification-plan.mjs";
import { CLOSED_FOR } from "./lib/closed-for.mjs";
import {auditApp} from "./check-agent-app-coverage.mjs";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const GATES = ["host", "human-binding", "semantic", "verification", "negative", "lifecycle", "cleanup"];
const exec = promisify(execFile);
// Settings, the largest app, reaches past 512.
const MOST_FILES = 2048;
const digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const identifier = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
let parseSource;
function relativeImports(source) {
  // Source inspection only. A comment/JSDoc example containing import() is not
  // a dependency, and qualification must never execute application modules.
  if (!parseSource) {
    const require = createRequire(new URL("../subsystems/web-runtime/apps/system-ui-server/package.json", import.meta.url));
    parseSource = require("@babel/parser").parse;
  }
  const ast = parseSource(source, { sourceType: "unambiguous", plugins: ["decorators-legacy"], createImportExpressions: true, attachComment: false });
  const imports = new Set();
  const pending = [ast.program];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(node.type)
        && node.source?.type === "StringLiteral" && node.source.value.startsWith(".")) imports.add(node.source.value);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) pending.push(child);
      else if (value && typeof value === "object" && typeof value.type === "string") pending.push(value);
    }
  }
  return imports;
}
export async function retainCheckOutput(root, appId, checkId, stdout, stderr) {
  if (!identifier(appId) || !identifier(checkId)) throw new Error("Invalid evidence identity");
  const outputDirectory = path.join(root, ".runtime/app-qualification/logs", appId);
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const outputPath = path.join(outputDirectory, `${checkId}-${randomUUID()}.log`);
  const output = `${stdout}\n${stderr}`;
  await writeFile(outputPath, output, { mode: 0o600, flag: "wx" });
  return { outputDigest: digest(output), outputPath: path.relative(root, outputPath) };
}
async function file(root, relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative) || relative.split("/").includes("..")) throw new Error("Invalid repository path");
  const result = await realpath(path.join(root, relative));
  if (!result.startsWith(`${await realpath(root)}${path.sep}`)) throw new Error("Path escapes repository");
  return result;
}
/** The file in the repository that an import means. Two kinds are not where the import says. */
export async function importedFile(root, source, specifier) {
  const named = path.posix.normalize(path.posix.join(path.posix.dirname(source), specifier));
  const there = (relative) => stat(path.join(root, relative)).then(() => true, () => false);
  if (await there(named)) return named;
  // Built from the source beside it and not in the repository: what counts is the source.
  if (named.endsWith(".transpiled.mjs")) return named.slice(0, -".transpiled.mjs".length);
  // test-app-script.sh puts the shared helpers of scripts/test beside a live script when it runs.
  const helper = `scripts/test/${path.posix.basename(named)}`;
  if (source.includes("/tests/") && await there(helper)) return helper;
  return named;
}
export function validatePlan(app, authored) {
  const findings = [];
  const inventory = authored.operationInventory;
  const plan = authored.qualification;
  if (authored.appId !== app.id || !inventory || inventory.scope !== "all-user-visible-jobs" || inventory.status !== "reviewed") findings.push("Reviewed exhaustive operation inventory required");
  if (!plan || plan.schemaVersion !== 1) return [...findings, "Qualification plan missing"];
  const jobs = inventory?.jobs || [];
  if (!Array.isArray(inventory?.unsupportedJobs) || !Array.isArray(inventory?.reviewedSources)) findings.push("Explicit unsupportedJobs and reviewedSources arrays required");
  const ids = jobs.map(job => job.id);
  if (!ids.length || ids.some(id => !identifier(id)) || new Set(ids).size !== ids.length) findings.push("Nonempty unique supported jobs required");
  for (const excluded of inventory?.unsupportedJobs || []) {
    // Closed for a reason the code itself gives: auditApp proves it (lib/asked-and-closed-jobs.mjs).
    if (Object.hasOwn(CLOSED_FOR, excluded.closed)) continue;
    if (!(excluded.nonJobCapability === true && excluded.semanticCapability === "app.menu.invoke")) findings.push(`Unsupported user operation: ${excluded.id}`);
  }
  const capabilities = new Set(jobs.map(job => job.execution?.reference));
  for (const command of app.commands || []) {
    if (command.kind === "feature-command" && !capabilities.has(command.id)) findings.push(`Unmapped command: ${command.id}`);
  }
  for (const control of app.controls || []) if (!capabilities.has(control.id)) findings.push(`Unmapped control: ${control.id}`);
  const checks = plan.checks || [];
  if (!checks.length || new Set(checks.map(check => check.id)).size !== checks.length) findings.push("Unique test checks required");
  for (const check of checks) {
    if (!identifier(check.id) || !Array.isArray(check.argv) || !check.argv.length || check.argv.some(arg => typeof arg !== "string")) findings.push("Check requires ID and explicit argv");
    if (!["host", "live"].includes(check.kind) || !Array.isArray(check.files) || !check.files.length) findings.push(`${check.id}: test files and host/live kind required`);
    if (check.kind === "live" && check.argv?.[0] !== "just") findings.push(`${check.id}: live check must use Just tooling`);
  }
  for (const gate of GATES) if (!checks.some(check => check.gates?.includes(gate))) findings.push(`Missing gate: ${gate}`);
  for (const job of jobs) {
    for (const kind of ["host", "live"]) if (!checks.some(check => check.kind === kind && check.jobs?.includes(job.id))) findings.push(`${job.id}: missing ${kind} test mapping`);
    if (!job.verification?.reference || !job.test) findings.push(`${job.id}: verification/test missing`);
    if (["semantic-command", "semantic-control"].includes(job.execution?.kind) && ![...(app.commands || []), ...(app.controls || [])].some(item => item.id === job.execution.reference)) findings.push(`${job.id}: execution reference not generated`);
    if (job.verification?.kind === "semantic-state" && ![...(app.commands || []), ...(app.states || []), ...(app.controls || [])].some(item => item.id === job.verification.reference)) findings.push(`${job.id}: verification reference not generated`);
  }
  for (const check of checks) for (const id of check.jobs || []) if (!ids.includes(id)) findings.push(`${check.id}: unknown job ${id}`);
  return findings;
}
export function validateEvidence(appId, fingerprint, plan, evidence) {
  const findings = [];
  if (evidence?.schemaVersion !== 1 || evidence.appId !== appId || evidence.fingerprint !== fingerprint || evidence.sourceChanged) findings.push("Evidence identity/source/test/plan drift");
  for (const check of plan.checks) {
    const result = evidence?.checks?.find(item => item.id === check.id);
    if (!result || result.passed !== true || result.code !== 0 || result.skipped !== false || !/^sha256:[a-f0-9]{64}$/u.test(result.outputDigest || "")) findings.push(`Missing or failed check: ${check.id}`);
    if (check.kind === "live" && (result?.live?.cleanup !== true || result?.live?.exactTarget !== true || !check.jobs.every(id => result?.live?.jobs?.includes(id)) || !check.gates.every(gate => result?.live?.gates?.includes(gate)))) findings.push(`Incomplete installed proof: ${check.id}`);
  }
  return findings;
}
export async function qualificationContext(appId, root = ROOT) {
  if (!identifier(appId)) throw new Error("Invalid app ID");
  let agentSources;
  try { agentSources = await readAgentSources(root); }
  catch (error) { throw new Error(`Agent catalogue unreadable: ${error.code || error.message}`); }
  const apps = agentSources.apps;
  const app = apps.apps.find(item => item.id === appId);
  if (!app) throw new Error("App absent from generated BUILTIN_APPS contract");
  const loaded=await readQualificationPlan(root,app);
  const authored=loaded.authored || {};
  const findings=[...loaded.findings,...validatePlan(app,authored)];
  if(loaded.findings.length) return {app,authored,findings,fingerprint:null};
  // One acceptance policy: development execution must meet the same reviewed
  // source/contract/capability bar as release prebuild, before any live effect.
  const contracts = { cli: agentSources.cli, rpc: agentSources.rpc, ui: agentSources.ui };
  const review = await auditApp(app, contracts, {repositoryRoot: root, requireTracked: false, phase: "prebuild"});
  for (const finding of review.findings) if (!findings.includes(finding)) findings.push(finding);
  const sources = new Set([app.component.source, app.package?.source, loaded.source,
    ...(app.commands || []).map(item => item.source), ...(app.states || []).map(item => item.source),
    ...(authored.operationInventory?.reviewedSources || []).map(item => item.path),
    ...(authored.qualification?.checks || []).flatMap(check => check.files || [])].filter(Boolean));
  // Include the actual SDK implementations, not only bare import spelling.
  if(app.package) {
    for(const source of ["subsystems/web-runtime/packages/app-sdk/package.json","subsystems/web-runtime/packages/app-sdk/index.js","subsystems/web-runtime/packages/app-sdk/src/client/index.js"]) sources.add(source);
  }
  // Hash local import closure: model/shared-base changes invalidate evidence too.
  const hashes = {};
  for (const source of sources) {
    if (sources.size > MOST_FILES) { findings.push(`Dependency closure exceeds ${MOST_FILES} files`); break; }
    try {
      const bytes = await readFile(await file(root, source));
      hashes[source] = digest(bytes);
      if (/\.[cm]?js$/u.test(source)) {
        for (const specifier of relativeImports(bytes.toString())) {
          const dependency = await importedFile(root, source, specifier);
          if (/\.[cm]?js$/u.test(dependency)) sources.add(dependency);
        }
      }
    } catch (error) {
      findings.push(`Qualification source invalid: ${source}: ${error.code || error.message}`);
    }
  }
  if (authored.operationInventory?.sourceDigest !== hashes[app.component.source]) findings.push("Component inventory digest stale");
  for (const source of authored.operationInventory?.reviewedSources || []) if (hashes[source.path] !== source.digest) findings.push(`Reviewed source stale: ${source.path}`);
  return { app, authored, findings, fingerprint: findings.some(item => item.startsWith("Qualification source invalid:") || item.startsWith("Dependency closure exceeds"))
    ? null : digest(JSON.stringify({ app, hashes: Object.entries(hashes).sort() })) };
}
/** How long a check may take: three minutes, or what it says; never over 30. */
// A live check is a person's work with real clicks: it gets the whole half hour unless it says otherwise.
export const checkTimeout = check => Math.min(30 * 60_000, Math.max(180_000, Number(check.timeoutMs) || (check.kind === "live" ? 30 * 60_000 : 0)));
/** The last JSON object a live check printed, on one line or spread over several. Only an object that starts at the edge counts. */
export function lastResult(stdout) {
  const lines = stdout.trimEnd().split("\n");
  for (let start = lines.length - 1; start >= 0; start--) {
    if (!lines[start].startsWith("{")) continue;
    const end = lines[start].trimEnd() === "{" ? lines.indexOf("}", start) : start;
    if (end < 0) continue;
    try { return JSON.parse(lines.slice(start, end + 1).join("\n")); } catch { /* not a result, look further up */ }
  }
  return undefined;
}
/** Runs one check of an app's plan and keeps its output: { record, live }. The one way a check is run, here and in test-apps-live.mjs. */
export async function runCheck(root, appId, check, { instance, uid }) {
  const argv = check.argv.map(arg => arg === "{instance}" ? instance : arg === "{uid}" ? uid : arg);
  let stdout = "", stderr = "", code = 0;
  try { ({ stdout, stderr } = await exec(argv[0], argv.slice(1), { cwd: root, timeout: checkTimeout(check), maxBuffer: 8 * 1024 * 1024, env: { ...process.env, NODE_TEST_CONTEXT: "" } })); }
  catch (error) { stdout = error.stdout || ""; stderr = error.stderr || ""; code = error.code || 1; }
  let live;
  if (check.kind === "live") {
    live = lastResult(stdout);
  }
  const skip = /# SKIP|# skipped [1-9]|\b[1-9]\d* skip\b/iu.test(`${stdout}\n${stderr}`);
  const liveValid = check.kind !== "live" || ((live?.ok === true || live?.passed === true) && live.qualification?.cleanup === true && live.qualification?.exactTarget === true && check.jobs.every(job => live.qualification?.jobs?.includes(job)) && check.gates.every(gate => live.qualification?.gates?.includes(gate)));
  // Private local evidence, never printed or placed in generated contracts.
  // Preserve failures too, so diagnosis does not require repeating effects.
  const retained = await retainCheckOutput(root, appId, check.id, stdout, stderr);
  const record = { id: check.id, passed: code === 0 && !skip && liveValid, code, skipped: skip, ...retained, live: check.kind === "live" ? live?.qualification : undefined };
  return { record, live };
}
export async function qualifyApp(appId, { root = ROOT, run = false, instance, uid, owner, requestId } = {}) {
  const before = await qualificationContext(appId, root);
  const evidencePath = path.join(root, ".runtime/app-qualification", `${appId}.json`);
  if (before.findings.length) return { passed: false, appId, findings: before.findings };
  let evidence;
  if (run) {
    if (!identifier(instance) || !/^\d+$/u.test(uid || "") || !identifier(owner) || !identifier(requestId)) throw new Error("Run requires instance, UID, owner and request ID");
    // The instance reservation, when the coordination folder exists; without it there is no reservation system.
    const coordination = path.join(root, "project", "agent-handoffs");
    if (await stat(coordination).then(info => info.isDirectory(), () => false)) {
      const reservation = JSON.parse(await readFile(path.join(coordination, "instances", `${instance}.json`), "utf8"));
      if (reservation.status === "released" || reservation.operation !== "test" || reservation.owner !== owner || reservation.requestId !== requestId) throw new Error("Matching exclusive test reservation required");
    }
    evidence = { schemaVersion: 1, appId, fingerprint: before.fingerprint, instance, uid, owner, requestId, at: new Date().toISOString(), checks: [] };
    for (const check of before.authored.qualification.checks) {
      evidence.checks.push((await runCheck(root, appId, check, { instance, uid })).record);
      if (!evidence.checks.at(-1).passed) break;
    }
    const after = await qualificationContext(appId, root);
    if (after.fingerprint !== before.fingerprint) evidence.sourceChanged = true;
    await mkdir(path.dirname(evidencePath), { recursive: true });
    const temporary = `${evidencePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(evidence, null, 2), { mode: 0o600 });
    await rename(temporary, evidencePath);
  } else {
    try { evidence = JSON.parse(await readFile(evidencePath, "utf8")); }
    catch { return { passed: false, appId, findings: ["Executed qualification evidence missing"] }; }
  }
  const findings = validateEvidence(appId, before.fingerprint, before.authored.qualification, evidence);
  return { passed: !findings.length, appId, scope: "dev-installed-not-release-image", instance: evidence.instance, findings, evidencePath };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const value = flag => process.argv[process.argv.indexOf(flag) + 1];
    const result = await qualifyApp(process.argv[2], { run: process.argv.includes("--run"), instance: value("--instance"), uid: value("--uid"), owner: value("--owner"), requestId: value("--request") });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.passed) process.exitCode = 1;
  } catch (error) { process.stderr.write(`qualification: ${error.message}\n`); process.exitCode = 1; }
}
