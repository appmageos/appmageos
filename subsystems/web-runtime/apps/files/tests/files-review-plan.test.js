// The list of what a person can do in Files (qualification.json) is only as good as what tries it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../../../../../", import.meta.url);
const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
const jobs = plan.operationInventory.jobs, checks = plan.qualification.checks;
const sorted = (names) => [...new Set(names)].sort();

test("every job has a host check, which runs the test the job names, and a live check", () => {
  for (const kind of ["host", "live"]) assert.deepEqual(sorted(checks.filter((check) => check.kind === kind).flatMap((check) => check.jobs)), sorted(jobs.map((job) => job.id)), kind);
  for (const job of jobs) assert.ok(checks.some((check) => check.kind === "host" && check.jobs.includes(job.id) && check.argv.some((part) => part.endsWith(job.test))), `${job.id}: ${job.test} is not run for it`);
});

/** What the live script of a check tries, as "job way". */
async function triedBy(id) {
  const file = checks.find((item) => item.id === id).files.find((name) => name.endsWith(".live.mjs")), script = await readFile(new URL(file, root), "utf8");
  const list = (name) => new RegExp(`const ${name} = (\\[[^\\]]*\\]);`, "u").exec(script)?.[1];
  return [...script.matchAll(/job: (\[[^\]]*\]|"[^"]*"|QUICK|JOBS), way: "([a-z]+)"/gu)]
    .flatMap(([, named, way]) => [JSON.parse(/^[A-Z]/u.test(named) ? list(named) : named)].flat().map((job) => `${job} ${way}`));
}

test("each live script tries its jobs by the Assistant and with a failure; by hand wherever a person has a button for it", async () => {
  // By hand, no script does these: the button that empties the Trash is for people only; the picture's text is read by the
  // command its button runs; keys pressed in the drawer go through the same call as the Assistant's.
  const NO_HAND = new Set(["quick-look-copy-text", "type-in-drawer", "read-drawer", "empty-trash"]);
  // The second script adds a case to jobs that the first one already tries in every way.
  const everyday = await triedBy("everyday");
  for (const id of ["more", "disk"]) {
    const check = checks.find((item) => item.id === id), tried = new Set([...everyday, ...await triedBy(id)]);
    for (const job of check.jobs) for (const way of ["assistant", "failure", ...(NO_HAND.has(job) ? [] : ["person"])]) assert.ok(tried.has(`${job} ${way}`), `${job}: ${way}`);
  }
});
