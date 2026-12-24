#!/usr/bin/env node
// What an installed app can reach, reviewed in one place (TASK-1005, app-spec §11.1.2).
//
// project/agent-contracts/sandbox-reach.policy.json lists, each entry with its reason:
//   unit               every setting of an app backend's service unit (paths one per entry);
//   environment        every variable the backend gets, with the values it may have;
//   silentPermissions  every permission an app gets without the person being asked, and the RPC
//                      methods each one opens;
//   unitStarters       every file that starts a transient unit (systemd-run), with how often;
//   userUnits          every unit and drop-in of the person's service manager the OS ships.
// This fails the build (and `just sync`) when the code and that list differ in either direction:
//   - app-runtime/AppSandbox.js renders a unit with a setting that is not listed, lacks a listed
//     one, or renders different units for different apps;
//   - a file starts a transient unit, or a user unit is shipped, that is not listed: none of them may
//     run an installed app's code, whatever name it has;
//   - another file makes an app's unit, or the backend host starts one that AppSandbox.js did not write;
//   - a permission is granted without a question, or a method carries such a permission, unreviewed;
//   - a manifest in this repository (built-in, starter or sample app) declares a permission the
//     vocabulary does not accept.
// Run: node scripts/check-sandbox-reach.mjs
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { sandboxArgs } from "../subsystems/web-runtime/apps/system-ui-server/src/server/app-runtime/AppSandbox.js";
import { APP_PERMISSIONS, grantablePermissions, normalizeRequested } from "../subsystems/web-runtime/apps/system-ui-server/src/server/permissions/AppPermissions.js";
import { fullAppStarter } from "../subsystems/web-runtime/apps/system-ui-server/src/server/creations/AppStarters.js";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const POLICY_PATH = "project/agent-contracts/sandbox-reach.policy.json";
const SERVER = "subsystems/web-runtime/apps/system-ui-server/src/server";
const DEFINITION = `${SERVER}/app-runtime/AppSandbox.js`;
const HOST = `${SERVER}/app-runtime/AppBackendHost.js`;

/** Settings whose value is a list of paths or groups: reviewed one by one. */
const LISTS = new Set(["TemporaryFileSystem", "BindReadOnlyPaths", "BindPaths", "InaccessiblePaths", "ReadOnlyPaths", "ReadWritePaths", "ExecPaths", "NoExecPaths"]);

const PLACES = { socketPath: "/s/app.sock", sdkRoot: "/s/sdk", runtime: "/s/runtime", idleMs: 60_000, description: "d" };

/** Very different apps; what they may reach must come out the same. */
export function sampleApps() {
  const every = grantablePermissions().map((tag) => {
    const { scope } = APP_PERMISSIONS[tag];
    return scope === "domains" ? `${tag}:api.example.org` : scope === "setting" ? `${tag}:appearance` : tag;
  });
  const app = (id, version, permissions, grants, trust) => ({ id, version, trust, grants, root: `/s/packages/${id}`, dataFolder: `/s/data/${id}`, manifest: { id, permissions, backend: { mode: "proxy", entry: "src/server/main.js" } } });
  return [
    app("local.sample.Water", "9-9.8.7", [], [], "local"),
    app("com.example.Everything", "7-2.0.0", every, every, "store"),
    app("org.example.Asks", "3-1.1.0", every, [], "side-loaded"),
    app("org.example.OldNetwork", "2-1.0.0", ["network"], ["network"], "side-loaded"),
  ];
}

/** One rendered unit as { unit: [setting], environment: { name: value } }, with the app's own values named. */
export function reachOf(app, render = sandboxArgs) {
  const args = render(app, PLACES);
  const named = (text) => [[app.root, "{package}"], [app.dataFolder, "{data}"], [PLACES.sdkRoot, "{sdk}"], [PLACES.runtime, "{runtime}"], [PLACES.socketPath, "{socket}"], [app.id, "{id}"], [app.version, "{version}"]]
    .reduce((out, [value, name]) => out.split(value).join(name), text);
  const split = args.indexOf("--");
  const unit = [];
  for (const arg of args.slice(0, split)) {
    const setting = arg.replace(/^--property=/u, "");
    const at = setting.indexOf("=");
    const name = setting.slice(0, at);
    if (arg.startsWith("--property=") && LISTS.has(name)) unit.push(...setting.slice(at + 1).split(" ").filter(Boolean).map((value) => `${name}=${named(value)}`));
    else if (!/^--(?:unit|description)=/u.test(arg)) unit.push(named(setting));
  }
  const command = args.slice(split + 1);
  const environment = {};
  let next = 2;
  for (; /^[A-Z_]+=/u.test(command[next] || ""); next += 1) environment[command[next].split("=", 1)[0]] = command[next].slice(command[next].indexOf("=") + 1);
  // `env -i` first: without it the unit would inherit the session's environment.
  unit.push(`command=${named([...command.slice(0, 2), ...command.slice(next)].join(" "))}`);
  for (const [name, value] of Object.entries(environment)) environment[name] = value === app.id ? "{id}" : value === app.version ? "{version}" : value;
  return { unit, environment };
}

