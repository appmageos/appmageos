"""systemd's service for ranges of accounts was asked at the first name lookup of every startup, and everything waited three
seconds until it was ready. Its own socket stays; only the entry in the list of name sources goes."""
from pathlib import Path
import unittest

REPO = Path(__file__).resolve().parents[1]
DROPIN = "usr/lib/systemd/system/systemd-nsresourced.socket.d/50-appmage-not-at-every-name-lookup.conf"


class NamesAtStartup(unittest.TestCase):
    def test_the_service_is_not_a_source_of_names(self):
        lines = [line for line in (REPO / "mkosi.extra" / DROPIN).read_text().splitlines() if line and not line.startswith("#")]
        self.assertEqual(lines[:2], ["[Socket]", "Symlinks="])   # empties the stock list first
        self.assertFalse([line for line in lines if "/run/systemd/userdb" in line])
        self.assertIn("Symlinks=/run/varlink/registry/io.systemd.NamespaceResource", lines)

    def test_a_live_sync_carries_it(self):
        self.assertIn(f"mkosi.extra/{DROPIN}:/{DROPIN}", (REPO / "scripts/sync-all.sh").read_text())


if __name__ == "__main__":
    unittest.main()
