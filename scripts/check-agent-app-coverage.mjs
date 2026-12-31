#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, readFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {readQualificationPlan} from "./lib/app-qualification-plan.mjs";
import { askedProblems, closedProblems } from "./lib/asked-and-closed-jobs.mjs";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// The version being built, from the one file that names it.
const release = readFileSync(path.join(repositoryRoot, "mkosi.version"), "utf8").trim();
const hash = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const jobIdPattern = /^[a-z][a-z0-9._-]+$/u;
const executionKinds = new Set(["command", "rpc", "semantic-command", "semantic-control", "ui-fallback"]);
const verificationKinds = new Set(["command", "rpc", "semantic-state", "reviewed-ui"]);
const permissionKinds = new Set(["read", "local-write", "external-write", "communication", "destructive", "privileged"]);

async function declaredFile(root, relative, tracked) {
  if (typeof relative !== "string" || !relative || path.isAbsolute(relative) || relative.includes("\\") || relative.split("/").includes("..")) {
    throw new Error("must be a repository-relative file path");
  }
  const candidate = await realpath(path.join(root, relative));
  if (!candidate.startsWith(`${root}${path.sep}`) || !(await stat(candidate)).isFile()) throw new Error("must resolve to a regular file inside the repository");
  if (tracked) await execFileAsync("git", ["ls-files", "--error-unmatch", relative], { cwd: root });
  return candidate;
}

async function sourceDigest(root, relative, tracked) {
  return hash(await readFile(await declaredFile(root, relative, tracked)));
}

async function evidenceFile(root, relative) {
  if (typeof relative !== "string" || !relative.startsWith("dist/public/agent-control-evidence/") || relative.includes("\\") || relative.split("/").includes("..")) {
    throw new Error("must be a relative release evidence path under dist/public/agent-control-evidence");
  }
  const candidate = await realpath(path.join(root, relative));
  if (!(await stat(candidate)).isFile()) throw new Error("release evidence must be a regular file");
  return candidate;
}

async function imageDigest(imagePath) {
  const target = await realpath(imagePath);
  if (!(await stat(target)).isFile()) throw new Error("release image must be a regular file");
  const checksum = createHash("sha256");
  for await (const chunk of createReadStream(target)) checksum.update(chunk);
  return `sha256:${checksum.digest("hex")}`;
}

function contractExists(app, kind, reference, contracts) {
  if (kind === "command") return (app.commandCategories || []).some(category => reference === category || reference.startsWith(`${category} `)) && contracts.cli.commands.some(item => item.path === reference);
  if (kind === "rpc") return (app.rpc || []).includes(reference) && contracts.rpc.methods.some(item => item.id === reference && item.ownerApps?.includes(app.id));
  if (kind === "semantic-command") return app.commands.some(item => item.id === reference);
  if (kind === "semantic-control") return app.controls.some(item => item.id === reference);
  if (kind === "ui-fallback") return contracts.ui.batches.some(item => item.id === reference && item.semantic === true);
  if (kind === "semantic-state") return app.commands.some(item => item.id === reference) || (app.states || []).some(item=>item.id===reference) || app.controls.some(item => item.id === reference);
  if (kind === "reviewed-ui") return contracts.ui.batches.some(item => item.id === reference && item.semantic === true);
  return false;
}

function contractValue(app, kind, reference, contracts) {
  if (kind === "command") return contracts.cli.commands.find(item => item.path === reference);
  if (kind === "rpc") return contracts.rpc.methods.find(item => item.id === reference);
  if (kind === "semantic-command") return app.commands.find(item => item.id === reference);
  if (kind === "semantic-control") return app.controls.find(item => item.id === reference);
  if (kind === "ui-fallback" || kind === "reviewed-ui") return contracts.ui.batches.find(item => item.id === reference && item.semantic === true);
  if (kind === "semantic-state") return app.commands.find(item => item.id === reference) || (app.states || []).find(item=>item.id===reference) || app.controls.find(item => item.id === reference);
  return null;
}

