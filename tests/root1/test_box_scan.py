"""Check the scan boundary on Podman-style tar files without extracting members."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_security_server.box_scan import scan_export


class BoxScanTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.source = self.root / "home.tar"
        self.seen = []
        self.limit = 8192
        self.stopped = False
        self.verdicts = [0, 0, 0]
        self.build()

    def tearDown(self):
        scratch = self.root / ".box-exports"
        self.assertEqual(list(scratch.iterdir()), [])
        self.assertCountEqual(self.root.iterdir(), [self.source, scratch])

    def build(self, format=tarfile.PAX_FORMAT):
        with tarfile.open(self.source, "w", format=format) as archive:
            for name in ("a", "b"*180, "c"):
                header = tarfile.TarInfo(name)
                header.size = 4096
                archive.addfile(header, BytesIO(name[0].encode()*header.size))

    def inspect(self, paths):
        path, = paths
        self.assertLessEqual(path.stat().st_size, self.limit)
        with tarfile.open(path, "r:") as archive:
            member, = archive
            self.assertEqual(archive.extractfile(member).read(), member.name[0].encode()*4096)
            self.seen.append(member.name)
        return subprocess.CompletedProcess([], self.verdicts.pop(0))

    def scan(self, **changes):
        options = dict(scratch=self.root, limit=self.limit, max_entries=3,
                       scan=self.inspect, cancelled=lambda: self.stopped)
        return scan_export(self.source, **(options | changes))

    def test_complete_members_and_long_names_are_preserved(self):
        for format in (tarfile.PAX_FORMAT, tarfile.GNU_FORMAT):
            self.build(format)
            self.seen.clear()
            self.verdicts = [0, 0, 0]
            result, digest = self.scan()
            self.assertEqual(result.returncode, 0)
            self.assertEqual(self.seen, ["a", "b"*180, "c"])
            self.assertEqual(digest, sha256(self.source.read_bytes()).hexdigest())

    def test_later_detection_stops_and_never_approves_a_digest(self):
        self.verdicts = [0, 1]
        result, digest = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIsNone(digest)
        self.assertEqual(len(self.seen), 2)

    def test_final_detection_withholds_digest(self):
        self.verdicts = [0, 0, 1]
        result, digest = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIsNone(digest)

    def test_mid_scan_cancel(self):
        def stop(paths):
            self.stopped = True
            return self.inspect(paths)
        with self.assertRaises(InterruptedError):
            self.scan(scan=stop)
        self.assertEqual(self.seen, ["a"])

    def test_scanner_failure_budget_and_oversized_entry(self):
        self.verdicts = [2]
        with self.assertRaisesRegex(RuntimeError, "scanner-unavailable"):
            self.scan()
        with self.assertRaisesRegex(RuntimeError, "file-too-large"):
            self.scan(limit=4096)
        with self.assertRaisesRegex(RuntimeError, "budget-exceeded"):
            self.scan(max_entries=1)

    def test_rejects_truncated_or_concatenated_archives(self):
        original = self.source.read_bytes()
        for invalid in (original[:32], original[:4096], original + original, original + b"x"):
            self.source.write_bytes(invalid)
            self.verdicts = [0, 0, 0]
            with self.assertRaisesRegex(RuntimeError, "invalid-box-archive"):
                self.scan()

    def test_rejects_global_headers_and_size_overrides(self):
        with tarfile.open(self.source, "w", pax_headers={"comment": "global"}) as archive:
            archive.addfile(tarfile.TarInfo("name"))
        with self.assertRaisesRegex(RuntimeError, "invalid-box-archive"):
            self.scan()
        with tarfile.open(self.source, "w") as archive:
            entry = tarfile.TarInfo("file")
            entry.pax_headers["size"] = "10"
            archive.addfile(entry)
        with self.assertRaisesRegex(RuntimeError, "invalid-box-archive"):
            self.scan()


if __name__ == "__main__":
    unittest.main()
