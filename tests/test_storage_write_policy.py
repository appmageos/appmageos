"""0.3: appmage-portable-write-policy.sh keeps the cache, migrates a 0.2 layout once,
and limits dirty page cache only on slow storage.

The script runs against a temporary root and a fake sysfs, with findmnt/mount/btrfs/chattr/lsattr
stubbed on PATH, so each case states the exact boot situation. Every case fails against the 0.2
script (the live case only because 0.2 wrote /etc without the test root) (git show 683c3bc1:mkosi.extra/usr/local/bin/
appmage-portable-write-policy.sh), which mounted tmpfs over /var/cache unconditionally:
APPMAGE_WRITE_POLICY_SCRIPT=<that file> python3 -m unittest tests.test_storage_write_policy
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest

REPO = Path(__file__).resolve().parents[1]
SCRIPT = Path(os.environ.get("APPMAGE_WRITE_POLICY_SCRIPT")
              or REPO / "mkosi.extra/usr/local/bin/appmage-portable-write-policy.sh")
UDEV_RULES = REPO / "mkosi.extra/usr/lib/udev/rules.d/61-appmage-slow-usb-queue.rules"

STUBS = {
    # Mount table: $STUB/mounts, one "mountpoint fstype source" per line; -T = longest prefix.
    "findmnt": r'''
        out=""; target=""; containing=false
        while [ $# -gt 0 ]; do case "$1" in -n) ;; -o) out="$2"; shift;; -T) containing=true;; *) target="$1";; esac; shift; done
        best=""; bestfs=""; bestsrc=""
        while read -r mp fs src; do
          if [ "$containing" = true ]; then
            case "$target/" in "$mp"/*|"$mp/") [ ${#mp} -gt ${#best} ] && { best="$mp"; bestfs="$fs"; bestsrc="$src"; };; esac
          elif [ "$mp" = "$target" ]; then best="$mp"; bestfs="$fs"; bestsrc="$src"; fi
        done < "$STUB/mounts"
        [ -n "$best" ] || exit 1
        case "$out" in FSTYPE) echo "$bestfs";; SOURCE) echo "$bestsrc";; *) echo "$best $bestfs";; esac
    ''',
    "mount": r'''echo "mount $*" >> "$STUB/calls"''',
    # Subvolumes: $STUB/subvols lists paths; No_COW: $STUB/nocow lists paths.
    "btrfs": r'''
        echo "btrfs $*" >> "$STUB/calls"
        [ "$1" = subvolume ] || exit 1
        case "$2" in
          show) grep -qxF "$3" "$STUB/subvols" ;;
          create) mkdir "$3" && echo "$3" >> "$STUB/subvols" ;;
          delete) grep -qxF "$3" "$STUB/subvols" || exit 1; rm -rf "$3"; grep -vxF "$3" "$STUB/subvols" > "$STUB/s.tmp"; mv "$STUB/s.tmp" "$STUB/subvols"; grep -vxF "$3" "$STUB/nocow" > "$STUB/n.tmp"; mv "$STUB/n.tmp" "$STUB/nocow" ;;
        esac
    ''',
    "chattr": r'''echo "chattr $*" >> "$STUB/calls"; if [ "$1" = +C ]; then shift; for p in "$@"; do echo "$p" >> "$STUB/nocow"; done; fi''',
    "lsattr": r'''
        p="${@: -1}"
        if grep -qxF "$p" "$STUB/nocow"; then echo "---------------C------ $p"; else echo "---------------------- $p"; fi
    ''',
}


class WritePolicy(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.root, self.sys, self.stub = base / "root", base / "sys", base / "stub"
        for d in (self.root / "var/lib/appmage/provisioning", self.root / "etc", self.root / "run",
                  self.sys / "class/block", self.sys / "class/bdi", self.sys / "fs/btrfs", self.stub / "bin"):
            d.mkdir(parents=True)
        for name in ("subvols", "nocow", "calls", "mounts"):
            (self.stub / name).write_text("")
        for name, body in STUBS.items():
            path = self.stub / "bin" / name
            path.write_text("#!/usr/bin/env bash\n" + textwrap.dedent(body))
            path.chmod(0o755)
        self.var = self.root / "var"
        self.proc = base / "procsys"
        (self.proc / "vm").mkdir(parents=True)
        for key, value in (("dirty_bytes", "0"), ("dirty_background_bytes", "0"),
                           ("dirty_ratio", "20"), ("dirty_background_ratio", "10")):
            (self.proc / "vm" / key).write_text(value)

    def tearDown(self):
        self.tmp.cleanup()

    # --- fixtures ---------------------------------------------------------------------------
    def mounts(self, *rows):
        (self.stub / "mounts").write_text("".join(f"{mp} {fs} {src}\n" for mp, fs, src in rows))

    def persistent(self):
        (self.var / "lib/appmage/provisioning/installed.json").write_text("{}")
        self.mounts((str(self.root), "ext4", "/dev/sdb2"), (str(self.var), "btrfs", "/dev/sdb3"))

    def subvolume(self, path, nocow):
        path.mkdir(parents=True, exist_ok=True)
        with open(self.stub / "subvols", "a") as h:
            h.write(f"{path}\n")
        if nocow:
            with open(self.stub / "nocow", "a") as h:
                h.write(f"{path}\n")

    def disk(self, bus_path, rotational="0"):
        """A var partition sdb3 on disk sdb, hanging off bus_path in /sys/devices."""
        node = self.sys / "devices" / bus_path / "block/sdb"
        (node / "sdb3").mkdir(parents=True)
        (node / "sdb3/partition").write_text("3")
        (node / "queue").mkdir()
        (node / "queue/rotational").write_text(rotational)
        (node / "queue/scheduler").write_text("[none] mq-deadline kyber bfq")
        (node / "queue/nr_requests").write_text("2")
        for bdi in ("8:16", "btrfs-1"):
            (self.sys / "class/bdi" / bdi).mkdir()
            (self.sys / "class/bdi" / bdi / "strict_limit").write_text("0")
            (self.sys / "class/bdi" / bdi / "max_bytes").write_text("1923428352")
            (self.sys / "class/bdi" / bdi / "max_ratio").write_text("100")
        (node / "bdi").symlink_to(self.sys / "class/bdi/8:16")
        (self.sys / "class/block/sdb").symlink_to(node)
        (self.sys / "class/block/sdb3").symlink_to(node / "sdb3")
        fs = self.sys / "fs/btrfs/965f56c3"
        (fs / "devices").mkdir(parents=True)
        (fs / "devices/sdb3").symlink_to(node / "sdb3")
        (fs / "bdi").symlink_to(self.sys / "class/bdi/btrfs-1")
        return node

    def run_policy(self):
        env = {**os.environ, "PATH": f"{self.stub / 'bin'}:{os.environ['PATH']}", "STUB": str(self.stub),
               "APPMAGE_POLICY_ROOT": str(self.root), "APPMAGE_POLICY_SYSFS": str(self.sys),
               "APPMAGE_POLICY_PROCSYS": str(self.proc),
               "APPMAGE_VAR_DEVICE": "/dev/sdb3"}
        return subprocess.run(["bash", str(SCRIPT)], env=env, capture_output=True, text=True, check=False)

    def calls(self):
        return (self.stub / "calls").read_text()

    def bdi(self, name, key):
        return (self.sys / "class/bdi" / name / key).read_text().strip()

    def state(self):
        path = self.root / "run/appmage/storage-class"
        return dict(l.split("=", 1) for l in path.read_text().split()) if path.exists() else {}

    # --- cases ------------------------------------------------------------------------------
    def test_cache_survives_a_reboot_on_a_persistent_install(self):
        self.persistent()
        self.disk("pci0000:00/0000:00:1d.0/nvme0")
        self.subvolume(self.var / "cache", nocow=True)
        page = self.var / "cache/appmage/users/1000/shell/WebKitCache/record"
        page.parent.mkdir(parents=True)
        page.write_text("cached")
        for _boot in range(2):
            result = self.run_policy()
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(page.read_text(), "cached")
        # Neither mounted over nor recreated (the No_COW repair's chattr leaves content alone).
        not_chattr = "".join(l for l in self.calls().splitlines(True) if not l.startswith("chattr "))
        self.assertNotIn("/var/cache", not_chattr.replace("/var/cache.", ""))
        self.assertIn("mount -t tmpfs -o mode=1777,nosuid,nodev,size=256M appmage-vartmp /var/tmp", self.calls())
        self.assertIn("Storage=none", (self.root / "etc/systemd/coredump.conf.d/90-appmage-portable-no-coredump.conf").read_text())

    def test_an_installed_var_without_a_tmp_directory_gets_its_mount_point(self):
        # A var the installer made has no /var/tmp: mount failed "mount point does not
        # exist" and the unit failed on first boot (test VM coexist e2e, 2026-12-17).
        self.persistent()
        self.disk("pci0000:00/0000:00:1d.0/nvme0")
        self.subvolume(self.var / "cache", nocow=True)
        self.assertFalse((self.var / "tmp").exists())
        result = self.run_policy()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.var / "tmp").is_dir())
        self.assertEqual((self.var / "tmp").stat().st_mode & 0o7777, 0o1777)

    def test_fast_internal_disk_is_untouched(self):
        self.persistent()
        node = self.disk("pci0000:00/0000:00:1d.0/nvme0")
        self.subvolume(self.var / "cache", nocow=True)
        self.assertEqual(self.run_policy().returncode, 0)
        self.assertEqual(self.state().get("class"), "fast")
        self.assertEqual(self.bdi("btrfs-1", "strict_limit"), "0")
        self.assertEqual(self.bdi("8:16", "max_bytes"), "1923428352")
        self.assertEqual(self.vm("dirty_bytes"), "0")
        self.assertEqual((node / "queue/scheduler").read_text(), "[none] mq-deadline kyber bfq")

    def vm(self, key):
        return (self.proc / "vm" / key).read_text().strip()

    def test_slow_usb_disk_gets_bounded_global_dirty_limits_and_bfq_but_no_strict_cap(self):
        # 2026-12-17: the 0.3 first cut's strict_limit + 2 MiB max_bytes on the btrfs-N and disk
        # bdis throttled every /var writer at ~1.4 MB dirty; link clicks froze the desktop.
        self.persistent()
        node = self.disk("pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host6/target6:0:0/6:0:0:0")
        (self.sys / "class/bdi/btrfs-1/strict_limit").write_text("1")  # a re-run after the old cut
        self.subvolume(self.var / "cache", nocow=True)
        result = self.run_policy()
        self.assertEqual(result.returncode, 0, result.stderr)
        for bdi in ("btrfs-1", "8:16"):
            self.assertEqual(self.bdi(bdi, "strict_limit"), "0", bdi)
            self.assertEqual(self.bdi(bdi, "max_bytes"), "1923428352", bdi)
        self.assertEqual(self.vm("dirty_bytes"), str(64 * 1024 * 1024))
        self.assertEqual(self.vm("dirty_background_bytes"), str(16 * 1024 * 1024))
        self.assertEqual((node / "queue/scheduler").read_text().strip(), "bfq")
        self.assertEqual(self.state(), {"class": "slow", "reason": "usb", "partition": "sdb3", "disk": "sdb",
                                        "dirty_bytes": "67108864", "dirty_background_bytes": "16777216",
                                        "scheduler": "bfq", "queue_slots": "64"})
        self.assertEqual((node / "queue/nr_requests").read_text().strip(), "64")

    def test_a_queue_that_is_already_deeper_is_left_alone(self):
        # UAS sticks and SD cards come with more slots than the policy asks for.
        self.persistent()
        node = self.disk("pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host6/target6:0:0/6:0:0:0")
        (node / "queue/nr_requests").write_text("256")
        self.subvolume(self.var / "cache", nocow=True)
        self.assertEqual(self.run_policy().returncode, 0)
        self.assertEqual((node / "queue/nr_requests").read_text().strip(), "256")
        self.assertEqual(self.state()["queue_slots"], "256")

    def test_the_slots_are_set_after_the_scheduler(self):
        # Switching the scheduler puts nr_requests back to the driver's default.
        text = SCRIPT.read_text()
        self.assertLess(text.index('echo bfq > "$SYS'), text.index('slots="$(deepen_queue'))

    def test_a_stick_plugged_in_later_gets_the_same_queue(self):
        script, rules = SCRIPT.read_text(), UDEV_RULES.read_text()
        slots = re.search(r"^SLOW_QUEUE_SLOTS=(\d+)$", script, re.M).group(1)
        rule = " ".join(l for l in rules.replace("\\\n", " ").splitlines() if l and not l.startswith("#"))
        self.assertIn(f'ATTR{{queue/nr_requests}}="{slots}"', rule)
        self.assertIn('ATTR{queue/nr_requests}=="2"', rule)  # usb-storage's number: nothing else is touched
        self.assertLess(rule.index('ATTR{queue/scheduler}="bfq"'), rule.index(f'ATTR{{queue/nr_requests}}="{slots}"'))

    def test_the_queue_rule_is_synced_and_loaded(self):
        # An image takes everything under mkosi.extra; a live sync copies only what it lists.
        sync = (REPO / "scripts/sync-all.sh").read_text()
        guest = "/usr/lib/udev/rules.d/61-appmage-slow-usb-queue.rules"
        self.assertIn(f'"mkosi.extra{guest}:{guest}"', sync)
        self.assertGreater(sync.index('"udevadm control --reload"'), sync.index(guest))

    def test_rotational_disk_counts_as_slow(self):
        self.persistent()
        self.disk("pci0000:00/0000:00:17.0/ata1", rotational="1")
        self.subvolume(self.var / "cache", nocow=True)
        self.run_policy()
        self.assertEqual(self.state()["reason"], "rotational")

    def test_a_virtio_disk_is_not_slow_for_its_rotational_flag(self):
        self.persistent()
        self.disk("pci0000:00/0000:00:03.0/virtio1", rotational="1")  # QEMU's default
        self.subvolume(self.var / "cache", nocow=True)
        self.run_policy()
        self.assertEqual(self.state()["class"], "fast")

    def test_portable_marker_counts_as_slow_and_override_sizes_the_cap(self):
        self.persistent()
        self.disk("pci0000:00/0000:00:1d.0/nvme0")
        self.subvolume(self.var / "cache", nocow=True)
        (self.var / "lib/appmage/provisioning/portable-usb-mode").write_text("")
        (self.var / "lib/appmage/provisioning/storage-class").write_text("dirty_bytes=33554432\n")
        self.run_policy()
        self.assertEqual(self.state()["reason"], "portable-marker")
        self.assertEqual(self.vm("dirty_bytes"), "33554432")
        self.assertEqual(self.vm("dirty_background_bytes"), "8388608")

    def test_a_0_2_cache_is_recreated_no_cow_once(self):
        self.persistent()
        self.disk("pci0000:00/0000:00:1d.0/nvme0")
        self.subvolume(self.var / "cache", nocow=False)  # 0.2: CoW, hidden under tmpfs since
        stale = self.var / "cache/ldconfig/aux-cache"
        stale.parent.mkdir(parents=True)
        stale.write_text("stale")
        self.assertEqual(self.run_policy().returncode, 0)
        self.assertFalse(stale.exists())
        self.assertIn(f"{self.var}/cache", (self.stub / "subvols").read_text().split())
        self.assertIn(f"{self.var}/cache", (self.stub / "nocow").read_text().split())
        self.assertIn(f"btrfs subvolume delete {self.var}/cache", self.calls())
        # The second boot keeps what the first one cached.
        fresh = self.var / "cache/appmage/users/1000/shell/WebKitCache/record"
        fresh.parent.mkdir(parents=True)
        fresh.write_text("kept")
        self.run_policy()
        self.assertEqual(fresh.read_text(), "kept")
        self.assertEqual(self.calls().count("subvolume delete"), 1)

    def nocow(self):
        return set((self.stub / "nocow").read_text().split())

    def test_cache_directories_made_before_the_flag_get_no_cow_once(self):
        # 2026-12-17 portable install: /var/cache had +C, but cache/appmage and every account's
        # cache below it were made first, so WebKit's HTTP cache and the rest stayed CoW.
        self.persistent()
        self.disk("pci0000:00/0000:00:1d.0/nvme0")
        self.subvolume(self.var / "cache", nocow=True)
        webkit = self.var / "cache/appmage/users/1000/appmage/browser/WebKitCache"
        webkit.mkdir(parents=True)
        (webkit / "record").write_text("cached")
        self.assertEqual(self.run_policy().returncode, 0)
        for path in (self.var / "cache/appmage", self.var / "cache/appmage/users/1000", webkit):
            self.assertIn(str(path), self.nocow(), path)
        self.assertEqual((webkit / "record").read_text(), "cached")
        before = self.calls().count("chattr")
        self.run_policy()
        self.assertEqual(self.calls().count("chattr"), before)  # the flag on cache/appmage says done

    def journal(self, nocow_files=False, flushed=False):
        mid = "44cedea8d27244378b3989e18c793be7"
        (self.root / "etc/machine-id").write_text(mid + "\n")
        jdir = self.var / "log/journal" / mid
        jdir.mkdir(parents=True)
        for name in ("system.journal", "user-1000.journal"):
            (jdir / name).write_text("entries")
            if nocow_files:
                with open(self.stub / "nocow", "a") as h:
                    h.write(f"{jdir / name}\n")
        if flushed:
            (self.root / "run/systemd/journal").mkdir(parents=True)
            (self.root / "run/systemd/journal/flushed").write_text("")
        return jdir

    def test_a_cow_journal_is_set_aside_before_the_flush(self):
        # journald creates system.journal at the flush, which systemd orders before the
        # tmpfiles +C on /var/log/journal: 111 MB of writes in 90 s for 145 lines on USB.
        self.persistent()
        self.disk("pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host6/target6:0:0/6:0:0:0")
        self.subvolume(self.var / "cache", nocow=True)
        jdir = self.journal()
        self.assertEqual(self.run_policy().returncode, 0)
        self.assertIn(str(jdir), self.nocow())
        self.assertIn(str(jdir.parent), self.nocow())
        names = sorted(p.name for p in jdir.iterdir())
        self.assertNotIn("system.journal", names)
        self.assertNotIn("user-1000.journal", names)
        self.assertEqual(len(names), 2, names)
        for name in names:
            self.assertRegex(name, r"^(system|user-1000)@[0-9a-f]{16}-[0-9a-f]{16}\.journal~$")
            self.assertEqual((jdir / name).read_text(), "entries")

    def test_a_no_cow_or_open_journal_is_left_alone(self):
        for nocow_files, flushed in ((True, False), (False, True)):
            with self.subTest(nocow_files=nocow_files, flushed=flushed):
                self.tearDown(); self.setUp()
                self.persistent()
                self.disk("pci0000:00/0000:00:1d.0/nvme0")
                self.subvolume(self.var / "cache", nocow=True)
                jdir = self.journal(nocow_files=nocow_files, flushed=flushed)
                self.assertEqual(self.run_policy().returncode, 0)
                self.assertEqual(sorted(p.name for p in jdir.iterdir()), ["system.journal", "user-1000.journal"])

    def test_live_session_keeps_the_capped_tmpfs(self):
        self.mounts((str(self.root), "erofs", "/dev/sda2"), (str(self.var), "tmpfs", "appmage-live-var"))
        self.disk("pci0000:00/0000:00:14.0/usb2/2-1")
        self.assertEqual(self.run_policy().returncode, 0)
        self.assertIn("mount -t tmpfs -o mode=0755,nosuid,nodev,size=1536M appmage-cache /var/cache", self.calls())
        self.assertNotIn("subvolume", self.calls())
        self.assertEqual(self.bdi("btrfs-1", "strict_limit"), "0")


if __name__ == "__main__":
    unittest.main()
