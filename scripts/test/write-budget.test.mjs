// The log and write budget's verdict (scripts/perf/write-budget-guest.py, structured-logging-standard.md).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const budgets = JSON.parse(readFileSync(path.join(root, "scripts/perf/write-budget.json"), "utf8"));
const MB = 1024 * 1024;

function python(code, input) {
  const load = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("wb", ${JSON.stringify(path.join(root, "scripts/perf/write-budget-guest.py"))})
wb = importlib.util.module_from_spec(spec); spec.loader.exec_module(wb)
data = json.load(sys.stdin)
print(json.dumps(${code}))`;
  const run = spawnSync("python3", ["-B", "-c", load], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const verdict = (over, budget = budgets.release) => python('wb.over_budget(data["result"], data["budget"])', { budget, result: {
  logBytesPerHour: 5 * MB, osStateBytesPerHour: 10 * MB, unattributedBytesPerHour: 10 * MB, journalLinesPerHour: 100, ...over } });

test("a quiet window passes; each budget fails on its own", () => {
  assert.deepEqual(verdict({}), []);
  assert.match(verdict({ logBytesPerHour: 74 * MB }).join(), /^logs 74\.0 MB\/h > 20/u);
  assert.match(verdict({ osStateBytesPerHour: 65 * MB }).join(), /^OS app state/u);
  assert.match(verdict({ journalLinesPerHour: 1955 }).join(), /^journal 1955 lines/u);
});

test("writes nobody is named for fail instead of passing as zero app state (VM manual: 624 MB/h, 2026-12-17)", () => {
  assert.match(verdict({ osStateBytesPerHour: 0, unattributedBytesPerHour: 624 * MB }, budgets.dev).join(), /no named writer/u);
});

test("writers are classed as journal, launched app or OS", () => {
  assert.deepEqual(python("[wb.classify(p) for p in data]", [
    "/system.slice/systemd-journald.service",
    "/user.slice/user-1000.slice/user@1000.service/app.slice/app-flatpak-org.example.App-1.scope",
    "/user.slice/user-1000.slice/user@1000.service/app.slice/run-u12.service",
    "/system.slice/system-user\\x2dsession\\x2dserver.slice/user-session-server@1000.service",
  ]), ["log", "thirdParty", "thirdParty", "os"]);
});
