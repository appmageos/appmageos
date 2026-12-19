#!/usr/bin/env node
// Source-only evidence: literal app/subcomponent RPC calls versus explicit
// generated ownership. Never infer a permission or semantic job from a call.
import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";

const execFileAsync = promisify(execFile);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const inside = (candidate, directory) => candidate.startsWith(`${directory}${path.sep}`);

export function extractLiteralRpcCalls(source) {
  const calls = [];
  const pattern = /\b(?:rpc|callRpc)\(\s*["'`]([A-Za-z][A-Za-z0-9]*Rpc\.[A-Za-z][A-Za-z0-9]*)["'`]/gu;
  for (const match of source.matchAll(pattern)) {
    const lineStart = source.lastIndexOf("\n", match.index) + 1;
    const prefix = source.slice(lineStart, match.index).trimStart();
    if (prefix.startsWith("//") || prefix.startsWith("*") || prefix.startsWith("/*")) continue;
    const line = source.slice(0, match.index).split("\n").length;
    calls.push({ id: match[1], line });
  }
  return calls;
}

export function extractStaticRelativeImports(source) {
  const imports = [];
  const pattern = /(?:^|\n)\s*import\s+(?:[^;\n]*?\s+from\s*)?["'](\.[^"']+)["']/gu;
  for (const match of source.matchAll(pattern)) imports.push(match[1]);
  return imports;
}

export async function auditAppRpcUsage(app, methods, options = {}) {
  const repositoryRoot = options.repositoryRoot || root;
  const packageName = app.package?.name;
  if (packageName && (!/^[a-z0-9][a-z0-9-]*$/u.test(packageName)
    || app.package.source !== `subsystems/web-runtime/apps/${packageName}/app.json`)) throw new Error(`${app.id}: invalid package provenance`);
  const clientDirectory = path.join(repositoryRoot, packageName
    ? `subsystems/web-runtime/apps/${packageName}/src/client`
    : "subsystems/web-runtime/apps/system-ui-server/src/client/components");
  const componentDirectory = packageName ? path.join(clientDirectory, "components") : clientDirectory;
  const tracked = options.tracked || null;
  const source = app.component?.source;
  if (!source) return { appId: app.id, coverage: "component-source-not-detected", files: 0, calls: [], findings: [] };
  const entrypoint = path.resolve(repositoryRoot, source);
  if (!inside(entrypoint, componentDirectory)) throw new Error(`${app.id}: component source escapes client components`);
  const pending = [entrypoint];
  const visited = new Set();
  const calls = new Map();
  const findings = [];
  const methodById = new Map(methods.map(method => [method.id, method]));
  while (pending.length) {
    const file = pending.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    const relative = path.relative(repositoryRoot, file).split(path.sep).join("/");
    if (tracked && !tracked.has(relative)) {
      findings.push(`${relative}: imported source is not Git-declared`);
      continue;
    }
    let contents;
    try {
      const canonical = await realpath(file);
      if (!inside(canonical, clientDirectory)) throw Object.assign(new Error("Source escapes app client"), { code: "SOURCE_ESCAPE" });
      contents = await readFile(canonical, "utf8");
    }
    catch (error) { findings.push(`${relative}: source unreadable (${error.code || "ERROR"})`); continue; }
    for (const call of extractLiteralRpcCalls(contents)) {
      const key = `${call.id}@${relative}:${call.line}`;
      calls.set(key, { id: call.id, source: relative, line: call.line });
    }
    for (const specifier of extractStaticRelativeImports(contents)) {
      const imported = path.resolve(path.dirname(file), specifier.endsWith(".js") ? specifier : `${specifier}.js`);
      // Generic shared shell/core code is not owned by each importing app.
      if (inside(imported, clientDirectory) && !inside(imported, path.join(componentDirectory, "app-shell"))
        && !["ComponentBase.js", "DesktopComponentBase.js"].includes(path.basename(imported))) pending.push(imported);
    }
  }
  const observed = [...calls.values()].sort((a, b) => a.id.localeCompare(b.id) || a.source.localeCompare(b.source) || a.line - b.line);
  for (const call of observed) {
    const method = methodById.get(call.id);
    if (!method) findings.push(`${call.id}: no generated decorated RPC method (${call.source}:${call.line})`);
    else if (method.agentScope === "global") continue;
    else if (!method.ownerApps?.includes(app.id) || !app.rpc?.includes(call.id)) {
      findings.push(`${call.id}: literal call is not owned by ${app.id} (${call.source}:${call.line})`);
    }
  }
  return { appId: app.id, coverage: "static-imports-and-literal-rpc-calls-only", files: visited.size, calls: observed, findings: [...new Set(findings)].sort() };
}

export async function auditAllAppRpcUsage(apps, methods, options = {}) {
  const ordered = [...apps].sort((a, b) => a.id.localeCompare(b.id));
  const results = await Promise.all(ordered.map(app => auditAppRpcUsage(app, methods, options)));
  return { schemaVersion: 1, apps: results, totalApps: results.length,
    cleanApps: results.filter(item => item.findings.length === 0).length,
    literalCalls: results.reduce((count, item) => count + item.calls.length, 0) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [sources, git] = await Promise.all([
      readAgentSources(root),
      execFileAsync("git", ["ls-files", "-z", "subsystems/web-runtime/apps"], { cwd: root })
    ]);
    const tracked = new Set(git.stdout.split("\0").filter(Boolean));
    const report = await auditAllAppRpcUsage(sources.apps.apps, sources.rpc.methods, { tracked });
    if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      process.stdout.write(`Literal app RPC ownership: ${report.cleanApps}/${report.totalApps} built-ins clean across ${report.literalCalls} observed call sites (static imports only).\n`);
      for (const app of report.apps.filter(item => item.findings.length)) {
        process.stdout.write(`- ${app.appId}: ${app.findings.length} finding(s)\n`);
        for (const finding of app.findings.slice(0, 8)) process.stdout.write(`  ${finding}\n`);
        if (app.findings.length > 8) process.stdout.write(`  … ${app.findings.length - 8} more; use --json\n`);
      }
    }
    if (process.argv.includes("--check") && report.cleanApps !== report.totalApps) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`Agent RPC usage audit failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