export async function auditApp(app, contracts, options = {}) {
  const root = options.repositoryRoot || repositoryRoot;
  const tracked = options.requireTracked !== false;
  const findings = [];
  let inventory = app.package ? null : app.guidance?.operationInventory || null;
  let planSource=null;
  if(app.package || !inventory) {
    const loaded=await readQualificationPlan(root,app,{resolveFile:relative=>declaredFile(root,relative,tracked)});
    findings.push(...loaded.findings);
    inventory=loaded.authored?.operationInventory || null;
    planSource=loaded.source;
  }
  if(app.package) {
    if(app.docs?.format!=="markdown" || app.docs.source!==app.guidanceSource) findings.push("canonical Markdown guidance missing");
  } else if (!app.guidance || app.guidance.appId !== app.id) findings.push("authored guidance missing or appId mismatched");
  if (!inventory) return { appId: app.id, reviewedJobs: 0, findings: [...findings, "operation inventory missing"] };
  if (inventory.status !== "reviewed") findings.push("operation inventory is not reviewed");
  if (inventory.scope !== "all-user-visible-jobs") findings.push("operation inventory does not claim exhaustive user-visible scope");
  if (!digestPattern.test(inventory.sourceDigest || "")) findings.push("owning component source digest missing or malformed");
  if (!Array.isArray(inventory.jobs) || inventory.jobs.length === 0) findings.push("reviewed supported jobs are empty");
  if (!Array.isArray(inventory.reviewedSources)) findings.push("reviewedSources must be an explicit array");
  if (!Array.isArray(inventory.unsupportedJobs)) findings.push("unsupportedJobs must be an explicit array");
  if (app.component?.source) {
    try {
      const actual = await sourceDigest(root, app.component.source, tracked);
      if (inventory.sourceDigest !== actual) findings.push("owning component source review is stale");
    } catch (error) { findings.push(`owning component source invalid: ${error.message}`); }
  } else findings.push("owning component source is not detected");
  for (const source of Array.isArray(inventory.reviewedSources) ? inventory.reviewedSources : []) {
    if (!source || !digestPattern.test(source.digest || "")) { findings.push("reviewed subcomponent source digest missing or malformed"); continue; }
    try { if (await sourceDigest(root, source.path, tracked) !== source.digest) findings.push(`reviewed source stale: ${source.path}`); }
    catch (error) { findings.push(`reviewed source invalid: ${source.path || "(missing)"}: ${error.message}`); }
  }
  const ids = new Set();
  const accountedSemanticCapabilities = new Set();
  for (const job of Array.isArray(inventory.jobs) ? inventory.jobs : []) {
    if (!job || !jobIdPattern.test(job.id || "")) { findings.push("job ID missing or malformed"); continue; }
    if (ids.has(job.id)) findings.push(`duplicate job ID: ${job.id}`);
    ids.add(job.id);
    if (["semantic-command", "semantic-control"].includes(job.execution?.kind)) accountedSemanticCapabilities.add(job.execution.reference);
    if (!job.summary || typeof job.summary !== "string") findings.push(`${job.id}: semantic outcome summary missing`);
    if (!permissionKinds.has(job.permission)) findings.push(`${job.id}: permission class missing or invalid`);
    for (const [field, allowed] of [["execution", executionKinds], ["verification", verificationKinds]]) {
      const target = job[field];
      if (!target || !allowed.has(target.kind) || typeof target.reference !== "string" || !contractExists(app, target.kind, target.reference, contracts)) {
        findings.push(`${job.id}: ${field} must resolve to an exact generated contract`);
      }
    }
    let testDigest = null;
    let guidanceDigest = null;
    let planDigest=null;
    try { testDigest = await sourceDigest(root, job.test, tracked); }
    catch (error) { findings.push(`${job.id}: test invalid: ${error.message}`); }
    try { guidanceDigest = await sourceDigest(root, app.guidanceSource, tracked); }
    catch (error) { findings.push(`${job.id}: guidance invalid: ${error.message}`); }
    if(app.package) {
      try {planDigest=await sourceDigest(root,planSource,tracked);}
      catch(error) {findings.push(`${job.id}: qualification plan invalid: ${error.message}`);}
    }
    const executionContract = contractValue(app, job.execution?.kind, job.execution?.reference, contracts);
    const verificationContract = contractValue(app, job.verification?.kind, job.verification?.reference, contracts);
    findings.push(...askedProblems(job, executionContract, contracts.rpc?.methods));
    const executionDigest = executionContract ? hash(JSON.stringify(executionContract)) : null;
    const verificationDigest = verificationContract ? hash(JSON.stringify(verificationContract)) : null;
    if (options.phase === "prebuild") continue;
    try {
      // Installed results are produced *after* the image exists; they are
      // local release artifacts, not inputs that must already be in Git.
      const result = JSON.parse(await readFile(await evidenceFile(root, job.releaseImage), "utf8"));
      if (result.schemaVersion !== 1 || result.release !== release || result.appId !== app.id || result.jobId !== job.id || result.status !== "passed" || !digestPattern.test(result.imageDigest || "")) {
        findings.push(`${job.id}: installed-image result identity/status invalid`);
      }
      if (options.imageDigest && result.imageDigest !== options.imageDigest) findings.push(`${job.id}: installed result does not match the actual release image`);
      if (result.permission !== job.permission || result.verification?.passed !== true || !digestPattern.test(result.verification?.evidenceDigest || "")) {
        findings.push(`${job.id}: installed verification/permission evidence invalid`);
      }
      if (result.evidenceDigests?.component !== inventory.sourceDigest || result.evidenceDigests?.test !== testDigest || result.evidenceDigests?.guidance !== guidanceDigest || result.evidenceDigests?.execution !== executionDigest || result.evidenceDigests?.verification !== verificationDigest || result.execution?.kind !== job.execution?.kind || result.execution?.reference !== job.execution?.reference || result.verification?.kind !== job.verification?.kind || result.verification?.reference !== job.verification?.reference) {
        findings.push(`${job.id}: installed result is stale against current review or contract path`);
      }
      if(app.package && result.evidenceDigests?.plan!==planDigest) findings.push(`${job.id}: installed result is stale against qualification plan`);
    } catch (error) { findings.push(`${job.id}: installed-image result invalid: ${error.message}`); }
  }
  for (const excluded of Array.isArray(inventory.unsupportedJobs) ? inventory.unsupportedJobs : []) {
    if (!excluded || !jobIdPattern.test(excluded.id || "") || ids.has(excluded.id)) {
      findings.push("unsupported job ID missing, malformed or duplicate");
      continue;
    }
    ids.add(excluded.id);
    if (!excluded.summary || !excluded.reason) findings.push(`${excluded.id}: unsupported goal and reason required`);
    if (excluded.closed !== undefined) findings.push(...closedProblems(excluded, contracts.rpc?.methods, (file) => readFileSync(path.join(root, file), "utf8")));
    else if (excluded.nonJobCapability === true) {
      if (excluded.semanticCapability !== "app.menu.invoke") findings.push(`${excluded.id}: only generic app.menu.invoke may be a non-job capability`);
    } else {
      findings.push(`${excluded.id}: unsupported user job blocks release qualification`);
    }
    if (excluded.semanticCapability) {
      const semanticIds = new Set([...(app.commands || []), ...(app.controls || [])].map(item => item.id));
      if (!semanticIds.has(excluded.semanticCapability)) findings.push(`${excluded.id}: unsupported semantic capability is not generated`);
      else accountedSemanticCapabilities.add(excluded.semanticCapability);
    }
  }
  for (const capability of [...(app.commands || []), ...(app.controls || [])]) {
    if(capability.kind==="feature-query" && ["app.state.read","app.events.read"].includes(capability.id)) continue;
    if (!accountedSemanticCapabilities.has(capability.id)) findings.push(`unreviewed semantic capability: ${capability.id}`);
  }
  return { appId: app.id, reviewedJobs: Array.isArray(inventory.jobs) ? inventory.jobs.length : 0, findings };
}

