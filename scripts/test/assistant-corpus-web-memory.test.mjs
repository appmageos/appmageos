// TASK-640: a corpus run on the test laptop (2026-12-07) ended in a kernel OOM that took the desktop
// session down: closed Browser tabs each left a web process behind. Every task row now carries
// what the previous task left once closed, so growth is visible task over task.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const runner = path.join(path.dirname(fileURLToPath(import.meta.url)), "assistant-task-corpus.py");

function fakeProc() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-proc-"));
  const proc = (pid, comm, uid) => {
    fs.mkdirSync(path.join(root, String(pid)));
    fs.writeFileSync(path.join(root, String(pid), "comm"), `${comm}\n`);
    fs.writeFileSync(path.join(root, String(pid), "status"), `Name:\t${comm}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
  };
  proc(10, "WebKitWebProces", 1000);
  proc(11, "WebKitWebProces", 1000);
  proc(12, "WebKitNetworkPr", 1000);
  proc(13, "WebKitWebProces", 953);
  proc(14, "shell", 1000);
  fs.mkdirSync(path.join(root, "self"));
  fs.writeFileSync(path.join(root, "meminfo"), "MemTotal:  7449596 kB\nMemAvailable:  1024000 kB\n");
  return root;
}

test("counts the person's web processes and the memory still available", () => {
  const root = fakeProc();
  const code = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("corpus", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m.web_memory(1000, sys.argv[2])))`;
  const out = spawnSync("python3", ["-I", "-c", code, runner, root], { encoding: "utf8" });
  fs.rmSync(root, { recursive: true, force: true });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { webProcesses: 2, memAvailableMB: 1000 });
});
