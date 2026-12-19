#!/usr/bin/env node
// TASK-640: the one generator for what agents can do. Reads the source once (scripts/lib/
// agent-sources.mjs: os-cfg commands, RPCs, apps, UI) plus the agent's command packs and the
// guides, and writes project/agent-contracts/generated/catalogue.json. Also writes the
// app-package projections the runtime imports and the apps' generated docs.
//   node scripts/generate-agent-catalogue.mjs           write it
//   node scripts/generate-agent-catalogue.mjs --check   fail when stale, or when an enforced entry breaks a rule
// Every entry is enforced (agent-capability-catalogue-and-full-coverage.md §7). CORE names the
// slice the task corpus measures; it must exist and pass like everything else.
import { readFile, writeFile, rename, chmod, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCatalogue, enforce, guideSections } from "./lib/agent-catalogue.mjs";
import { extractAgentSources } from "./lib/agent-sources.mjs";
import { currentGenerated, noteGenerated, changedGenerated } from "./lib/generated-files.mjs";
import { isAssistantSelfService } from "../subsystems/web-runtime/apps/system-ui-server/src/core/agent-self-services.js";
import { loadSettingsSchema, schemaDrift, valueSchema } from "../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/os-config/SettingsSchema.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const generated = path.join(root, "project/agent-contracts/generated");
const target = path.join(generated, "catalogue.json");
const check = process.argv.includes("--check");
const staged = process.argv.includes("--staged"); // with --check: what is staged for the commit, not the working tree
// --check --staged: everything is generated from the staged sources in a checkout of the index, and compared there
if (check && staged && !process.env.APPMAGE_INDEX_TREE) {
  const { checkInIndexTree } = await import("./lib/generated-files.mjs");
  const code = await checkInIndexTree(root, "scripts/generate-agent-catalogue.mjs", ["--check"]);
  if (code === 0) process.stdout.write("(checked against the staged sources, generated in a checkout of the index)\n");
  process.exit(code);
}

// The capabilities the core slice and its task corpus (scripts/test/assistant-task-corpus.json) use.
export const CORE = [
  "rpc:DesktopWindowRpc.windowAction", "rpc:DesktopWindowRpc.arrangeWindows", "rpc:DesktopWindowRpc.switchWorkspace",
  "rpc:DesktopWindowRpc.setAppPinned", "rpc:DesktopWindowRpc.toggleShowDesktop",
  "rpc:DesktopAppRegistryRpc.launchApp", "rpc:AppCenterRpc.listInstalled", "rpc:AppCenterRpc.install", "rpc:AppCenterRpc.uninstall",
  "rpc:OSConfigurationRpc.setAppearanceTheme", "rpc:NotificationRpc.setDndEnabled",
  "cmd:controls set", "cmd:controls status",
  "app:org.appmage.Media:playback.open", "app:org.appmage.Media:playback.pause",
];

// One read of the source for everything below (the old separate contracts generator is gone).
const sources = await extractAgentSources({ check, staged });
const rpcMethods = sources.rpc.methods;
const apps = sources.apps.apps;
// Imported after the app-package projections are written: the registry reads them.
const { createCommandRegistry } = await import("../subsystems/web-runtime/apps/system-ui-server/src/server/ai/commands/index.js");
const registry = createCommandRegistry();
const commands = [...registry.commands.values()].map((command) => ({ ...command, inputSchema: registry.schemaOf(command.path), usage: registry.usage(command.path) }));

/** The guides: each app's own docs (index, usage) and the OS user guide, split by section. */
async function guides() {
  const out = [];
  for (const app of apps) {
    const dir = path.dirname(path.join(root, app.package?.source || ""));
    for (const name of ["index.md", "usage.md"]) {
      const file = path.join(dir, "docs", name);
      const text = await readFile(file, "utf8").catch(() => null);
      if (text) out.push(...guideSections(text, { id: `${app.id}/${name.replace(/\.md$/u, "")}`, app: app.id, path: path.relative(root, file) }));
    }
  }
  const walk = async (dir) => (await readdir(dir, { withFileTypes: true })).flatMap((d) => d.isDirectory() ? [] : [path.join(dir, d.name)])
    .concat(...await Promise.all((await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => walk(path.join(dir, d.name)))));
  for (const file of (await walk(path.join(root, "project/docs/user"))).filter((f) => f.endsWith(".md")).sort()) {
    const rel = path.relative(path.join(root, "project/docs"), file).replace(/\.md$/u, "");
    out.push(...guideSections(await readFile(file, "utf8"), { id: rel, path: path.relative(root, file) }));
  }
  return out;
}

