// TASK-640 speed: the task corpus's doneMs counted a fixed 1 s sleep and the check's own os-cfg
// read (~1.2 s of the 3.66 s median, 2026-12-07 test laptop). doneMs is what a person waits: the final
// reply, or the read that first saw a result landing later; never the harness's own start-up.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const runner = path.join(path.dirname(fileURLToPath(import.meta.url)), "assistant-task-corpus.py");

/** Runs settle_done with a fake clock: the check passes from read number `passOn` (0 = never). */
function settle({ passOn, settle = 4, finalMs = 2000, cliMs = 150 }) {
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("corpus", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.CLI_MS = ${cliMs}
now = [100.0 + ${finalMs} / 1000]; reads = [0]; slept = [0.0]
def clock(): return now[0]
def sleep(s): now[0] += s; slept[0] += s
def check():
    reads[0] += 1; now[0] += 0.16
    return (${passOn} and reads[0] >= ${passOn}), {"read": reads[0]}
passed, observed, done = m.settle_done(check, ${finalMs}, 100.0, ${settle === null ? "None" : settle}, clock=clock, sleep=sleep)
print(json.dumps({"passed": bool(passed), "done": done, "reads": reads[0], "slept": slept[0]}))`;
  const out = spawnSync("python3", ["-I", "-c", code, runner], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test("a result in place at the reply is done at the reply, without the harness's own start-up", () => {
  const r = settle({ passOn: 1 });
  assert.equal(r.passed, true);
  assert.equal(r.done, 2000 - 150, "no fixed sleep and no check read counted");
  assert.equal(r.slept, 0, "the check runs at once");
});

test("a result that lands later is done when the read that first saw it started", () => {
  const r = settle({ passOn: 3 });
  assert.equal(r.passed, true);
  // reads at 2.00 s (fails), then each 0.25 s sleep + 0.16 s read: the 3rd read starts at 2.82 s.
  assert.ok(r.done >= 2800 && r.done <= 2830, `done ${r.done}`);
});

test("a result that never lands fails after the same settle window as before (1 s + settle)", () => {
  const r = settle({ passOn: 0, settle: 4 });
  assert.equal(r.passed, false);
  assert.equal(r.done, null);
  assert.ok(r.slept >= 3 && r.slept <= 5.1, `waited ${r.slept}s`);
});

test("a task that must change nothing is read once, a second after the reply", () => {
  const r = settle({ passOn: 1, settle: null });
  assert.equal(r.reads, 1);
  assert.equal(r.slept, 1);
});

test("a command that lives in the shell is looked for there, one in the app's window is not", () => {
  const catalogue = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../project/agent-contracts/generated/catalogue.json");
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("corpus", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([m.shell_part(name, sys.argv[2]) for name in ("files.quicklook.open", "files.quicklook.state", "files.navigate")]))`;
  const out = spawnSync("python3", ["-I", "-c", code, runner, catalogue], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const [open, state, navigate] = JSON.parse(out.stdout);
  assert.equal(open[0], "shell:system_overlay");
  assert.match(open[1], /^files\.quicklook\./u);
  assert.deepEqual(state, open);
  assert.equal(navigate, null);
});
