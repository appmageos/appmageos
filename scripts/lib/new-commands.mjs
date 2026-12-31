// What a command that came since the last release has to bring with it: a place in the guide, an everyday request that
// finds it, a test, and a line in the changelog (agent-capability-catalogue-and-full-coverage.md §4.2). The generator's
// --check runs this. There is no list of exceptions: a command only for a person says so in its own metadata.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { headingSlug } from "./agent-catalogue.mjs";

const run = promisify(execFile);
/** The commands of the last release, written at the release (`--released <tag>`). */
export const RELEASED_FILE = "project/agent-contracts/released-commands.json";
/** For each command since then: what a person says, the guide's section and words of its changelog line. */
export const NEW_FILE = "scripts/test/new-commands.json";
/** The Assistant is shown this many entries for a request. */
export const SHOWN = 4;

export const isCommand = (entry) => ["command", "app-command"].includes(entry.source);
const plain = (text) => String(text || "").toLowerCase().replace(/[*`_]/gu, "").replace(/\s+/gu, " ").trim();
const STOP = new Set("the and for its not all out one any now can this that with from into what which where when there have make them these those your mine open show set new app cmd".split(" "));
const stems = (text) => new Set((plain(text).match(/\p{L}{3,}/gu) || []).filter((w) => !STOP.has(w)).map((w) => w.replace(/s$/u, "").slice(0, 5)));

/** What the changelog says since the release: [Unreleased], and at a release the section that has its number already. */
export const since = (changelog, release) => String(changelog).split(`\n## [${String(release).replace(/^v/u, "")}]`)[0];

/** The whole text of a guide's section (the catalogue keeps a short one); without a slug, what stands before the first section. */
export function sectionText(markdown, slug) {
  const [intro, ...parts] = String(markdown).split(/^##\s+/mu);
  return slug ? parts.find((part) => headingSlug(part.split("\n", 1)[0].trim()) === slug) || "" : intro;
}

/** A section's paragraphs, list items and table rows: the words that speak about one thing stand in one of them. */
const passages = (text) => String(text).split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+\.|\|)\s?)/u);

/** Each command's own sentences find it, released or new: another command's words can't push it out unnoticed. */
export function ownSentenceProblems(entries, find) {
  // Every window with tabs has the same tab commands: any window's one answers a sentence that names no app.
  const own = (id) => (/^app:.*:app\./u.test(id) ? id.replace(/^app:[^:]+:/u, "") : id);
  return entries.filter((e) => isCommand(e) && !e.hidden).flatMap((e) => (e.intents || []).filter((say) => !find(say).slice(0, SHOWN).some((id) => own(id) === own(e.id)))
    .map((say) => `${e.id}: its own sentence "${say}" does not find it (${SHOWN} entries are shown). Two commands say the same, or another one's words cover it: change one of them.`));
}

/** How a test can name a command: its id, or for os-cfg its words; in the app's own tests also the
 *  field it is declared in, when it is called or handed to the test's runner. */
export function namedInTest(entry, tests) {
  const id = entry.id.replace(/^(?:cmd|app):(?:[^:]*:)?/u, "");
  const word = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const quoted = new RegExp(`(?<![\\w.-])${word(id)}(?![\\w-])(?!\\.\\w)`, "u");
  const called = entry.field && new RegExp(`(?:\\.|\\(["'])${word(entry.field)}\\b`, "u");
  return tests.some(({ text, app }) => quoted.test(text) || (called && app === entry.app && called.test(text)));
}

/**
 * One line for each thing that is missing, saying what to add and where.
 * @param {{ entries: object[], released: Set<string>, rows: Record<string, { say: string[], guide: string, changelog: string }>,
 *   find: (say: string) => string[], tests: { text: string, app?: string }[], changelog: string, release: string }} facts
 */
