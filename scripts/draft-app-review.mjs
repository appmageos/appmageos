#!/usr/bin/env node
// Writes into an app's tests/qualification.json what the code already knows about each ability that has no
// job there yet: what it is, how it is run, its risk and the tests that name it.
//
//   just draft-app-review <appId>...      writes the drafts
//   just draft-app-review --list          what is open in every app, for handing out; writes nothing
//
// It never judges. Which test proves an ability, how its result is read back and whether something leaves the
// computer to a person or to a service stay null when the code doesn't say, and the coverage check fails on them.
// It changes no job, no fingerprint and no status that somebody wrote: `just refresh-app-review` is for those.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";
import { qualificationPlanSource, readQualificationPlan } from "./lib/app-qualification-plan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APPS = "subsystems/web-runtime/apps/";
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const NOT_ABILITIES = new Set(["app.state.read", "app.events.read", "app.menu.invoke"]);

/** What an app can do, as the coverage check counts it: every command and control but the three carriers. */
export const abilitiesOfApp = (app) => [...(app.commands || []).map((item) => ({ ...item, how: "semantic-command" })), ...(app.controls || []).map((item) => ({ ...item, how: "semantic-control" }))]
  .filter((item) => !NOT_ABILITIES.has(item.id));

// "outward" can be a message to a person or a change at a service, and some commands carry no risk at all: open.
const PERMISSION = { read: "read", "local-write": "local-write", destructive: "local-write", privileged: "privileged" };

const mentions = (text, id) => new RegExp(`(?<![\\w.-])${id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w-]|\\.\\w)`, "u").test(text);

/** The draft of one ability's job. `tests`: Map of test file -> its text. */
export function draftJob(app, ability, tests, taken = new Set()) {
  const words = ability.id.split(".");
  const short = (words.length > 1 ? words.slice(1) : words).join("-");
  const id = taken.has(short) ? ability.id.replaceAll(".", "-") : short;
  const naming = [...tests].filter(([, text]) => mentions(text, ability.id)).map(([file]) => file);
  const job = {
    id, summary: ability.description || null,
    execution: { kind: ability.how, reference: ability.id },
    // A command that checks its own result says so in the catalogue; for the others somebody names the state to read.
    verification: ability.verification === true ? { kind: "semantic-state", reference: ability.id } : null,
    permission: PERMISSION[ability.risk] || null,
    test: null,
    releaseImage: `dist/public/agent-control-evidence/${app.id}/${id}.json`,
    testsNamingIt: naming,
  };
  return job;
}

/** The fields of a job that somebody still has to decide. */
export const openFields = (job) => ["summary", "verification", "permission", "test"].filter((field) => !job[field]);

/** The app's plan with a draft for every ability that has none. The given plan is not changed. */
export function withDrafts(app, authored, { tests, sources, component }) {
  const plan = structuredClone(authored) || { schemaVersion: 1, appId: app.id, qualification: { schemaVersion: 1, checks: [] } };
  plan.operationInventory ||= { status: "draft", scope: "all-user-visible-jobs", sourceDigest: component, reviewedSources: sources, jobs: [], unsupportedJobs: [] };
  const inventory = plan.operationInventory;
  inventory.jobs ||= []; inventory.unsupportedJobs ||= [];
  const named = new Set([...inventory.jobs.map((job) => job.execution?.reference), ...inventory.unsupportedJobs.map((job) => job.semanticCapability)]);
  const taken = new Set([...inventory.jobs, ...inventory.unsupportedJobs].map((job) => job.id));
  const added = [];
  for (const ability of abilitiesOfApp(app)) {
    if (named.has(ability.id)) continue;
    const job = draftJob(app, ability, tests, taken);
    named.add(ability.id); taken.add(job.id); added.push(job); inventory.jobs.push(job);
  }
  if (!named.has("app.menu.invoke") && (app.commands || []).some((item) => item.id === "app.menu.invoke")) {
    inventory.unsupportedJobs.push({ id: "generic-menu-dispatch", summary: "Generic menu transport; the jobs are named by their own commands.", semanticCapability: "app.menu.invoke", nonJobCapability: true, reason: "It reports that a menu entry was chosen and nothing about the result." });
  }
  return { plan, added };
}

async function filesUnder(folder, wanted) {
  const found = await readdir(path.join(ROOT, folder), { recursive: true, withFileTypes: true }).catch(() => []);
  return found.filter((item) => item.isFile() && wanted.test(item.name) && !item.parentPath.includes("node_modules")).map((item) => path.relative(ROOT, path.join(item.parentPath, item.name))).sort();
}

async function factsOf(app, shared) {
  const own = path.dirname(path.dirname(qualificationPlanSource(app)));
  const tests = new Map(shared);
  for (const file of await filesUnder(`${own}/tests`, /\.(test|live)\.m?js$/u)) tests.set(file, await readFile(path.join(ROOT, file), "utf8"));
  const sources = [];
  for (const file of await filesUnder(`${own}/src`, /\.m?js$/u)) if (file !== app.component?.source) sources.push({ path: file, digest: hash(await readFile(path.join(ROOT, file))) });
  return { tests, sources, component: app.component?.source ? hash(await readFile(path.join(ROOT, app.component.source))) : null };
}

async function main(argv) {
  const { apps } = await readAgentSources(ROOT, "apps");
  const list = argv.includes("--list"), ids = argv.filter((item) => item !== "--list");
  if (!list && !ids.length) throw new Error("Name one or more apps, or --list");
  for (const id of ids) if (!apps.some((app) => app.id === id)) throw new Error(`No such app: ${id}`);
  const shared = [];
  for (const file of await filesUnder(`${APPS}system-ui-server/tests`, /\.test\.js$/u)) shared.push([file, await readFile(path.join(ROOT, file), "utf8")]);
  for (const app of apps.filter((item) => list ? !ids.length || ids.includes(item.id) : ids.includes(item.id))) {
    const { source, authored, findings } = await readQualificationPlan(ROOT, app);
    if (!source || (!authored && !/^Qualification plan missing/u.test(findings[0] || ""))) throw new Error(`${app.id}: ${findings.join("; ")}`);
    const { plan, added } = withDrafts(app, authored, await factsOf(app, shared));
    const jobs = plan.operationInventory.jobs;
    const open = (field) => jobs.filter((job) => !job[field]).length;
    const blocked = plan.operationInventory.unsupportedJobs.filter((job) => job.nonJobCapability !== true).length;
    if (!list) await writeFile(path.join(ROOT, source), `${JSON.stringify(plan, null, 2)}\n`);
    console.log(`${app.id}: ${jobs.length} jobs, ${added.length} ${list ? "without a job" : "drafted"} (${added.filter((job) => job.testsNamingIt.length).length} named in a test); open: test ${open("test")}, verification ${open("verification")}, permission ${open("permission")}, summary ${open("summary")}; not supported ${blocked}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(`draft-app-review: ${error.message}`); process.exitCode = 1; });
}
