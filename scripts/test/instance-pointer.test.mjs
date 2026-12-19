// `just instance pointer` (scripts/just/instance-pointer.sh): what reaches the instance and what is refused.
// Runs against a fake instance store and a fake `run.sh` in a temp dir; the real move is tested in a headless
// Wayfire by scripts/test/remote-input-pointer/headless.sh (`just test-remote-input-pointer`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TOOL = path.join(ROOT, "scripts/just/instance.sh");
const GUEST = path.join(ROOT, "scripts/lib/instance-pointer-guest.sh");

async function sandbox() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "instance-pointer-"));
  const store = path.join(dir, "store.sh");
  await writeFile(store, `#!/usr/bin/env bash\n[[ "$1" == show && "$3" == default ]]\n`);
  const run = path.join(dir, "run.sh");
  const log = path.join(dir, "run.log");
  await writeFile(run, `#!/usr/bin/env bash\n{ printf 'ARGV:'; printf ' %q' "$@"; echo; echo "QGA_STDIN:\${QGA_STDIN:-}"; } >>"${log}"\ncat >"${dir}/stdin"\nexit "\${FAKE_EXIT:-0}"\n`);
  await chmod(store, 0o755);
  await chmod(run, 0o755);
  return { dir, log, env: { APPMAGE_INSTANCE_STORE: store, APPMAGE_INSTANCE_RUN: run } };
}

function tool(box, args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(TOOL, ["pointer", ...args], { env: { ...process.env, ...box.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", c => { stdout += c; });
    child.stderr.on("data", c => { stderr += c; });
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}
const readLog = async box => readFile(box.log, "utf8").catch(() => "");

test("defaults to the bottom-right corner and feeds the guest script over stdin", async () => {
  const box = await sandbox();
  try {
    const r = await tool(box, ["--instance", "default"]);
    assert.equal(r.code, 0, r.stderr);
    const log = await readLog(box);
    assert.match(log, /ARGV: --instance default -- sh\\ -s\\ --\\ 1\\ 1\\ \n/);
    assert.match(log, /QGA_STDIN:1/);
    assert.equal(await readFile(path.join(box.dir, "stdin"), "utf8"), await readFile(GUEST, "utf8"));
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});

test("passes --at fractions and --uid through", async () => {
  const box = await sandbox();
  try {
    const r = await tool(box, ["--instance", "default", "--at", "0.5,.25", "--uid", "1000"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(await readLog(box), /sh\\ -s\\ --\\ 0\.5\\ \.25\\ 1000/);
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});

test("refuses bad input before anything reaches the instance", async () => {
  const box = await sandbox();
  try {
    for (const args of [[], ["--instance", "nope"], ["--instance", "default", "--at", "1.5,0"], ["--instance", "default", "--at", "0.5"],
      ["--instance", "default", "--at", "0;reboot,1"], ["--instance", "default", "--uid", "1000;x"], ["--instance", "default", "--bogus"]]) {
      const r = await tool(box, args);
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`);
    }
    assert.equal(await readLog(box), "");
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});

test("a failure on the instance is exit 1", async () => {
  const box = await sandbox();
  try {
    assert.equal((await tool(box, ["--instance", "default"], { FAKE_EXIT: "3" })).code, 1);
  } finally { await rm(box.dir, { recursive: true, force: true }); }
});
