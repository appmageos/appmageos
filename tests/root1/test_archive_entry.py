import base64
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
import zipfile

PATH = pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage/appmage-archive-entry.py"
SPEC = importlib.util.spec_from_file_location("appmage_archive_entry", PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def b64(name: bytes) -> str:
    return base64.b64encode(name).decode("ascii")


class ArchiveEntryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)

    def make_zip(self, name="a.zip", members=(("one.txt", b"1"), ("dir/two.txt", b"22"))):
        target = self.root / name
        with zipfile.ZipFile(target, "w") as archive:
            for member, data in members:
                archive.writestr(member, data)
        return str(target)

    def read(self, archive, index, name, out, max_bytes=1000, expect=None):
        return MODULE.read_member(archive, index, b64(name), str(out), max_bytes, expect)

    def test_list_reports_identity_with_ctime_and_exact_entries(self):
        result = MODULE.list_archive(self.make_zip(), 100)
        self.assertTrue(result["success"]); self.assertFalse(result["truncated"])
        self.assertEqual({"dev", "ino", "size", "mtimeNs", "ctimeNs"}, set(result["identity"]))
        self.assertTrue(all(isinstance(value, str) for value in result["identity"].values()))
        self.assertEqual(["one.txt", "dir/two.txt"], [entry["name"] for entry in result["entries"]])
        self.assertEqual([1, 2], [entry["size"] for entry in result["entries"]])

    def test_entry_cap_is_reported_as_truncated(self):
        result = MODULE.list_archive(self.make_zip(), 1)
        self.assertTrue(result["truncated"]); self.assertEqual(1, len(result["entries"]))

    def test_read_requires_exact_name_regular_type_and_cap_and_cleans_output(self):
        archive = self.make_zip()
        out = self.root / "out.bin"
        self.assertEqual(1, self.read(archive, 0, b"one.txt", out)["bytes"])
        self.assertEqual(b"1", out.read_bytes()); self.assertEqual(0o600, out.stat().st_mode & 0o777)
        for code, kwargs in (("ENTRY_CHANGED", dict(index=0, name=b"dir/two.txt")), ("TOO_LARGE", dict(index=1, name=b"dir/two.txt", max_bytes=1)),
                             ("ENTRY_NOT_FOUND", dict(index=9, name=b"one.txt"))):
            target = self.root / (code + ".bin")
            with self.subTest(code=code), self.assertRaises(MODULE.Failure) as caught:
                self.read(archive, out=target, **kwargs)
            self.assertEqual(code, caught.exception.code); self.assertFalse(target.exists())

    def test_output_is_exclusive_and_never_follows_a_symlink(self):
        archive = self.make_zip()
        victim = self.root / "victim"; victim.write_text("keep")
        link = self.root / "link"; link.symlink_to(victim)
        with self.assertRaises(MODULE.Failure) as caught: self.read(archive, 0, b"one.txt", link)
        self.assertEqual("OUTPUT_UNWRITABLE", caught.exception.code); self.assertEqual("keep", victim.read_text())
        existing = self.root / "existing"; existing.write_text("mine")
        with self.assertRaises(MODULE.Failure): self.read(archive, 0, b"one.txt", existing)
        self.assertEqual("mine", existing.read_text())

    def test_symlink_and_hardlink_members_are_not_read(self):
        source = self.root / "src"; source.mkdir()
        (source / "real").write_text("real"); (source / "sym").symlink_to("real"); os.link(source / "real", source / "hard")
        archive = self.root / "l.tar"
        subprocess.run(["tar", "-cf", str(archive), "-C", str(source), "sym", "real", "hard"], check=True)
        entries = MODULE.list_archive(str(archive), 100)["entries"]
        kinds = {entry["name"]: entry["type"] for entry in entries}
        self.assertEqual("symlink", kinds["sym"]); self.assertEqual("hardlink", kinds["hard"]); self.assertEqual("file", kinds["real"])
        for entry in entries:
            if entry["type"] in {"symlink", "hardlink"}:
                with self.subTest(name=entry["name"]), self.assertRaises(MODULE.Failure) as caught:
                    MODULE.read_member(str(archive), entry["index"], entry["nameB64"], str(self.root / ("o-" + entry["name"])), 100, None)
                self.assertEqual("ENTRY_NOT_REGULAR", caught.exception.code)

    def test_changed_archive_is_refused_before_and_replaced_after_the_open(self):
        archive = self.make_zip()
        identity = MODULE.list_archive(archive, 100)["identity"]
        expect = ":".join(identity[key] for key in ("dev", "ino", "size", "mtimeNs", "ctimeNs"))
        replacement = self.make_zip("next.zip", (("one.txt", b"changed"),))
        os.replace(replacement, archive)
        with self.assertRaises(MODULE.Failure) as caught: self.read(archive, 0, b"one.txt", self.root / "o", expect=expect)
        self.assertEqual("ARCHIVE_CHANGED", caught.exception.code); self.assertFalse((self.root / "o").exists())

    def test_in_place_modification_is_detected_by_the_descriptor_after_the_read(self):
        archive = self.make_zip()
        reader = MODULE.Reader(MODULE.load_library(), archive)
        try:
            with open(archive, "ab") as handle: handle.write(b"tail")
            with self.assertRaises(MODULE.Failure) as caught: reader.settle(archive)
            self.assertEqual("ARCHIVE_CHANGED", caught.exception.code)
        finally:
            reader.close()

    def test_short_writes_are_completed_and_the_output_is_verified(self):
        archive = self.make_zip("short.zip", (("big.bin", b"0123456789" * 50),))
        real_write = os.write
        calls = []

        def short_write(fd, data):
            # at most 3 bytes per call, like a pipe or a nearly full disk may do
            calls.append(len(data))
            return real_write(fd, bytes(data[:3]))

        MODULE.os.write = short_write
        try:
            out = self.root / "short.out"
            result = self.read(archive, 0, b"big.bin", out)
        finally:
            MODULE.os.write = real_write
        self.assertEqual(500, result["bytes"]); self.assertEqual(b"0123456789" * 50, out.read_bytes())
        self.assertGreater(len(calls), 100)

    def test_oversize_names_are_reported_by_length_and_never_encoded(self):
        long_name = "n" * (MODULE.MAX_NAME_BYTES + 10) + ".txt"
        archive = self.root / "long.tar"
        source = self.root / "src"; source.mkdir()
        try:
            (source / long_name[:200]).write_text("x")
        except OSError:
            self.skipTest("file system rejects the fixture name")
        with zipfile.ZipFile(self.root / "long.zip", "w") as z:
            z.writestr(long_name, b"x")
        result = MODULE.list_archive(str(self.root / "long.zip"), 100)
        record = result["entries"][0]
        self.assertTrue(record["nameTooLong"]); self.assertEqual("", record["nameB64"]); self.assertEqual("", record["name"])
        self.assertGreater(record["nameBytes"], MODULE.MAX_NAME_BYTES)
        with self.assertRaises(MODULE.Failure) as caught:
            MODULE.read_member(str(self.root / "long.zip"), 0, "", str(self.root / "o"), 100, None)
        self.assertIn(caught.exception.code, {"ENTRY_CHANGED", "ENTRY_NAME_TOO_LONG"})

    def test_a_write_that_makes_no_progress_fails_instead_of_spinning(self):
        archive = self.make_zip("zero.zip", (("f.bin", b"abcdef"),))
        real_write = os.write
        MODULE.os.write = lambda fd, data: 0
        try:
            out = self.root / "zero.out"
            with self.assertRaises(MODULE.Failure) as caught:
                self.read(archive, 0, b"f.bin", out)
        finally:
            MODULE.os.write = real_write
        self.assertEqual("OUTPUT_UNWRITABLE", caught.exception.code)
        self.assertFalse(out.exists())

    def test_cli_returns_one_deterministic_json_line_and_exit_status(self):
        archive = self.make_zip()
        good = subprocess.run([sys.executable, "-I", str(PATH), "list", archive], capture_output=True, text=True)
        self.assertEqual(0, good.returncode); self.assertEqual(1, len(good.stdout.strip().split("\n"))); self.assertTrue(json.loads(good.stdout)["success"])
        bad = subprocess.run([sys.executable, "-I", str(PATH), "list", str(self.root / "missing.zip")], capture_output=True, text=True)
        self.assertEqual(1, bad.returncode); self.assertEqual("ARCHIVE_UNREADABLE", json.loads(bad.stdout)["code"])
        garbage = self.root / "g.zip"; garbage.write_text("not an archive")
        broken = subprocess.run([sys.executable, "-I", str(PATH), "list", str(garbage)], capture_output=True, text=True)
        self.assertFalse(json.loads(broken.stdout)["success"])
        self.assertEqual("", good.stderr)


if __name__ == "__main__":
    unittest.main()
