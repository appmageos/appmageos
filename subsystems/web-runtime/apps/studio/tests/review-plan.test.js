import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("every job has a host check and a live check, and the live script knows it", async () => {
  const plan = JSON.parse(await read("./qualification.json")), { checks } = plan.qualification;
  const jobs = plan.operationInventory.jobs.map((job) => job.id).sort();
  const of = (kind) => [...new Set(checks.filter((check) => check.kind === kind).flatMap((check) => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  for (const check of checks.filter((item) => item.kind === "live")) {
    const script = await read(`../../../../../${check.files.find((file) => file.endsWith(".live.mjs"))}`);
    // The script for all apps names no job itself: it reads them from this file.
    if (script.includes('"tests/qualification.json"')) continue;
    assert.deepEqual(check.jobs.filter((job) => !script.includes(`"${job}"`)), [], check.id);
  }
});
