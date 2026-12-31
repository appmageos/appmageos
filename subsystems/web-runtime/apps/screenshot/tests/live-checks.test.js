// What the review in qualification.json promises: every job is tried on the host and on a running system.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const text = (file) => readFile(new URL(file, import.meta.url), "utf8");

test("every job has a host check and a live check, and the live scripts run it", async () => {
  const { operationInventory: { jobs }, qualification: { checks } } = JSON.parse(await text("./qualification.json"));
  const ids = jobs.map((job) => job.id).sort(), of = (kind) => [...new Set(checks.filter((check) => check.kind === kind).flatMap((check) => check.jobs))].sort();
  assert.deepEqual(of("host"), ids);
  assert.deepEqual(of("live"), ids);
  const everyday = await text("./live/everyday.live.mjs"), exact = await text("../../../../../scripts/test/screenshot-live-contract.mjs");
  for (const id of checks.find((check) => check.id === "everyday").jobs) assert.match(everyday, new RegExp(`job: (\\[[^\\]]*)?"${id}"`, "u"), id);
  for (const id of checks.find((check) => check.id === "installed").jobs) assert.ok(exact.includes(jobs.find((job) => job.id === id).execution.reference), id);
});

test("every command of the tool, the editor and the recording is a job", async () => {
  const { operationInventory: { jobs } } = JSON.parse(await text("./qualification.json"));
  const known = new Set(jobs.map((job) => job.execution.reference));
  const source = `${await text("../src/client/components/ScreenshotTool.js")}${await text("../src/client/components/RecordingSession.js")}`;
  const commands = [...source.matchAll(/= command\(\{\s*id: "([^"]+)"/gu)].map(([, id]) => id);
  assert.ok(commands.length >= 23, `${commands.length} commands found`);
  assert.deepEqual(commands.filter((id) => !known.has(id)), []);
});
