#!/usr/bin/env node
// Every app's live checks on one instance, app by app: just test-apps-live --instance <n> [--app <id>] [--changed] [--rerun].
// The checks are the ones in each app's tests/qualification.json and are run by qualify-app.mjs's own runCheck.
// "Not run" is never "passed": exit 0 only when everything passed, 1 when something failed, 3 when only
// something was not run, 2 for wrong use.
// Before a merge, without an instance: just test-apps-live --scripts --since <branch it merges into>
// names every new or changed ability that no live check covers.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOGUE_PATH, readAgentSources } from "./lib/agent-catalogue-sources.mjs";
import { readQualificationPlan } from "./lib/app-qualification-plan.mjs";
import { abilitiesOfApp } from "./draft-app-review.mjs";
import { ROOT, qualificationContext, runCheck } from "./qualify-app.mjs";
import { keptChecks, readResults, resultFile, saveCheck } from "./lib/app-live-results.mjs";
import { WAYS } from "./test/live-app.mjs";
import { readRan, rowsByWay } from "./lib/live-ran.mjs";
import { FILLED } from "./lib/app-live-results.mjs";

const exec = promisify(execFile);
const APPS = "subsystems/web-runtime/apps/";

/** The folder an app's own code is in. */
export const folderOf = (app) => app.package?.name || (app.component?.source?.startsWith(APPS) ? app.component.source.slice(APPS.length).split("/")[0] : null);

/**
 * The apps a change touches. A file in an app's own folder counts for that app; anything else that ends
 * up on the system counts for all of them. Text for people and the generated catalogue change no app.
 */
export function appsChanged(files, apps) {
  const byFolder = new Map(apps.map((app) => [folderOf(app), app.id]));
  const found = new Set();
  for (const file of files) {
    if (file.endsWith(".md") || file.startsWith("project/") || file === ".gitignore") continue;
    const own = file.startsWith(APPS) ? byFolder.get(file.slice(APPS.length).split("/")[0]) : null;
    if (!own) return { all: true, because: file, ids: apps.map((app) => app.id) };
    found.add(own);
  }
  return { all: false, because: null, ids: [...found] };
}

/** The abilities of an app: what its commands and controls say it can do, and the jobs somebody wrote down for it. */
export function abilitiesOf(app, authored) {
  const jobs = authored?.operationInventory?.jobs || [];
  const named = new Set(jobs.map((job) => job.execution?.reference));
  const open = abilitiesOfApp(app).map((item) => item.id).filter((id) => !named.has(id));
  return [...jobs.map((job) => job.id), ...new Set(open)];
}

const LIVE = (authored) => new Set((authored?.qualification?.checks || []).filter((check) => check.kind === "live").flatMap((check) => check.jobs || []));

/**
 * New or changed abilities of one app that no live check covers. "Changed" is what the catalogue says about
 * an ability: its words, inputs, risk. A change inside its code that leaves these alone isn't seen here.
 */
export function abilitiesWithoutScript(app, before, authored) {
  const about = ({ source: _source, line: _line, how: _how, ...item }) => JSON.stringify(item);
  const known = new Map([...(before?.commands || []), ...(before?.controls || [])].map((item) => [item.id, about(item)]));
  const live = LIVE(authored);
  const covered = new Set((authored?.operationInventory?.jobs || []).filter((job) => live.has(job.id)).map((job) => job.execution?.reference));
  return abilitiesOfApp(app)
    .filter((item) => known.get(item.id) !== about(item) && !covered.has(item.id)).map((item) => item.id);
}

async function scriptsMissing(since, apps) {
  const [base] = await git(["merge-base", since, "HEAD"]);
  const old = JSON.parse((await exec("git", ["show", `${base}:${CATALOGUE_PATH}`], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 })).stdout).sources.apps.apps;
  const lost = [];
  for (const app of apps) {
    const { authored } = await readQualificationPlan(ROOT, app);
    for (const id of abilitiesWithoutScript(app, old.find((item) => item.id === app.id), authored)) lost.push(`${app.id}: ${id}`);
  }
  if (lost.length) console.error(`${lost.length} new or changed abilities have no live script (tests/live, named in tests/qualification.json):\n  ${lost.join("\n  ")}`);
  else console.log(`Every ability that is new or changed since ${since} has a live script`);
  return lost.length ? 1 : 0;
}

/**
 * A check that needs an administrator names the question in its plan (`"administrator": "<action id>"`). While it runs, that
 * question alone is answered with `just instance auth-prompt`: the real window, the stored password, on computers whose owner allows it.
 */
