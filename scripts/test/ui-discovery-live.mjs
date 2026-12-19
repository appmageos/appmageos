import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
async function read(args) {
  const started = performance.now();
  const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  return { data: JSON.parse(stdout), bytes: Buffer.byteLength(stdout), elapsedMs: Math.round(performance.now() - started) };
}
const full = await read(["ui", "surfaces", "--json"]);
const compact = await read(["ui", "surfaces", "--compact", "--json"]);
const identity = row => JSON.stringify([row.surface, row.windowInstanceId || null, row.controllerInstanceId, row.generation]);
assert.deepEqual(compact.data.map(identity).sort(), full.data.map(identity).sort(), "Live targets changed between reads; cannot compare discovery snapshots");
for (const row of compact.data) {
  const original = full.data.find(item => identity(item) === identity(row));
  assert.equal(row.commandCount, original.commands.length);
  assert.equal(row.controlCount, original.controls.length);
  assert.equal(row.tabCount, original.tabs.length);
  assert.equal(row.commands, undefined); assert.equal(row.controls, undefined);
  assert.equal(row.readinessPhase, original.readinessPhase);
}
await assert.rejects(exec("os-cfg", ["ui", "surfaces", "--unknown-discovery-option"], { timeout: 10000 }), error => /unknown option/.test(error.stderr));
assert.ok(compact.bytes <= full.bytes, "Compact listing unexpectedly exceeds full listing");
process.stdout.write(JSON.stringify({ ok: true, scope: "read-only JSON/compact discovery identity and counts", targetCount: full.data.length,
  fullBytes: full.bytes, compactBytes: compact.bytes, savedPercent: Math.round((1 - compact.bytes / full.bytes) * 100),
  fullElapsedMs: full.elapsedMs, compactElapsedMs: compact.elapsedMs, timingScope: "single sequential observation, not a latency benchmark" }) + "\n");
