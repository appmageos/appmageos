"""Phase 4 cutover (appmage-mesh-network.md P4-AC2): Root1 and appmage-rootctl carry no baseline
VPN (NetBird) code path. The mesh is the only private network; its Root1 methods are in mesh.py."""
from __future__ import annotations

import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
APPMAGE = ROOT / "mkosi.extra/usr/lib/appmage"


class NoBaselineVpnTests(unittest.TestCase):
    def test_root1_sources_never_run_netbird(self):
        sources = [APPMAGE / "appmage-dbus-server.py", APPMAGE / "appmage-rootctl",
                   *sorted((APPMAGE / "appmage_dbus_server").glob("*.py"))]
        hits = [str(p.relative_to(ROOT)) for p in sources if re.search(r"netbird", p.read_text(encoding="utf-8"), re.I)]
        self.assertEqual(hits, [], "NetBird is removed from Root1 (P4-AC2)")

    def test_no_supernet_root1_method_or_rootctl_verb(self):
        server = (APPMAGE / "appmage-dbus-server.py").read_text(encoding="utf-8")
        self.assertNotRegex(server, r"def Supernet\(")
        self.assertNotRegex((APPMAGE / "appmage-rootctl").read_text(encoding="utf-8"), r'command == "supernet"')

    def test_no_netbird_unit_or_preset_in_the_image(self):
        # The whole unit, preset and wants trees, both the image's and the factory /etc (review L4).
        trees = ["mkosi.extra/usr/lib/systemd", "mkosi.extra/etc/systemd", "mkosi.extra/usr/share/factory/etc/systemd"]
        hits = []
        for tree in trees:
            base = ROOT / tree
            if not base.exists():
                continue
            for path in base.rglob("*"):
                text = path.read_text(encoding="utf-8", errors="replace") if path.is_file() and not path.is_symlink() else ""
                if re.search(r"netbird|supernet", path.name, re.I) or re.search(r"netbird", text, re.I):
                    hits.append(str(path.relative_to(ROOT)))
        self.assertEqual(hits, [], "no baseline VPN unit, preset or wants link (P4-AC2)")

    def test_the_image_wipes_the_old_state_at_boot(self):
        # P4-AC6: systemd-tmpfiles removes the state on every boot (R = recursive remove), idempotently.
        conf = (ROOT / "mkosi.extra/usr/lib/tmpfiles.d/appmage-obsolete-baseline-vpn.conf").read_text(encoding="utf-8")
        entries = {tuple(line.split()[:2]) for line in conf.splitlines() if line.strip() and not line.lstrip().startswith("#")}
        self.assertIn(("R", "/var/lib/netbird"), entries)
        self.assertIn(("R", "/etc/netbird"), entries)
        self.assertIn(("r", "/etc/systemd/system/multi-user.target.wants/netbird.service"), entries)
        # Nothing else of the system may be listed there.
        for _, path in entries:
            self.assertRegex(path, r"netbird", path)


if __name__ == "__main__":
    unittest.main()
