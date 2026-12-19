// A security scan that found threats was saved with status "warning", which the job contract does not
// have. After the next session restart the whole background history was unavailable, so every job
// (Box create, start, configure...) failed with "Background history is unavailable".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readBackgroundTaskHistory } from "../src/server/helpers/background-task-state.js";

const scan = { id: "scan-1", type: "security-scan", status: "warning", phase: "completed", progress: 100, speed: 0, remainingTime: 0,
  message: "Scan finished: 1 threat(s) found!", title: "Security scan", error: null, startTime: 1765400000000, endTime: 1765400100000,
  metadata: {}, pausable: false, cancellable: true };

test("a saved scan with threats does not make the background history unavailable", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jobs-"));
  try {
    const file = path.join(dir, "jobs.json");
    await fs.writeFile(file, JSON.stringify([scan]));
    const [record] = await readBackgroundTaskHistory(file);
    assert.equal(record.status, "completed");
    assert.equal(record.message, scan.message);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("a scan that finds threats is saved with a contract status", async () => {
  const source = await fs.readFile(new URL("../src/server/services/SecurityService.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /"warning"\s*:\s*"completed"/);
});
