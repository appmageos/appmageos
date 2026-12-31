// What a stopped run left behind is put away before the next one starts. A thing that is gone already needs no putting
// away; every other failure still stops the run, or it would go on with somebody's data changed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("assistant-task-corpus.py", import.meta.url));

function attempts(cases) {
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("corpus", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.live_note = lambda note: None
def fail(words):
    def run(): raise RuntimeError(words)
    return run
print(json.dumps({"worked": [m.attempt(what, fail(words)) for what, words in json.loads(sys.argv[2])], "left": len(m.NOT_PUT_BACK)}))`;
  const out = spawnSync("python3", ["-I", "-c", code, runner, JSON.stringify(cases)], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout);
}

test("a cleanup whose thing is gone already is done; every other failure is kept", () => {
  assert.deepEqual(attempts([
    ["cleanup {…}", "MediaRpc.removeLibraryFolder: Error: This folder isn't in the library (NOT_FOUND)"],
    ["cleanup {…}", "RPC method is unavailable (METHOD_NOT_FOUND)"],
    ["cleanup {…}", "the connection was lost"],
    ["settings", "no such setting (NOT_FOUND)"],
  ]), { worked: [true, false, false, false], left: 3 });
});

test("a run that starts while the idle screen is dimmed remembers the person's brightness, not the dimmed one", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "corpus-light-"));
  try {
    const seen = (now, theirs, shown) => {
      mkdirSync(path.join(folder, "lights/panel"), { recursive: true }); mkdirSync(path.join(folder, "saved"), { recursive: true });
      writeFileSync(path.join(folder, "lights/panel/brightness"), `${now}\n`); writeFileSync(path.join(folder, "lights/panel/max_brightness"), "65535\n"); writeFileSync(path.join(folder, "saved/panel"), `${theirs}`);
      const code = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("corpus", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(m.persons_brightness(int(sys.argv[2]), sys.argv[3], sys.argv[4]))`;
      const out = spawnSync("python3", ["-I", "-c", code, runner, String(shown), path.join(folder, "lights"), path.join(folder, "saved")], { encoding: "utf8" });
      assert.equal(out.status, 0, out.stderr); return Number(out.stdout);
    };
    assert.equal(seen(4195, 10486, 6), 16);      // dimmed to 40 %
    assert.equal(seen(10486, 10486, 16), 16);    // woken again
    assert.equal(seen(32768, 10486, 50), 50);    // changed by the person since
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