/** The user-facing settings; fails when the schema and a group's defaults have drifted apart. */
async function settings() {
  const schema = await loadSettingsSchema();
  const out = [];
  for (const [group, spec] of Object.entries(schema.groups)) {
    const defaults = JSON.parse(await readFile(path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/server/defaults", `${group}.json`), "utf8"));
    const drift = schemaDrift(schema, group, defaults);
    if (drift.undescribed.length || drift.missing.length) {
      throw new Error(`settings-schema.json is out of step with defaults/${group}.json: ${[...drift.undescribed.map((k) => `${k} not described (add it, or to internal)`), ...drift.missing.map((k) => `${k} not in the defaults`)].join("; ")}`);
    }
    for (const [key, item] of Object.entries(spec.settings)) out.push({ group, key, spec: item, value: valueSchema(item) });
  }
  return out;
}

const catalogue = buildCatalogue({ rpcMethods, apps, commands, guides: await guides(), settings: await settings(), blocked: (id) => isAssistantSelfService(id) });
// TASK-640: every entry, not only the core slice: a new RPC, command or app command without a
// description, risk class or a way to check its change fails the build until it has one.
enforce(catalogue, ["*", ...CORE]);

/**
 * Everything a person can do through the apps' own screens reaches the backend through an RPC
 * the UI calls. Each one must be in the catalogue: usable by agents, or deliberately not (blocked,
 * agent: false, or covered by a command). A UI call to an RPC that does not exist is a broken
 * control, and fails the check too.
 */
async function uiCoverage() {
  const { execFile } = await import("node:child_process");
  const files = await new Promise((resolve, reject) => {
    execFile("git", ["ls-files", "subsystems/web-runtime/apps/*/src/client/*.js", "subsystems/web-runtime/apps/*/src/client/**/*.js"], { cwd: root, maxBuffer: 1 << 24 }, (error, out) => {
      if (error) reject(error); else resolve(out.trim().split("\n").filter(Boolean));
    });
  });
  const called = new Map();
  for (const file of files) {
    const text = await readFile(path.join(root, file), "utf8");
    for (const match of text.matchAll(/\brpc\(\s*["'`]([A-Z]\w*Rpc\.\w+)["'`]/gu)) {
      if (!called.has(match[1])) called.set(match[1], new Set());
      called.get(match[1]).add(file.split("/")[3]);
    }
  }
  const byId = new Map(catalogue.entries.filter((e) => e.source === "rpc").map((e) => [e.id.slice(4), e]));
  const report = { rpcsCalledByUi: called.size, forAgents: 0, notForAgents: {}, missing: [] };
  for (const [id, apps] of [...called].sort()) {
    const entry = byId.get(id);
    if (!entry) { report.missing.push({ rpc: id, calledFrom: [...apps].sort() }); continue; }
    if (!entry.hidden) { report.forAgents += 1; continue; }
    const why = entry.hidden.startsWith("covered") ? "covered by a command" : entry.hidden.startsWith("blocked") ? "the Assistant's own controls" : "agent: false";
    report.notForAgents[why] = (report.notForAgents[why] || 0) + 1;
  }
  return report;
}
const ui = await uiCoverage();
if (ui.missing.length) {
  throw new Error(`UI controls call RPC methods that do not exist:\n${ui.missing.map((m) => `  ${m.rpc} (from ${m.calledFrom.join(", ")})`).join("\n")}`);
}
catalogue.coverage.ui = ui;

// entries: what agents find and run. sources: the facts they come from, for the tools that
// check apps and the runtime's exact RPC inputs (formerly rpc/cli/apps/ui.json).
const document = { schemaVersion: 2, generator: "scripts/generate-agent-catalogue.mjs", enforced: CORE, coverage: catalogue.coverage,
  apps: catalogue.apps, entries: catalogue.entries, problems: catalogue.problems, sources };
const rendered = `${JSON.stringify(document, null, 2)}\n`;
if (check) {
  const current = await currentGenerated(root, target, { staged });
  if (current !== rendered) throw new Error(`catalogue.json is ${staged ? "not staged as generated" : "stale"}; run 'just agent-catalogue'${staged ? " and git add what it lists" : ""}`);
  process.stdout.write(`catalogue.json and the generated files are current${staged ? " in what is staged" : ""}\n`);
} else {
  await noteGenerated(root, target, rendered);
  await writeFile(`${target}.tmp`, rendered, { mode: 0o644 });
  await chmod(`${target}.tmp`, 0o644);
  await rename(`${target}.tmp`, target);
  process.stdout.write(`${JSON.stringify(catalogue.coverage)}\n`);
  // every file this run changed: stage them all (a commit once took the catalogue without the backend projection)
  if (changedGenerated.length) process.stdout.write(`changed (git add all of them): ${changedGenerated.join(" ")}\n`);
}
