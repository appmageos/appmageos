// What the review in qualification.json promises, and that nothing of a closed Draw goes on listening.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { drawnApp } from "./helpers/draw-screen.js";

test("every job has a host check and a live check, and the live script knows it", async () => {
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8")), script = await readFile(new URL("../../../../../scripts/test/draw-live-contract.mjs", import.meta.url), "utf8");
  const table = script.slice(script.indexOf("const JOBS = {"), script.indexOf("};", script.indexOf("const JOBS = {")));
  const known = [...table.matchAll(/"([a-z-]+)": "([a-z.-]+)"/gu)].map(([, job, command]) => [job, command]).sort();
  const jobs = plan.operationInventory.jobs.map((job) => job.id).sort(), of = (kind) => [...new Set(plan.qualification.checks.filter((check) => check.kind === kind).flatMap((check) => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  const shared = plan.qualification.checks.find((check) => check.id === "shared-tabs").jobs;   // the same live script for every app with tabs
  assert.deepEqual(plan.operationInventory.jobs.filter((job) => !shared.includes(job.id)).map((job) => [job.id, job.execution.reference]).sort(), known);
  for (const [job, command] of known) assert.ok(script.includes(`ommand("${command}"`), `${job}: the live script never runs ${command}`);
});

test("a closed Draw no longer listens for the space bar", async () => {
  const { app } = await drawnApp(), before = globalThis.document, heard = new Map();
  globalThis.document = { addEventListener: (type, fn) => heard.set(fn, type), removeEventListener: (type, fn) => { if (heard.get(fn) === type) heard.delete(fn); }, getElementById: () => null };
  try {
    Object.getPrototypeOf(app)._setupCanvasEvents.call(app);
    assert.deepEqual([...heard.values()].sort(), ["keydown", "keyup"]);
    Object.getPrototypeOf(app).destroy.call(app);
    assert.equal(heard.size, 0);
  } finally { globalThis.document = before; }
});
