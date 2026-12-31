"""The build refuses an image whose /etc a live start could not use as it is (scripts/generate-etc-factory.py)."""
import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("generate_etc_factory", pathlib.Path(__file__).resolve().parents[1] / "generate-etc-factory.py")
factory = importlib.util.module_from_spec(spec)
spec.loader.exec_module(factory)


class CompleteImage(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)
        self.put("etc/ld.so.cache", "cache")
        self.put("etc/passwd", "root:x:0:0::/root:/bin/sh\nmesh:x:970:970::/:/bin/sh\n")
        self.put("etc/group", "root:x:0:\nmesh:x:970:\nmesh-ctl:x:969:\n")
        self.put("usr/lib/sysusers.d/mesh.conf", '# accounts\nu! mesh - "Mesh" /var/lib/mesh\ng mesh-ctl -\nm mesh mesh-ctl\nr - 500-900\n')

    def put(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def test_a_complete_image_passes(self):
        self.assertEqual([], factory.missing_from_image(self.root))

    def test_what_is_missing_is_named(self):
        self.put("etc/ld.so.cache", "")
        self.put("usr/lib/sysusers.d/new.conf", "u late -\ng late-group -\n")
        found = "\n".join(factory.missing_from_image(self.root))
        for expected in ("ld.so.cache", "account late of new.conf", "group late-group of new.conf"):
            self.assertIn(expected, found)

    def test_a_masked_file_declares_nothing(self):
        self.put("usr/lib/sysusers.d/new.conf", "u late -\n")
        self.put("etc/sysusers.d/new.conf", "")
        self.assertEqual([], factory.missing_from_image(self.root))


if __name__ == "__main__":
    unittest.main()