export function answerAdministrator(check, instance, start = (args) => spawn("just", args, { cwd: ROOT, stdio: "ignore" })) {
  let ended = !check.administrator, child = null;
  const next = () => {
    if (ended) return;
    child = start(["instance", "auth-prompt", "--instance", instance, "--expect", check.administrator, "--wait", "60"]);
    child.once("error", () => { ended = true; });
    child.once("exit", (code) => { if (code === 2) ended = true; else setTimeout(next, 1000); }); // 2: refused, so it isn't asked again
  };
  next();
  return { stop() { ended = true; child?.kill(); } };
}

/** One line per case, or per job for the older scripts, which give one answer for all their jobs. */
export function rowsOf(check, record, live) {
  if (Array.isArray(live?.cases) && live.cases.length) {
    const rows = live.cases.map((item) => ({ job: item.job, way: item.way, name: item.name, ...(item.input ? { input: item.input } : {}), status: ["passed", "failed", "not run"].includes(item.status) ? item.status : "failed", reason: item.reason || "", picture: item.picture || null }));
    for (const job of check.jobs || []) for (const way of WAYS) {
      if (!live.cases.some((item) => item.way === way && [item.job].flat().includes(job))) rows.push({ job, way, name: job, status: "not run", reason: FILLED, picture: null });
    }
    if (live.left?.length) rows.push({ job: "", way: "cleanup", name: "Clean up", status: "failed", reason: live.left.join("; "), picture: null });
    if (!record.passed && rows.every((row) => row.status === "passed")) rows.push({ job: "", way: "", name: check.id, status: "failed", reason: "The script passed but its result doesn't cover the jobs and gates its plan names", picture: null });
    return rows;
  }
  // An older script that ended well names what it tried, and what it couldn't try with the reason. One that went through to
  // its clean-up and found single jobs wrong (exit 3) names those; the others stand.
  const partial = record.code === 3 && live?.passed === false ? live.partial : null;
  const tried = partial || live?.qualification;
  if ((partial || (record.code === 0 && live?.passed === true)) && !record.skipped && tried?.cleanup === true && tried.exactTarget === true && (check.gates || []).every((gate) => tried.gates?.includes(gate))) {
    return (check.jobs || []).map((job) => (tried.jobs?.includes(job) ? { job, way: "", name: job, status: "passed", reason: "", picture: null }
      : live.failedJobs?.[job] ? { job, way: "", name: job, status: "failed", reason: live.failedJobs[job], picture: null }
      : { job, way: "", name: job, status: "not run", reason: live.blockedJobs?.[job] || "the script did not name it as tried", picture: null }));
  }
  return (check.jobs || []).map((job) => ({ job, way: "", name: job, status: record.passed ? "passed" : "failed", reason: record.passed ? "" : `${check.id} ended with ${record.skipped ? "a skipped test" : `code ${record.code}`}; output: ${record.outputPath}`, picture: null }));
}

export function count(rows) {
  const of = (status) => rows.filter((row) => row.status === status).length;
  return { passed: of("passed"), failed: of("failed"), notRun: of("not run") };
}

export const exitCode = (counts) => (counts.failed ? 1 : counts.notRun || !counts.passed ? 3 : 0);

export function table(app, rows) {
  const counts = count(rows);
  const lines = [`\n${app.name || app.id}: ${counts.passed} passed, ${counts.failed} failed, ${counts.notRun} not run`];
  for (const row of rows) lines.push(`  ${row.status.padEnd(8)} ${(row.way || "-").padEnd(10)} ${row.name}${row.reason ? `\n             ${row.reason}` : ""}${row.picture ? `\n             picture: ${row.picture}` : ""}`);
  return lines.join("\n");
}

async function git(args) { return (await exec("git", args, { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 })).stdout.split("\n").filter(Boolean); }
async function changedFiles(since) {
  const [base] = await git(["merge-base", since, "HEAD"]);
  return [...new Set([...await git(["diff", "--name-only", base]), ...await git(["ls-files", "--others", "--exclude-standard"])])];
}

/** The person who is logged in at the instance's screen. */
export function personOf(sessions) {
  const people = [...new Set(sessions.filter((item) => item.class === "user" && item.seat).map((item) => String(item.uid)))];
  if (people.length !== 1) throw new Error(people.length ? `Several people are logged in (${people.join(", ")}); name one with --uid` : "Nobody is logged in at the screen; run: just instance login --instance <n>");
  return people[0];
}