export function newCommandProblems({ entries, released, rows, find, tests, changelog, release }) {
  const problems = [], commands = entries.filter((e) => isCommand(e) && !e.hidden), ids = new Set(commands.map((e) => e.id));
  const guides = new Map(entries.filter((e) => e.kind === "guide").map((e) => [e.id, e.text ?? e.description]));
  const news = plain(since(changelog, release));
  for (const entry of commands) {
    const row = rows[entry.id], isNew = !released.has(entry.id);
    if (!row && !isNew) continue;
    const says = (Array.isArray(row?.say) ? row.say : []).filter((s) => typeof s === "string" && s.trim());
    const miss = says.filter((say) => !find(say).slice(0, SHOWN).includes(entry.id));
    if (isNew && !says.length) problems.push(`${entry.id}: no everyday request finds it. Add "say" with what a person would say to ${NEW_FILE}.`);
    for (const say of miss) problems.push(`${entry.id}: "${say}" does not find it (${SHOWN} entries are shown). Give the command intents in those words, without taking its neighbours' requests.`);
    if (!isNew) continue;
    const own = stems(entry.id.replace(/^(?:cmd|app:[^:]*):/u, "").split(/[. ]/u)[0]); // that the Contacts guide says "contacts" proves nothing
    const guide = row?.guide && guides.get(`guide:${row.guide}`);
    if (!guide) problems.push(`${entry.id}: ${row?.guide ? `the guide has no section ${row.guide}` : "no guide describes it"}. Describe it in the app's docs/usage.md and name the section as "guide" in ${NEW_FILE}.`);
    else {
      const about = [...stems(`${says.join(" ")} ${entry.id.replace(/^\w+:(?:[^:]*:)?[\w-]+/u, "").replace(/[.-]/gu, " ")}`)].filter((w) => !own.has(w));
      const speaks = passages(guide).some((passage) => { const said = stems(passage); return about.filter((w) => said.has(w)).length >= Math.min(2, about.length); });
      if (!speaks) problems.push(`${entry.id}: no paragraph of the section ${row.guide} speaks about it. Describe it there, or name the right section.`);
    }
    if (!namedInTest(entry, tests)) problems.push(`${entry.id}: no test uses it. Add one that runs the command and fails without it.`);
    if (plain(row?.changelog).length < 8) problems.push(`${entry.id}: no changelog line. Write one under [Unreleased] in CHANGELOG.md and give some of its words as "changelog" in ${NEW_FILE}.`);
    else if (!news.includes(plain(row.changelog))) problems.push(`${entry.id}: CHANGELOG.md has no line with "${row.changelog}" under [Unreleased].`);
  }
  for (const id of Object.keys(rows)) if (!ids.has(id)) problems.push(`${id}: in ${NEW_FILE}, but there is no such command. Take the row out.`);
  return problems;
}

/** Reads what the check compares with. `text(file)` reads a file as the check sees it (working tree or index). */
export async function newCommandFacts(root, { entries, sources, text }) {
  const released = JSON.parse(await text(RELEASED_FILE)), rows = JSON.parse(await text(NEW_FILE));
  const files = (await run("git", ["ls-files", "tests/*.js", "tests/*.mjs", "subsystems/web-runtime/apps/*/tests/*.js", "subsystems/web-runtime/apps/*/tests/*.mjs"], { cwd: root, maxBuffer: 1 << 26 })).stdout.split("\n").filter(Boolean);
  const appOf = new Map((sources.apps?.apps || []).map((app) => [/apps\/([^/]+)\//u.exec(app.commands?.[0]?.source || "")?.[1], app.id]));
  // The table of requests proves that a command is found, not that it works.
  const tests = await Promise.all(files.filter((f) => !f.endsWith("/agent-catalogue-runtime.test.js")).map(async (f) => ({
    text: await readFile(path.join(root, f), "utf8").catch(() => ""), app: appOf.get(/apps\/([^/]+)\/tests\//u.exec(f)?.[1]) })));
  const fields = new Map((sources.apps?.apps || []).flatMap((app) => (app.commands || []).map((c) => [`app:${app.id}:${c.id}`, c.field])));
  const named = new Set(Object.values(rows).map((row) => `guide:${row.guide}`));
  const told = async (e) => (named.has(e.id) ? { ...e, text: sectionText(await text(e.path), e.id.split("#")[1]) } : e);
  return { entries: await Promise.all(entries.map((e) => (fields.get(e.id) ? { ...e, field: fields.get(e.id) } : told(e)))), released: new Set(released.commands), rows, tests, changelog: await text("CHANGELOG.md"), release: released.release };
}

/** The commands a release had, from its own catalogue; null when this clone doesn't have the tag. */
export async function commandsOf(root, tag) {
  const out = await run("git", ["show", `${tag}:project/agent-contracts/generated/catalogue.json`], { cwd: root, maxBuffer: 1 << 26 }).then((r) => r.stdout, () => null);
  return out && JSON.parse(out).entries.filter((e) => isCommand(e) && !e.hidden).map((e) => e.id).sort();
}
