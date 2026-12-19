"""Verify the live fixture cannot silently fall back to direct ICE."""
from pathlib import Path
import unittest

class EdgeTest(unittest.TestCase):
    def test_live_runner(self):
        runner = Path("scripts/just/test-webkit-live.sh").read_text()
        self.assertIn("ice-edge", runner)
        self.assertIn("appmage-edge", runner)
        self.assertIn("git-common-dir", runner)

    def test_relay_required(self):
        source = Path("scripts/test/webkit-ice-idle.py").read_text()
        self.assertIn("WebRTCICETransportPolicy.RELAY", source)
        self.assertIn('"iceTransportPolicy": "relay"', source)
        self.assertIn('relay_sides == {"sender", "browser"}', source)
        self.assertIn('typ relay', source)

if __name__ == "__main__":
    unittest.main()