/** Which image the instance runs. A result counts for that one only. */
async function systemOf(instance) {
  const { stdout } = await exec("just", ["run", "--instance", instance, "--", "cat /usr/lib/os-release"], { cwd: ROOT, timeout: 60_000 });
  const lines = stdout.split("\n").filter((line) => /^(IMAGE_ID|IMAGE_VERSION|BUILD_ID)=/u.test(line)).map((line) => line.split("=")[1].replaceAll('"', ""));
  if (!lines.length) throw new Error(`${instance} doesn't say which image it runs`);
  return lines.join(" ");
}

/**
 * Somebody at the computer: the screen has to be open, because clicks of a script also work behind a lock screen and
 * would prove nothing, and it has to stay open for the whole run. Returns how to end it.
 */
async function someoneThere(instance, uid) {
  const on = async (command) => (await exec("just", ["run", "--instance", instance, "--", command], { cwd: ROOT, timeout: 60_000 })).stdout.trim();
  if ((await on(`systemctl --user -M ${uid}@ is-active os-shell-lock.service || true`)).split("\n").includes("active")) throw new Error(`The screen of ${instance} is locked; run: just instance unlock --instance ${instance}`);
  const unit = "appmage-live-presence", file = `/run/${unit}.py`;
  await exec("just", ["write", "--instance", instance, file, "scripts/test/someone-is-there.py"], { cwd: ROOT, timeout: 60_000 });
  await on(`systemctl stop ${unit}.service 2>/dev/null; systemd-run --quiet --collect --unit=${unit} --property=RuntimeMaxSec=6h python3 ${file}`);
  return () => on(`systemctl stop ${unit}.service; rm -f ${file}`);
}

/** Runs one check while every os-cfg call it makes on the instance is written down (scripts/test/os-cfg-ran.sh). */
async function recorded(instance, run) {
  const folder = `/run/appmage-live-ran-${randomUUID().slice(0, 8)}`;
  const on = async (command) => (await exec("just", ["run", "--instance", instance, "--", command], { cwd: ROOT, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, APPMAGE_RUN_PROGRAMS_FIRST: "" } })).stdout;
  await on(`mkdir -m 700 ${folder}`);
  try {
    await exec("just", ["write", "--instance", instance, `${folder}/os-cfg`, "scripts/test/os-cfg-ran.sh"], { cwd: ROOT, timeout: 60_000 });
    await on(`chmod 700 ${folder}/os-cfg`);
    process.env.APPMAGE_RUN_PROGRAMS_FIRST = folder; // read by run.sh
    const outcome = await run();
    return { ...outcome, ran: readRan(await on(`cat ${folder}/ran.log 2>/dev/null || true`)) };
  } finally {
    delete process.env.APPMAGE_RUN_PROGRAMS_FIRST;
    await on(`rm -rf ${folder}`);
  }
}

async function picturesHome(rows, app, instance, folder) {
  // test-app-script.sh has fetched them already and removed them from the instance.
  for (const row of rows.filter((item) => item.picture)) {
    const file = path.join(folder, path.basename(row.picture));
    if (await stat(file).then(() => true, () => false)) row.picture = file;
    else { row.reason += " (picture not fetched)"; row.picture = null; }
  }
  // The older scripts take none: one picture of the screen as they left it.
  const bare = rows.filter((item) => item.status === "failed" && !item.picture);
  if (!bare.length) return;
  const file = path.join(folder, "after.png");
  try { await exec("just", ["screenshot", file, instance], { cwd: ROOT, timeout: 60_000 }); for (const row of bare) row.picture = file; } catch (error) {
    for (const row of bare) row.reason += ` (no picture: ${String(error.stderr || error.message).trim().slice(0, 200)})`;
  }
}

function options(argv) {
  const out = { apps: [], changed: false, rerun: false, scripts: false, since: "master", uid: null, instance: null };
  for (let i = 0; i < argv.length; i += 1) {
    const value = () => { const next = argv[i += 1]; if (!next || next.startsWith("--")) throw new Error(`${argv[i - 1]} needs a value`); return next; };
    if (argv[i] === "--instance") out.instance = value();
    else if (argv[i] === "--app") out.apps.push(value());
    else if (argv[i] === "--uid") out.uid = value();
    else if (argv[i] === "--since") out.since = value();
    else if (argv[i] === "--changed") out.changed = true;
    else if (argv[i] === "--rerun") out.rerun = true;
    else if (argv[i] === "--scripts") out.scripts = true;
    else throw new Error(`Unknown option ${argv[i]}`);
  }
  if (!out.instance && !out.scripts) throw new Error("--instance <name> is needed");
  if (out.apps.length && out.changed) throw new Error("Use --app or --changed, not both");
  return out;
}

