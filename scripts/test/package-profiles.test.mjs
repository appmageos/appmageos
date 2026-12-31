import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile), root = fileURLToPath(new URL("../../", import.meta.url));

test("package profile guard accepts current policy and rejects real regressions", async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "appmage-profile-guard-"));
  const conditions = ["vmtoolsd", "vmware-vmblock-fuse", "vboxservice", "hv_kvp_daemon", "hv_vss_daemon", "qemu-guest-agent",
    "systemd-firstboot", "greetd", "iwd", "bluetooth", "upower", "power-profiles-daemon",
    "podman", "podman-restart", "podman-auto-update", "podman-clean-transient"];
  const ownUnits = ["appmage-installerd", "appmage-default-user", "appmage-incus-permission-watch"];
  const files = ["scripts/check-package-profiles.sh", "scripts/lib/check-assertions.sh", "scripts/build-os.sh", "scripts/fetch-bun.sh", "scripts/sync-all.sh",
    "mkosi.conf", "mkosi.postinst", "mkosi.profiles/vm/mkosi.conf", "mkosi.profiles/release/mkosi.conf", "mkosi.profiles/dev-container/mkosi.conf",
    "mkosi.extra/etc/skel/.config/gtk-3.0", "mkosi.extra/etc/skel/.config/gtk-4.0", "mkosi.extra/etc/greetd", "mkosi.extra/usr/lib/appmage",
    "mkosi.extra/usr/lib/sysusers.d/appmage-greeter-network.conf", "subsystems/web-runtime/apps/system-ui-server/src/server/defaults",
    "subsystems/web-runtime/apps/system-ui-server/src/server/services/IconService.js",
    ...conditions.map(unit => `mkosi.extra/usr/lib/systemd/system/${unit}.service.d/appmage-virt-condition.conf`),
    ...ownUnits.map(unit => `mkosi.extra/usr/lib/systemd/system/${unit}.service`)];
  try {
    for (const source of files) {
      await mkdir(path.dirname(path.join(fixture, source)), { recursive: true });
      await cp(path.join(root, source), path.join(fixture, source), { recursive: true });
    }
    const check = () => exec("bash", [path.join(fixture, "scripts/check-package-profiles.sh")], { timeout: 10000 });
    await t.test("current authoritative profiles pass", async () => { await check(); });
    async function mutation(name, file, edit) {
      await t.test(name, async () => {
        const target = path.join(fixture, file), original = await readFile(target, "utf8");
        const changed = edit(original);
        assert.notEqual(changed, original, "fixture mutation must actually change an input");
        try {
          await writeFile(target, changed);
          await assert.rejects(check(), error => error.code !== 0 && /check-package-profiles.sh/u.test(error.stderr), "a real policy regression must fail with a diagnostic");
        } finally { await writeFile(target, original); }
      });
    }
    await mutation("missing shared clipboard bridge is rejected", "mkosi.conf", text => text.replace(/^    xclip\n/mu, ""));
    await mutation("retired Cage package is rejected", "mkosi.conf", text => `${text}\n    cage\n`);
    await mutation("VM duplicate compatibility package is rejected", "mkosi.profiles/vm/mkosi.conf", text => `${text}\n    xorg-xwayland\n`);
    await mutation("wrong hypervisor gate is rejected", "mkosi.extra/usr/lib/systemd/system/vboxservice.service.d/appmage-virt-condition.conf", text => text.replace("ConditionVirtualization=oracle", "ConditionVirtualization=vmware"));
    await mutation("a login screen that starts in a container is rejected", "mkosi.extra/usr/lib/systemd/system/greetd.service.d/appmage-virt-condition.conf", text => text.replace("=!container", "=container"));
    await mutation("an installer that starts in a container is rejected", "mkosi.extra/usr/lib/systemd/system/appmage-installerd.service", text => text.replace("ConditionVirtualization=!container\n", ""));
    await mutation("try-restart cannot replace the bounded hard shell refresh", "scripts/sync-all.sh", text => text.replace('timeout 15s systemctl --user -M "${user_name}@" restart appmage-desktop-shell.service', 'timeout 15s systemctl --user -M "${user_name}@" try-restart appmage-desktop-shell.service'));
    await t.test("unreadable negative-check input fails rather than passing as no match", async () => {
      const target = path.join(fixture, "mkosi.extra/etc/skel/.config/gtk-3.0"), backup = `${target}.owned-backup`;
      await rename(target, backup);
      try { await assert.rejects(check(), error => error.code !== 0 && /check-package-profiles.sh/u.test(error.stderr)); }
      finally { await rename(backup, target); }
    });
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
