import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const exec = promisify(execFile);

test("VM launcher detaches its session/stdin and preserves the standard SPICE arguments", async () => {
  const root = await mkdtemp("/tmp/appmage-instance-detach-");
  try {
    for (const directory of ["scripts/just", "scripts/lib", ".runtime", "bin"]) await mkdir(`${root}/${directory}`, { recursive: true });
    await copyFile("scripts/just/instance.sh", `${root}/scripts/just/instance.sh`);
    await copyFile("scripts/lib/vm-tpm.sh", `${root}/scripts/lib/vm-tpm.sh`);
    await copyFile("scripts/lib/vm-disks.sh", `${root}/scripts/lib/vm-disks.sh`);
    await writeFile(`${root}/scripts/lib/instance-store.sh`, '#!/bin/bash\nif [[ "$1" == show ]]; then printf "%s\\n" \'{"type":"vm","imageKind":"dev","headless":false}\'; fi\n', { mode: 0o755 });
    await writeFile(`${root}/scripts/run-vm.sh`, '#!/bin/bash\nprintf "%s\\n" "$@" > "$FIXTURE_STARTED"\nps -o sid= -p $$ > "$FIXTURE_SESSION"\nreadlink /proc/$$/fd/0 > "$FIXTURE_INPUT"\nprintf "Control endpoints: SSH 127.0.0.1:2222, QGA fixture\\n"\n', { mode: 0o755 });
    await writeFile(`${root}/bin/pgrep`, '#!/bin/bash\n[[ ! -f "$FIXTURE_INPUT" ]] || echo 4242\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, FIXTURE_STARTED: `${root}/started`, FIXTURE_SESSION: `${root}/session`, FIXTURE_INPUT: `${root}/input` };
    const { stdout: parentSession } = await exec("ps", ["-o", "sid=", "-p", String(process.pid)]);
    await exec("bash", [`${root}/scripts/just/instance.sh`, "start", "--name", "fixture", "--no-osportal"], { env, timeout: 10000 });
    assert.notEqual((await readFile(env.FIXTURE_SESSION, "utf8")).trim(), parentSession.trim());
    assert.equal((await readFile(env.FIXTURE_INPUT, "utf8")).trim(), "/dev/null");
    assert.deepEqual((await readFile(env.FIXTURE_STARTED, "utf8")).trim().split("\n"), ["--instance", "fixture", "--image-kind", "dev", "--no-osportal"]);
    const vm = await readFile("scripts/run-vm.sh", "utf8");
    assert.match(vm, /DISPLAY_TYPE="spice-app"/);
    assert.match(vm, /-chardev spicevmc,id=vdagent,name=vdagent/);
    assert.match(vm, /GRAPHICS_DEVICE="virtio-vga-gl/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