export async function main(argv) {
  const wanted = options(argv);
  const { apps } = await readAgentSources(ROOT, "apps");
  if (wanted.scripts) return scriptsMissing(wanted.since, apps);
  const lost = wanted.apps.filter((id) => !apps.some((app) => app.id === id));
  if (lost.length) throw new Error(`No such app: ${lost.join(", ")}`);
  let ids = wanted.apps.length ? wanted.apps : apps.map((app) => app.id);
  if (wanted.changed) {
    const touched = appsChanged(await changedFiles(wanted.since), apps);
    ids = touched.ids;
    console.log(touched.all ? `All apps: ${touched.because} is shared` : ids.length ? `Changed since ${wanted.since}: ${ids.join(", ")}` : `No app changed since ${wanted.since}`);
    if (!ids.length) return 0;
  }
  const uid = wanted.uid || personOf(JSON.parse((await exec("just", ["run", "--instance", wanted.instance, "--", "loginctl list-sessions --json=short"], { cwd: ROOT, timeout: 60_000 })).stdout));
  const run = new Date().toISOString().replace(/[-:]|\.\d+/gu, "");
  const [commit] = await git(["rev-parse", "HEAD"]);
  const uncommitted = (await git(["status", "--porcelain", "--untracked-files=no"])).length > 0;
  const system = await systemOf(wanted.instance);
  const leave = await someoneThere(wanted.instance, uid);
  const all = [], report = [];
  const runApp = async (app) => {
    const { authored, findings } = await readQualificationPlan(ROOT, app);
    const checks = (authored?.qualification?.checks || []).filter((check) => check.kind === "live");
    const rows = [];
    const folder = path.join(ROOT, ".runtime/app-live", run, app.id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    process.env.APPMAGE_LIVE_PICTURES_HOME = folder; // read by test-app-script.sh
    const { fingerprint } = checks.length ? await qualificationContext(app.id) : { fingerprint: null };
    const saved = resultFile(ROOT, wanted.instance, app.id);
    const kept = wanted.rerun ? keptChecks(await readResults(saved), checks, { fingerprint, system }) : new Map();
    for (const check of checks) {
      if (kept.has(check.id)) {
        const before = kept.get(check.id);
        console.log(`${app.name || app.id}, ${check.id}: not repeated, nothing failed at ${before.commit.slice(0, 9)} and nothing changed since`);
        rows.push(...before.rows);
        continue;
      }
      const answering = answerAdministrator(check, wanted.instance);
      const { record, live, ran } = await recorded(wanted.instance, () => runCheck(ROOT, app.id, check, { instance: wanted.instance, uid })).finally(() => answering.stop());
      const own = rowsByWay(rowsOf(check, record, live), authored.operationInventory?.jobs || [], ran);
      await picturesHome(own, app, wanted.instance, folder);
      // Saved after each check: a run that is cut off goes on from there with --rerun.
      await saveCheck(saved, { appId: app.id, instance: wanted.instance }, check.id, { commit, uncommitted, fingerprint, system, at: new Date().toISOString(), rows: own });
      rows.push(...own);
    }
    const covered = LIVE(authored);
    const why = authored ? "no live script yet" : `no live script yet (${findings[0]})`;
    for (const id of abilitiesOf(app, authored)) if (!covered.has(id)) rows.push({ job: id, way: "", name: id, status: "not run", reason: why, picture: null });
    console.log(table(app, rows));
    all.push(...rows);
    report.push({ appId: app.id, ...count(rows), rows });
  };
  for (const id of new Set(ids)) { // in the order they were named; one that can't be run doesn't stop the others
    const app = apps.find((item) => item.id === id);
    try { await runApp(app); } catch (error) {
      const rows = [{ job: "", way: "", name: app.id, status: "failed", reason: `The run of this app broke off: ${String(error.stderr || error.message).trim().slice(0, 300)}`, picture: null }];
      console.log(table(app, rows));
      all.push(...rows);
      report.push({ appId: app.id, ...count(rows), rows });
    }
  }
  await leave().catch((error) => console.error(`The moving mouse ends by itself after 6 hours: ${error.message}`));
  const counts = count(all);
  const file = path.join(ROOT, ".runtime/app-live", run, "result.json");
  await writeFile(file, `${JSON.stringify({ schemaVersion: 1, instance: wanted.instance, uid, at: run, ...counts, apps: report }, null, 2)}\n`);
  console.log(`\nTogether: ${counts.passed} passed, ${counts.failed} failed, ${counts.notRun} not run\nResult: ${file}`);
  return exitCode(counts);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (error) {
    console.error(`test-apps-live: ${error.message}`);
    process.exitCode = 2;
  }
}
