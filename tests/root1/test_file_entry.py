import importlib.util
import pathlib
import tempfile
import threading
import unittest

PATH = pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage/appmage-file-entry.py"
SPEC = importlib.util.spec_from_file_location("appmage_file_entry", PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FileEntryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)

    def test_refuse_preserves_file_and_even_empty_directory(self):
        for directory in (False, True):
            with self.subTest(directory=directory):
                source = self.root / str(directory); destination = self.root / (str(directory) + "-target")
                if directory: source.mkdir(); destination.mkdir()
                else: source.write_text("source"); destination.write_text("user")
                with self.assertRaises(FileExistsError): MODULE.publish_entry(str(source), str(destination))
                self.assertTrue(source.exists()); self.assertTrue(destination.exists())
                if not directory: self.assertEqual("user", destination.read_text())

    def test_publish_preserves_symlink_and_replace_does_not_follow_destination(self):
        original = self.root / "original"; original.write_text("untouched")
        source = self.root / "link"; source.symlink_to("original")
        destination = self.root / "destination"; destination.symlink_to("original")
        MODULE.publish_entry(str(source), str(destination), "replace")
        self.assertTrue(destination.is_symlink()); self.assertEqual("original", str(destination.readlink()))
        self.assertEqual("untouched", original.read_text()); self.assertFalse(source.is_symlink())

    def test_two_competing_publishers_never_overwrite_the_winner(self):
        destination = self.root / "published"; barrier = threading.Barrier(2); outcomes = []
        sources = [self.root / "first", self.root / "second"]
        for source in sources: source.mkdir(); (source / "owned").write_text(source.name)
        def publish(source):
            barrier.wait(timeout=5)
            try: MODULE.publish_entry(str(source), str(destination)); outcomes.append("success")
            except FileExistsError: outcomes.append("exists")
        threads = [threading.Thread(target=publish, args=(source,)) for source in sources]
        for thread in threads: thread.start()
        for thread in threads: thread.join(timeout=5)
        self.assertTrue(all(not thread.is_alive() for thread in threads))
        self.assertCountEqual(["success", "exists"], outcomes)
        winner = (destination / "owned").read_text()
        self.assertFalse((self.root / winner).exists())
        self.assertEqual(1, sum(source.exists() for source in sources))

    def test_invalid_policy_or_same_path_has_no_effect(self):
        source = self.root / "entry"; source.write_text("owned")
        for policy, destination in (("arbitrary", self.root / "other"), ("refuse", source)):
            with self.assertRaises(ValueError): MODULE.publish_entry(str(source), str(destination), policy)
        self.assertEqual("owned", source.read_text())


if __name__ == "__main__": unittest.main()
