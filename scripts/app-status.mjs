#!/usr/bin/env node
// How complete each app is, one page per app and one total, put together from what already exists:
//   just app-status [--app <id>]...    writes .runtime/app-status/index.md and <app id>.md
//
// Nothing is written down here by hand and nothing is guessed: what no source says is "unknown", what was not
// tried is "not run", and a result of older code is "older". None of them counts as passed. What "complete"
// means is in app-spec.md, "When an app is complete". The pages are private to this computer, because the live
// results they show are.
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAgentSources } from "./lib/agent-catalogue-sources.mjs";
import { FILLED, allResults } from "./lib/app-live-results.mjs";
import { abilitiesOfApp } from "./draft-app-review.mjs";
import { ROOT, qualificationContext } from "./qualify-app.mjs";
import { SUPPORTED_LANGUAGES, extractAllKeys, getClientFiles, lintFile, loadLanguageDictionary } from "./i18n-tool.js";
import { CLOSED_FOR } from "./lib/closed-for.mjs";
import { WAYS } from "./test/live-app.mjs";

const APPS = "subsystems/web-runtime/apps/";
const read = (file) => readFile(path.join(ROOT, file), "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw new Error(`${file}: ${error.message}`); });
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const namesWord = (text, word) => new RegExp(`(?<![\\p{L}\\p{N}_])${escape(word)}(?![\\p{L}\\p{N}_])`, "u").test(text);

/** A person's case that passed without a real mouse and keyboard: not passed, and not failed either. */
export const SCRIPTED = "by script";

/**
 * The last result of one job in one way: { status, commit, at, instance, reason }.
 * `runs`: the saved results of this app, [{ instance, checks }]. A result counts as "passed" only for the code the
 * app has now and only from a committed tree; "failed" stays failed until it is run again.
 */
export function lastResult(runs, job, way, fingerprint) {
  let last = null;
  for (const { instance, checks } of runs) for (const check of Object.values(checks)) {
    const rows = check.rows.filter((row) => row.way === way && [row.job].flat().includes(job));
    if (!rows.length) continue;
    // "No such case" says nothing about the job: it counts only when no other check says more.
    const empty = rows.every((row) => row.status === "not run" && row.reason === FILLED);
    if (last && (last.empty !== empty ? empty : last.at >= check.at)) continue;
    const worst = ["failed", "not run", "passed"].map((status) => rows.find((row) => row.status === status)).find(Boolean) || rows[0];
    // Clicks made by a script inside a page don't show whether a mouse can do it.
    const byScript = way === "person" && rows.some((row) => row.status === "passed" && row.input !== "real");
    last = { status: worst.status === "passed" && byScript ? SCRIPTED : worst.status, commit: check.commit, at: check.at, instance, reason: worst.reason || "", empty, same: Boolean(fingerprint) && check.fingerprint === fingerprint && !check.uncommitted };
  }
  if (!last) return { status: "unknown" };
  const { same, empty: _empty, ...result } = last;
  return result.status === "passed" && !same ? { ...result, status: "older" } : result;
}

/** One line per job. The older scripts give one answer for a whole job and don't say in which way: "whole". */
export function jobRows(jobs, runs, fingerprint) {
  return jobs.map((job) => {
    const row = { id: job.id, summary: job.summary || "" };
    for (const way of WAYS) row[way] = lastResult(runs, job.id, way, fingerprint);
    row[REQUEST] = lastResult(runs, job.id, REQUEST, fingerprint);
    // An app's own command needs its window; a method runs without one.
    row.onlyApp = Boolean(job.execution?.reference) && !/Rpc\./u.test(job.execution.reference);
    row.whole = lastResult(runs, job.id, "", fingerprint);
    return row;
  });
}

/** Level 1, the app: a person can do the job, after a failure and after reopening too. */
const APP_WAYS = WAYS.filter((way) => way !== "assistant");
/** A plain request to the Assistant, with a model. No live script does it, so its rows come from request runs only. */
export const REQUEST = "request";

/**
 * How many of all jobs are done on each level. The levels are never added up, and what was not tried lowers them.
 * 1 the app; 2 its commands, run through os-cfg, which are the ones the Assistant is offered (the parity test says
 * they are the same), so a job without one the Assistant gets isn't done; 3 plain requests, with the number tried.
 */
export function levelsOf(facts) {
  const passed = (job, ways) => ways.every((way) => job[way].status === "passed");
  const without = new Set(facts.withoutAssistant);
  const open = [
    facts.jobs.filter((job) => !passed(job, APP_WAYS)),
    facts.jobs.filter((job) => !passed(job, ["assistant"]) || without.has(job.id)),
    facts.jobs.filter((job) => !passed(job, [REQUEST])),
  ].map((jobs) => jobs.map((job) => job.id));
  return { all: facts.jobs.length, open, done: open.map((ids) => facts.jobs.length - ids.length), tried: facts.jobs.filter((job) => ["passed", "failed", "older"].includes(job[REQUEST].status)).length };
}
const share = (done, all) => (all ? `${done} of ${all} (${Math.floor((done / all) * 100)} %)` : "no list");

/** The one task that holds everything an app still lacks: it has the line "Open points of: <app id>". */
export const completionTask = (id, tasks) => tasks.find((task) => task.status !== "done" && new RegExp(`^Open points of: ${escape(id)}\\s*$`, "mu").test(task.text)) || null;

/** The gaps no line of that task names by level and id ("Level 2: mute-chat"). */
export function gapsOutsideTask(facts) {
  const gaps = [...levelsOf(facts).open.flatMap((ids, level) => ids.map((id) => [level + 1, id])), ...facts.missing.map((item) => [1, item.id]), ...facts.unlisted.map((id) => [1, id])];
  const lines = (facts.task?.text || "").split("\n");
  return gaps.filter(([level, id]) => !lines.some((line) => line.includes(`Level ${level}:`) && line.split(/[\s,;]+/u).some((word) => word.replace(/^`|[`.]+$/gu, "") === id))).map(([level, id]) => `Level ${level}: ${id}`);
}