const reasoned = (value) => typeof value === "string" && value.trim().length >= 10;

/** Differences between what the code gives an app and the reviewed policy (exported for the test). */
export function problemsOf(policy, { apps = sampleApps(), render = sandboxArgs, permissions = APP_PERMISSIONS, methods = [] } = {}) {
  const problems = [];
  const listed = policy.unit || {};
  const variables = policy.environment || {};
  for (const app of apps) {
    const { unit, environment } = reachOf(app, render);
    for (const setting of unit) if (!Object.hasOwn(listed, setting)) problems.push(`${app.id}: the unit has "${setting}", which is not in the policy`);
    for (const setting of Object.keys(listed)) if (!unit.includes(setting)) problems.push(`${app.id}: the unit lacks "${setting}", which the policy lists`);
    for (const [name, value] of Object.entries(environment)) {
      if (!variables[name]?.values?.includes(value)) problems.push(`${app.id}: the environment has ${name}=${value}, which is not in the policy`);
    }
    for (const name of Object.keys(variables)) if (!Object.hasOwn(environment, name)) problems.push(`${app.id}: the environment lacks ${name}, which the policy lists`);
  }
  for (const [setting, why] of Object.entries(listed)) if (!reasoned(why)) problems.push(`policy unit "${setting}": say why`);
  for (const [name, entry] of Object.entries(variables)) if (!reasoned(entry?.why)) problems.push(`policy environment ${name}: say why`);

  const silent = policy.silentPermissions || {};
  for (const [name, spec] of Object.entries(permissions)) {
    if (spec.grantable === false || spec.prompt) {
      if (Object.hasOwn(silent, name)) problems.push(`policy silentPermissions "${name}": the permission is asked for (or never granted); remove the entry`);
      continue;
    }
    const entry = silent[name];
    if (!entry) { problems.push(`permission "${name}" is granted without asking and is not in the policy: set prompt: true, or add it with its reason and methods`); continue; }
    if (!reasoned(entry.why)) problems.push(`policy silentPermissions "${name}": say why`);
    const opens = methods.filter((m) => m.permission === name).map((m) => m.id).sort();
    for (const id of opens) if (!entry.methods?.includes(id)) problems.push(`${id} carries "${name}", which apps get without asking: review it, then list it in the policy`);
    for (const id of entry.methods || []) if (!opens.includes(id)) problems.push(`policy silentPermissions "${name}": no method ${id} carries it`);
  }
  for (const name of Object.keys(silent)) if (!Object.hasOwn(permissions, name)) problems.push(`policy silentPermissions "${name}": no such permission`);
  return [...new Set(problems)];
}

