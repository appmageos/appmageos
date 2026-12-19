// The verdict of `just session-leaks` (scripts/perf/session-leaks-guest.py).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const script = path.resolve(import.meta.dirname, "../perf/session-leaks-guest.py");
function python(code, input) {
  const run = spawnSync("python3", ["-B", "-c", `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("m", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
data = json.load(sys.stdin)
print(json.dumps(${code}))`], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const verdict = (server = {}, rest = {}) => python("m.verdict(data)", { hours: 0.5, compositors: [{ pid: 9, cpuPercent: 3 }], ...rest,
  servers: [{ uid: 1000, busConnections: 6, busGrowth: 0, openFiles: 90, openFilesGrowth: 0, filesLeftPercent: 99, ...server }] });

test("a healthy server passes, also when one connection comes in a short window", () => {
  assert.deepEqual(verdict(), []);
  assert.deepEqual(verdict({ busGrowth: 1 }, { hours: 0.05 }), []);
});

test("the test laptop of 2026-12-17 fails, already after half an hour of the leak", () => {
  assert.match(verdict({ busConnections: 126, busGrowth: 120, openFilesGrowth: 120 }).join(), /126 system bus.*grew by 120 in 30 min.*open files grew/u);
  assert.match(verdict({ busConnections: 4077, filesLeftPercent: 0 }, { compositors: [{ pid: 9, cpuPercent: 101 }] }).join(), /4077.*0% of its.*compositor 9/u);
});

test("dbus-broker's statistics are read per process and per account", () => {
  const v = (data) => ({ type: "x", data });
  const reply = JSON.stringify({ data: [{
    "org.bus1.DBus.Debug.Stats.PeerAccounting": v([[":1.1", { UnixUserID: v(1000), ProcessID: v(7) }, {}], [":1.2", { UnixUserID: v(1000), ProcessID: v(7) }, {}], [":1.3", { UnixUserID: v(0) }, {}]]),
    "org.bus1.DBus.Debug.Stats.UserAccounting": v([[1000, [["Bytes", 5, 9], ["Fds", 0, 4096]], {}]]) }] });
  const [connections, accounts] = python("m.parse_stats(data)", reply);
  assert.equal(connections[7], 2);
  assert.deepEqual(accounts[1000], [0, 4096]);
});
