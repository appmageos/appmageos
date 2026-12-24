// `just instance monitor` (scripts/just/instance-monitor.sh): what reaches the instance and what is refused,
// against a fake instance store, a fake run.sh and a fake /sys/class/drm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GUEST = path.join(ROOT, "scripts/lib/instance-monitor-guest.sh");

test("sends the guest script with the action and connector, and refuses anything else", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "instance-monitor-"));
  try {
    const store = path.join(dir, "store.sh"), run = path.join(dir, "run.sh"), log = path.join(dir, "log");
    await writeFile(store, `#!/usr/bin/env bash\n[[ "$1" == show && "$3" == default ]]\n`);
    await writeFile(run, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >>"${log}"\ncat >"${dir}/stdin"\n`);
    await Promise.all([store, run].map((file) => chmod(file, 0o755)));
    const tool = (...args) => spawnSync(path.join(ROOT, "scripts/just/instance.sh"), ["monitor", ...args], { encoding: "utf8", env: { ...process.env, APPMAGE_INSTANCE_STORE: store, APPMAGE_INSTANCE_RUN: run } }).status;
    assert.equal(tool("unplug", "--instance", "default"), 0);
    assert.equal(tool("plug", "--instance", "default", "--connector", "HDMI-A-1"), 0);
    assert.equal(await readFile(log, "utf8"), "--instance default -- sh -s -- unplug Virtual-2\n--instance default -- sh -s -- plug HDMI-A-1\n");
    assert.equal(await readFile(path.join(dir, "stdin"), "utf8"), await readFile(GUEST, "utf8"));
    for (const bad of [["reboot", "--instance", "default"], ["plug"], ["plug", "--instance", "other"], ["plug", "--instance", "default", "--connector", "x;id"]]) assert.equal(tool(...bad), 2, bad.join(" "));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("enable switches the kernel's connector on", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "drm-"));
  try {
    await mkdir(path.join(dir, "card1-Virtual-2"));
    await writeFile(path.join(dir, "card1-Virtual-2/status"), "disconnected\n");
    const guest = (...args) => spawnSync("sh", [GUEST, ...args], { encoding: "utf8", env: { ...process.env, APPMAGE_DRM_DIR: dir } });
    assert.match(guest("enable", "Virtual-2").stdout, /card1-Virtual-2: on/u);
    assert.equal(guest("enable", "Virtual-9").status, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