/** Whether a text names a job: its command, or all words of its id in one paragraph. "No" means only: not found by this search. */
export function namesJob(text, job) {
  if (job.execution?.reference && text.includes(job.execution.reference)) return true;
  const words = job.id.split(/[-_.]/u).filter((word) => word.length > 2).map((word) => word.toLowerCase().replace(/(?:ing|e?s|e)$/u, ""));
  return words.length > 0 && text.toLowerCase().split(/\n\s*\n/u).some((paragraph) => words.every((word) => paragraph.includes(word)));
}

/** What people call an app: the name in its window and the one in its id ("Dialer" and "Phone"). */
const namesOf = (app) => [...new Set([app.identity.name, app.id.split(".").at(-1).replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " ")])];

/** The open tasks that name an app: by its id anywhere, or by its name in the title. */
export function tasksOf(app, tasks) {
  return tasks.filter((task) => task.status !== "done" && (task.text.includes(app.id) || namesOf(app).some((name) => namesWord(task.title, name))));
}

export function parseTask(file, text) {
  const field = (name) => text.match(new RegExp(`^${name}:\\s*(.+)$`, "mu"))?.[1].trim().replace(/^"(.*)"$/u, "$1") || "";
  const id = field("id") || path.basename(file).match(/^TASK-\d+/u)?.[0] || path.basename(file);
  return { id, title: field("title"), status: field("status") || (file.includes("/done/") ? "done" : "unknown"), text };
}

/** Wanted and not there: what the app's own plan says it can't do, without what is closed on purpose. */
export const missingOf = (authored) => (authored?.operationInventory?.unsupportedJobs || [])
  .filter((item) => item.nonJobCapability !== true && !Object.hasOwn(CLOSED_FOR, item.closed));