export async function auditApps(apps, contracts, options = {}) {
  if (!Array.isArray(apps) || apps.length === 0) throw new Error("nonempty authoritative application registry required");
  const ids = apps.map(app => app.id);
  if (new Set(ids).size !== ids.length) throw new Error("duplicate app IDs in generated registry contract");
  const results = await Promise.all([...apps].sort((a, b) => a.id.localeCompare(b.id)).map(app => auditApp(app, contracts, options)));
  return { schemaVersion: 1, release, apps: results, totalApps: results.length, qualifiedApps: results.filter(item => item.findings.length === 0).length };
}

const invokedAsCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  try {
    const root = repositoryRoot;
    const contracts = await readAgentSources(root);
    const { BUILTIN_APPS } = await import(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopAppRegistryService.js"));
    const registryIds = BUILTIN_APPS.map(item => item.id).sort();
    const generatedIds = contracts.apps.apps.map(item => item.id).sort();
    if (JSON.stringify(registryIds) !== JSON.stringify(generatedIds)) throw new Error("generated apps do not match authoritative BUILTIN_APPS registry");
    const prebuildMode = process.argv.includes("--prebuild");
    const releaseMode = process.argv.includes("--release");
    if (prebuildMode && releaseMode) throw new Error("choose --prebuild or --release, not both");
    const reportOnly = process.argv.includes("--report-only");
    if (reportOnly && !prebuildMode) throw new Error("--report-only requires --prebuild");
    const imageIndex = process.argv.indexOf("--image");
    const releaseImage = imageIndex >= 0 ? process.argv[imageIndex + 1] : null;
    if (releaseMode && !releaseImage) throw new Error("--release requires --image <built-image-path>");
    const report = await auditApps(contracts.apps.apps, contracts, {
      repositoryRoot: root, phase: prebuildMode ? "prebuild" : "installed",
      imageDigest: releaseImage ? await imageDigest(path.resolve(root, releaseImage)) : null
    });
    if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      process.stdout.write(`Agent app control coverage: ${report.qualifiedApps}/${report.totalApps} built-ins qualified for ${prebuildMode ? "prebuild" : release}.\n`);
      for (const app of report.apps.filter(item => item.findings.length)) process.stdout.write(`- ${app.appId}: ${app.findings.join("; ")}\n`);
    }
    if ((prebuildMode || releaseMode) && report.qualifiedApps !== report.totalApps) {
      if (reportOnly) process.stderr.write("WARNING: incomplete app command coverage must be recorded in release notes.\n");
      else process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`Agent app control coverage invalid: ${error.message}\n`);
    process.exitCode = 1;
  }
}
