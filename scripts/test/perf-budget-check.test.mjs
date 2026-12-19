// TASK-659: the speed budget's verdict (scripts/perf/perf-budget-check.py).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const budget = path.join(root, "scripts/perf/perf-budget.json");

function check(result, ...flags) {
  const dir = mkdtempSync(path.join(tmpdir(), "perf-budget-"));
  const file = path.join(dir, "result.json");
  writeFileSync(file, JSON.stringify({ load: [1, 1, 1], cpus: 6, surfaces: [], apps: [], ...result }));
  return spawnSync("python3", [path.join(root, "scripts/perf/perf-budget-check.py"), file, budget, ...flags], { encoding: "utf8" });
}

const surface = (ms, extra = {}) => ({ name: "launcher", ok: true, ms, ...extra });

test("within budget passes; the first (warming) round of a surface is not counted", () => {
  const run = check({ surfaces: [surface(900), surface(80), surface(90)], apps: [{ app: "org.appmage.Files", ok: true, coldMs: 700 }] });
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.stdout, /launcher\s+85\s+150\s+ok/u);
});

test("a median over its target fails", () => {
  const run = check({ surfaces: [surface(10), surface(400), surface(420)] });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /OVER/u);
});

test("a surface that jumps after opening fails even when fast", () => {
  const run = check({ surfaces: [surface(10), surface(60, { shiftPx: 40 }), surface(70, { shiftPx: 0 })] });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /jumps 40px/u);
});

test("apps already open are skipped, not failed; nothing measured is an error", () => {
  assert.equal(check({ apps: [{ app: "org.appmage.Agent", ok: false, skipped: "already open" }], surfaces: [surface(1), surface(50)] }).status, 0);
  assert.equal(check({}).status, 2);
  assert.equal(check({ surfaces: [surface(10), surface(900)] }, "--report-only").status, 0);
});