/** What keeps an app from being complete, in the order of app-spec.md. Empty: complete. */
export function openPoints(facts) {
  const open = [];
  if (!facts.jobs.length) open.push("no list of jobs");
  if (facts.review.length) open.push(`the review has ${facts.review.length} open points`);
  const { all, done } = levelsOf(facts);
  ["in the app", "through the commands", "by plain requests to the Assistant"].forEach((where, level) => {
    if (done[level] < all) open.push(`${all - done[level]} of ${all} jobs are not proven ${where}`);
  });
  if (facts.unlisted.length) open.push(`${facts.unlisted.length} abilities without a job`);
  if (facts.withoutAssistant.length) open.push(`the Assistant has no way to do ${facts.withoutAssistant.length} jobs`);
  if (!facts.specs.length) open.push("no specification named in docs/development.md");
  if (facts.specs.some((spec) => !spec.there)) open.push("the named specification does not exist");
  if (!facts.userDoc) open.push("no guide for people");
  if (!facts.agentDoc) open.push("no agent topic links the app's guide");
  if (facts.unnamed.length) open.push(`${facts.unnamed.length} jobs not found in the guides`);
  if (!facts.websitePage) open.push("no page for the website");
  if (facts.untranslated.length) open.push(`${facts.untranslated.length} texts not translated`);
  if (!facts.changelog.length) open.push("no line in the changelog");
  if (facts.missing.length) open.push(`${facts.missing.length} missing features named in the plan`);
  return open;
}

const LEVELS = ["Level 1, the app", "Level 2, the commands", "Level 3, the Assistant"];
const day = (at) => (at ? at.slice(0, 10) : "");
const short = (text, most = 160) => { const line = text.replace(/\s+/gu, " ").replaceAll("|", "\\|").trim(); return line.length > most ? `${line.slice(0, most - 1)}…` : line; };
const cell = (result) => (result.status === "unknown" ? "unknown" : `${result.status}, ${result.commit.slice(0, 9)}, ${day(result.at)}, ${result.instance}`);

export function appPage(facts) {
  const open = openPoints(facts), whole = facts.jobs.some((job) => job.whole.status !== "unknown");
  const { all, done, tried } = levelsOf(facts), outside = open.length ? gapsOutsideTask(facts) : [];
  const lines = [`# ${facts.name}`, "", open.length ? `**Not complete:** ${open.join("; ")}.` : "**Complete.**", "",
    "| What | State |", "| --- | --- |",
    ...LEVELS.map((level, index) => `| ${level} | ${share(done[index], all)}${index === 2 ? `, ${tried} tried` : ""} |`),
    "| Fleet automation | after 0.4 |", `| Task with all open points | ${facts.task ? `${facts.task.id}: ${short(facts.task.title)}` : "none"}${outside.length ? `; ${outside.length} gaps are not in it` : ""} |`,
    `| Specification | ${facts.specs.map((spec) => `${spec.file}${spec.there ? "" : " (does not exist)"}`).join(", ") || "none named"} |`,
    `| Guide for people | ${facts.userDoc || "none"} |`, `| Agent topic | ${facts.agentDoc || "none"} |`,
    `| Page for the website | ${facts.websitePage ? `${facts.websitePage} (the published copy is not looked at here)` : "none"} |`,
    `| Texts not translated | ${facts.untranslated.length} |`, `| Lines in the changelog, unreleased part | ${facts.changelog.length} |`,
    "", "## Jobs", "", `| Job | Person | Failure | Reopen | Command | Asked in plain words |${whole ? " Whole job, way not told |" : ""} In the guides |`, `| --- | --- | --- | --- | --- | --- |${whole ? " --- |" : ""} --- |`];
  for (const job of facts.jobs) lines.push(`| ${job.id} | ${[...APP_WAYS, "assistant", REQUEST].map((way) => `${cell(job[way])}${way === "assistant" && job.onlyApp ? " (needs the open app)" : ""}`).join(" | ")} |${whole ? ` ${cell(job.whole)} |` : ""} ${facts.unnamed.includes(job.id) ? "not found" : "yes"} |`);
  const failed = facts.jobs.flatMap((job) => [...WAYS, REQUEST, "whole"].filter((way) => job[way].status === "failed").map((way) => `- ${job.id}, ${way}: ${short(job[way].reason, 300)}`));
  const list = (title, items) => { if (items.length) lines.push("", `## ${title}`, "", ...items); };
  list("Failed", failed);
  list("The Assistant has no way", facts.withoutAssistant.map((id) => `- ${id}`));
  list("Abilities without a job", facts.unlisted.map((id) => `- ${id}`));
  list("Missing features named in the plan", facts.missing.map((item) => `- ${item.id}: ${short(item.summary || item.reason || "", 240)} (${item.task || "no task named"})`));
  list("Gaps the task doesn't name", outside.map((gap) => `- ${gap}`));
  list("Open tasks that name this app", facts.tasks.map((task) => `- ${task.id} (${task.status}): ${short(task.title, 200)}`));
  list("Open points of the review", facts.review.map((item) => `- ${short(item, 240)}`));
  list("Texts not translated", facts.untranslated.map((item) => `- ${short(item)}`));
  return `${lines.join("\n")}\n`;
}

