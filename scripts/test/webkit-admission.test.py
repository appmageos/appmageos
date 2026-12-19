"""Offline tests of the package guard and rollback. No mkosi or cloud usage."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("admission", "scripts/just/webkit-admission.py")
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)


class Admission(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.stage = self.repo / "stage"
        self.stage.mkdir()
        for name in api.PINS:
            (self.stage / name).write_bytes(name.encode())

    def test_stock(self):
        self.assertFalse(api.check(self.repo))
        self.assertFalse(api.check(self.repo / "absent"))
        self.assertIn("webkit-admission.py check", Path("scripts/build-os.sh").read_text())

    def test_local_archive_never_retries_bad_bytes_online(self):
        local = self.repo / "result.tar"
        local.write_bytes(b"invalid")
        with patch.object(api.subprocess, "run") as fetch:
            with self.assertRaisesRegex(ValueError, "digest"):
                api.prepare(local, self.stage)
            fetch.assert_not_called()

    def test_dangling_symlink_is_not_absence(self):
        local = self.repo / "result.tar"
        local.symlink_to("absent")
        with patch.object(api.subprocess, "run") as fetch:
            with self.assertRaises(ValueError):
                api.prepare(local, self.stage)
            fetch.assert_not_called()

    def test_absent_downloads_and_verifies(self):
        with patch.object(api.subprocess, "run") as fetch, patch.object(api, "extract") as check:
            api.prepare(self.repo / "missing", self.stage)
            fetch.assert_called_once()
            check.assert_called_once_with(self.stage / "result.tar", self.stage)

    def test_corrupt_archive(self):
        archive = self.repo / "result.tar"
        archive.write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "archive"):
            api.extract(archive, self.stage)
        self.assertFalse(api.check(self.repo))

    def test_partial_and_symlink(self):
        rice = self.repo / api.RICE
        rice.touch()
        with self.assertRaises(ValueError):
            api.check(self.repo)
        rice.unlink()
        rice.symlink_to(self.stage / api.RICE)
        (self.repo / api.WEBKIT).touch()
        with self.assertRaises(ValueError):
            api.check(self.repo)

    def test_soup_alone_cannot_enter_image(self):
        (self.repo / "libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst").touch()
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            api.check(self.repo)

    def test_final_link_failure(self):
        link = os.link
        def conflict(source, target):
            if target.name == api.WEBKIT:
                self.assertTrue((self.repo / api.RICE).is_file())
                self.assertTrue((self.repo / api.SOUP).is_file())
                target.write_bytes(b"other")
            link(source, target)
        with patch.object(os, "link", side_effect=conflict):
            with self.assertRaises(FileExistsError):
                api.publish(self.stage, self.repo)
        self.assertFalse((self.repo / api.RICE).exists())
        self.assertFalse((self.repo / api.SOUP).exists())
        self.assertEqual((self.repo / api.WEBKIT).read_bytes(), b"other")

    def test_invalid_package_digest(self):
        for name in api.PINS:
            (self.repo / name).write_bytes(b"invalid")
        with self.assertRaisesRegex(ValueError, "digest"):
            api.check(self.repo)

    def test_unexpected_version(self):
        (self.repo / "webkitgtk-6.0-99-1-x86_64.pkg.tar.zst").touch()
        with self.assertRaises(ValueError):
            api.check(self.repo)


if __name__ == "__main__":
    unittest.main()