/** Problems in one source file: only the definition writes an app's unit (exported for the test). */
export function scanSource(file, text) {
  if (file === DEFINITION) return [];
  const problems = [];
  if (/appmage-app-(?:\$\{|%|@|["'`]\s*\+)/u.test(text) || /\bUNIT_PREFIX\b[\s\S]*from\s+["'][^"']*AppSandbox\.js/u.test(text)) problems.push(`${file}: names an app's unit itself; use ${DEFINITION}`);
  if (/(?:^|\/)appmage-app-[^/]*\.(?:service|socket)$/u.test(file)) problems.push(`${file}: an app's unit is written only by ${DEFINITION}`);
  if (file === HOST) {
    const starts = [...text.matchAll(/["']systemd-run["']\s*,\s*([^\n]{0,20})/gu)];
    if (starts.length !== 1 || !starts[0][1].startsWith("sandboxArgs(app, ")) problems.push(`${file}: must start backends with exactly sandboxArgs(app, ...)`);
  }
  return problems;
}

/** How often a file starts a transient unit; comment lines don't count. */
export const unitStarts = (text) => text.split("\n").filter((line) => !/^\s*(?:\/\/|#(?!!)|\*|\/\*)/u.test(line))
  .reduce((count, line) => count + (line.match(/systemd-run|StartTransientUnit/gu) || []).length, 0);

const UNIT_FILE = /\/systemd\/user\/[^/]+(?:\.(?:service|socket|timer|path|scope|slice)|\.d\/[^/]+\.conf)$/u;

/** The units of the person's service manager: shipped in place, or put there by the install script. */
export function userUnitsIn(files, installScript) {
  const installed = [...installScript.matchAll(/"\$(source_dir|whatsapp_bridge_dir)\/([^"]+)" "\$root\/usr\/lib\/systemd\/user\//gu)]
    .map(([, from, name]) => `subsystems/web-runtime/apps/${from === "source_dir" ? "user-session-server" : "whatsapp-bridge"}/${name}`);
  return [...new Set([...files.filter((file) => UNIT_FILE.test(file)), ...installed])].sort();
}

/** Differences between two lists of files and the policy: starters { file: count }, units [file]. */
export function listProblems(policy, { starters, units }) {
  const problems = [];
  const known = policy.unitStarters || {};
  for (const [file, calls] of Object.entries(starters)) {
    if (!known[file]) problems.push(`${file} starts a transient unit and is not in the policy (unitStarters): say what it runs; an installed app's code runs only through ${DEFINITION}`);
    else if (known[file].calls !== calls) problems.push(`${file} names systemd-run ${calls} times, the policy says ${known[file].calls}: review the change, then update it`);
  }
  for (const [file, entry] of Object.entries(known)) {
    if (!starters[file]) problems.push(`policy unitStarters "${file}": it starts no unit`);
    if (!reasoned(entry?.why)) problems.push(`policy unitStarters "${file}": say why`);
  }
  for (const file of units) if (!Object.hasOwn(policy.userUnits || {}, file)) problems.push(`${file} is a unit of the person's service manager and is not in the policy (userUnits): say what it runs`);
  for (const [file, why] of Object.entries(policy.userUnits || {})) {
    if (!units.includes(file)) problems.push(`policy userUnits "${file}": no such unit`);
    if (!reasoned(why)) problems.push(`policy userUnits "${file}": say why`);
  }
  return problems;
}

/** A manifest's permissions as the vocabulary sees them. */
export function manifestProblems(file, permissions) {
  return (Array.isArray(permissions) ? permissions : []).flatMap((value) => {
    try { normalizeRequested([value]); return []; } catch (error) { return [`${file}: ${error.message}`]; }
  });
}

async function run() {
  const problems = [];
  const { stdout } = await promisify(execFile)("git", ["ls-files", "-co", "--exclude-standard", "--", "subsystems", "mkosi.extra", "scripts"], { cwd: root, maxBuffer: 1 << 28 });
  const files = stdout.split("\n").filter(Boolean);
  const policy = JSON.parse(await readFile(path.join(root, POLICY_PATH), "utf8"));
  const rpc = await readAgentSources(root, "rpc");
  problems.push(...problemsOf(policy, { methods: rpc.methods }));
  const starters = {};
  for (const file of files) {
    if (/(^|\/)(node_modules|vendor|dist|target|tests?)\/|\.transpiled\.|\.test\./u.test(file) || !/\.(?:m?js|cjs|py|rs|sh|service|socket|timer|path)$|^mkosi\.extra\/.*\/[^/.]+$/u.test(file) || file === "scripts/check-sandbox-reach.mjs") continue;
    const text = await readFile(path.join(root, file), "utf8").catch(() => "");
    problems.push(...scanSource(file, text));
    const calls = unitStarts(text);
    if (calls) starters[file] = calls;
  }
  const units = userUnitsIn(files, await readFile(path.join(root, "scripts/install-user-session-server.sh"), "utf8"));
  // The public source leaves a few of our own tools out; an entry for a file that is not there says nothing in that copy.
  const complete = await access(path.join(root, "scripts/public-export/export.mjs")).then(() => true, () => false);
  if (!complete) for (const file of Object.keys(policy.unitStarters || {})) if (!files.includes(file)) delete policy.unitStarters[file];
  problems.push(...listProblems(policy, { starters, units }));
  let manifests = 0;
  for (const file of files.filter((name) => /(^|\/)app\.json$/u.test(name))) {
    manifests += 1;
    problems.push(...manifestProblems(file, JSON.parse(await readFile(path.join(root, file), "utf8")).permissions));
  }
  problems.push(...manifestProblems("the app starter (AppStarters.js)", JSON.parse(fullAppStarter({ id: "local.sample.Starter", name: "Starter" })["app.json"]).permissions));
  if (problems.length) {
    process.stderr.write(`What an installed app can reach (scripts/check-sandbox-reach.mjs, ${POLICY_PATH}):\n${problems.map((p) => `  ${p}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`Installed apps: one sandbox (${Object.keys(policy.unit).length} settings), ${Object.keys(policy.silentPermissions).length} permissions granted without asking, ${manifests} manifests, ${units.length} user units and ${Object.keys(starters).length} files that start units, all as reviewed.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await run();