export function totalPage(all, { commit, uncommitted }) {
  const lines = ["# How complete each app is", "", `Made by \`just app-status\` from ${commit}${uncommitted ? " and changes that are not committed" : ""}. Unknown, not run, older and "by script" results are not passed.`, "",
    "| App | Complete | Jobs | Level 1, the app | Level 2, the commands | Level 3, the Assistant | Fleet | With a failure | Never run | Specification | Guides name | Website page | Not translated | Changelog | Missing features | Task with all open points |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"];
  for (const facts of all) {
    const of = (test) => facts.jobs.filter(test).length, ways = [...WAYS, REQUEST, "whole"], { all: jobs, done, tried } = levelsOf(facts);
    lines.push(`| [${facts.name}](${facts.id}.md) | ${openPoints(facts).length ? "no" : "yes"} | ${facts.jobs.length || "no list"} | ${share(done[0], jobs)} | ${share(done[1], jobs)} | ${share(done[2], jobs)}, ${tried} tried | after 0.4 | ${of((job) => ways.some((way) => job[way].status === "failed"))} | ${of((job) => ways.every((way) => job[way].status === "unknown"))} | ${facts.specs.some((spec) => spec.there) ? "yes" : "no"} | ${facts.jobs.length ? `${facts.jobs.length - facts.unnamed.length} of ${facts.jobs.length}` : "unknown"} | ${facts.websitePage ? "yes" : "no"} | ${facts.untranslated.length} | ${facts.changelog.length} | ${facts.missing.length} | ${facts.task?.id || "none"} |`);
  }
  const complete = all.filter((facts) => !openPoints(facts).length).length;
  return `${[...lines, "", `${complete} of ${all.length} apps are complete.`].join("\n")}\n`;
}

async function readTasks() {
  const tasks = [];
  for (const folder of ["backlog", "in-progress", "done"]) {
    for (const name of await readdir(path.join(ROOT, "project/tasks", folder)).catch(() => [])) {
      if (name.endsWith(".md")) tasks.push(parseTask(`${folder}/${name}`, await readFile(path.join(ROOT, "project/tasks", folder, name), "utf8")));
    }
  }
  return tasks;
}

/** Texts of an app that at least one language lacks, and fixed English in its code. */
function untranslatedOf(folder, dictionaries) {
  const files = getClientFiles(path.join(ROOT, APPS, folder, "src/client"));
  const lost = [...extractAllKeys(files)].filter((key) => dictionaries.some(([, words]) => !words[key]));
  return [...lost, ...files.flatMap((file) => lintFile(file, { syntax: false })).filter((issue) => String(issue.type).startsWith("UNTRANSLATED_")).map((issue) => `${issue.file}:${issue.line} ${issue.text || issue.snippet}`)];
}

