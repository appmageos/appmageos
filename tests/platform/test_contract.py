from __future__ import annotations

import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class PlatformCapabilityContractTests(unittest.TestCase):
    def read(self, relative):
        return (ROOT / relative).read_text(encoding="utf-8")

    def test_boot_probe_is_native_offline_bounded_and_fail_soft(self):
        unit = self.read("mkosi.extra/usr/lib/systemd/system/appmage-platform-capabilities.service")
        source = self.read("subsystems/platform-capabilities/src/main.rs")
        self.assertIn("TimeoutStartSec=20s", unit)
        self.assertIn("RestrictAddressFamilies=AF_UNIX", unit)
        self.assertNotIn("http", source.lower())
        # Two local programs, each only when it is there; the unit's time limit ends one that hangs.
        self.assertEqual(set(re.findall(r'Command::new\("([^"]+)"', source)), {"/usr/bin/nvidia-smi", "/usr/bin/modinfo"})
        self.assertEqual(source.count("Command::new("), 2)
        self.assertIn("if let Err(error) = write_atomic", source)

    def test_build_and_live_sync_compile_the_baseline_binary(self):
        build = self.read("scripts/build-os.sh")
        sync = self.read("scripts/sync-all.sh")
        config = self.read("subsystems/platform-capabilities/.cargo/config.toml")
        self.assertIn("target-cpu=x86-64", config)
        self.assertIn("subsystems/platform-capabilities", build)
        self.assertIn("appmage-platform-capabilities", sync)

    def test_root1_orders_after_but_does_not_require_probe_success(self):
        root_unit = self.read("mkosi.extra/usr/lib/systemd/system/appmage-dbus-server.service")
        self.assertIn("After=dbus.service polkit.service local-fs.target appmage-platform-capabilities.service", root_unit)
        self.assertIn("Wants=appmage-platform-capabilities.service", root_unit)
        self.assertNotIn("Requires=appmage-platform-capabilities.service", root_unit)


if __name__ == "__main__":
    unittest.main()