async function factsOf(app, shared) {
  const folder = app.package.name, docs = `${APPS}${folder}/docs`;
  const { authored, findings, fingerprint } = await qualificationContext(app.id);
  const jobs = authored?.operationInventory?.jobs || [];
  const texts = (await Promise.all((await readdir(path.join(ROOT, docs)).catch(() => [])).filter((name) => name.endsWith(".md")).map((name) => read(`${docs}/${name}`)))).join("\n\n");
  const development = await read(`${docs}/development.md`) || "";
  const specs = await Promise.all([...development.matchAll(/^Specification: `([^`]+)`$/gmu)].map(async ([, file]) => ({ file, there: await read(file) !== null })));
  const page = `project/docs/user/apps/${folder}.md`;
  const named = new Set(jobs.map((job) => job.execution?.reference));
  const usage = [`${docs}/usage.md`, `${docs}/index.md`];
  return {
    id: app.id, name: app.identity.name, specs,
    jobs: jobRows(jobs, shared.results.filter((item) => item.appId === app.id), fingerprint),
    review: findings,
    unlisted: abilitiesOfApp(app).map((item) => item.id).filter((id) => !named.has(id)),
    withoutAssistant: jobs.filter((job) => !shared.ways(app).has(job.execution?.reference)).map((job) => job.id),
    userDoc: (await Promise.all(usage.map(async (file) => (await read(file) ? file : null)))).find(Boolean) || null,
    agentDoc: shared.topics.find((topic) => topic.text.includes(app.id) || topic.text.includes(`/${folder}/docs/`))?.file || null,
    unnamed: jobs.filter((job) => !namesJob(texts, job)).map((job) => job.id),
    websitePage: await read(page) ? page : null,
    untranslated: untranslatedOf(folder, shared.dictionaries),
    changelog: shared.unreleased.filter((line) => namesOf(app).some((name) => namesWord(line, name))),
    missing: missingOf(authored), tasks: tasksOf(app, shared.tasks), task: completionTask(app.id, shared.tasks),
  };
}

export async function main(argv) {
  const wanted = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--app" || !argv[i + 1]) throw new Error("Usage: just app-status [--app <id>]...");
    wanted.push(argv[i += 1]);
  }
  const sources = await readAgentSources(ROOT);
  const lost = wanted.filter((id) => !sources.apps.apps.some((app) => app.id === id));
  if (lost.length) throw new Error(`No such app: ${lost.join(", ")}`);
  const rpc = new Set(sources.rpc.methods.filter((method) => method.agent !== false).map((method) => method.id));
  const topics = [];
  for (const topic of JSON.parse(await read("project/docs/ai-agent/manifest.json")).topics) topics.push({ file: `project/docs/ai-agent/${topic.path}`, text: await read(`project/docs/ai-agent/${topic.path}`) || "" });
  const shared = {
    topics, tasks: await readTasks(), results: await allResults(ROOT),
    unreleased: ((await read("CHANGELOG.md")).split(/^## /mu).find((part) => part.startsWith("[Unreleased]")) || "").split("\n").filter((line) => line.startsWith("- ")),
    dictionaries: SUPPORTED_LANGUAGES.map((language) => language.code || language).map((code) => [code, loadLanguageDictionary(code)]),
    ways: (app) => new Set([...rpc, ...[...(app.commands || []), ...(app.controls || []), ...(app.states || [])].map((item) => item.id)]),
  };
  const out = path.join(ROOT, ".runtime/app-status");
  await mkdir(out, { recursive: true, mode: 0o700 });
  const all = [];
  for (const app of sources.apps.apps.filter((item) => !wanted.length || wanted.includes(item.id))) {
    const facts = await factsOf(app, shared);
    all.push(facts);
    await writeFile(path.join(out, `${app.id}.md`), appPage(facts), { mode: 0o600 });
  }
  const { execFileSync } = await import("node:child_process");
  const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  const total = totalPage(all, { commit: git("rev-parse", "--short=9", "HEAD"), uncommitted: git("status", "--porcelain", "--untracked-files=no") !== "" });
  // With --app the total would hold only a part, so it stays as it was.
  if (!wanted.length) await writeFile(path.join(out, "index.md"), total, { mode: 0o600 });
  process.stdout.write(`${total}\n${path.join(out, wanted.length ? `${wanted[0]}.md` : "index.md")}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (error) { process.stderr.write(`app-status: ${error.message}\n`); process.exitCode = 2; }
}
