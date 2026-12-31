"""scripts/check-machine-parts.py: a device that Machines offers can't be without its package or its file in the image."""
import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("check_machine_parts", pathlib.Path(__file__).resolve().parents[1] / "check-machine-parts.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

ROWS = check.parts((check.ROOT / check.PARTS).read_text())
FOUND = check.used(check.sources())
CONFIG = (check.ROOT / "mkosi.conf").read_text()


class MachineParts(unittest.TestCase):
    def test_the_repository_passes_and_the_code_is_really_read(self):
        self.assertEqual(check.problems(ROWS, FOUND, CONFIG), [])
        self.assertLessEqual(set(check.NEEDS), set(FOUND))
        self.assertEqual(set(check.NEEDS.values()), set(ROWS))

    def test_a_package_that_is_left_out_is_named(self):
        for package, _ in ROWS.values():
            found = check.problems(ROWS, FOUND, CONFIG.replace(f"    {package}\n", ""))
            self.assertEqual(len(found), 1, package)
            self.assertIn(package, found[0])
            self.assertEqual(len(check.problems(ROWS, FOUND, CONFIG.replace(f"    {package}\n", f"    # {package}\n"))), 1, "a comment is no package")

    def test_a_file_that_is_removed_again_is_named(self):
        for pattern in ("/usr/bin/swtpm", "/usr/bin/swt*", "/usr/bin"):
            found = check.problems(ROWS, FOUND, CONFIG.replace("RemoveFiles=\n", f"RemoveFiles=\n    {pattern}\n"))
            self.assertTrue(found and "/usr/bin/swtpm" in found[0], pattern)

    def test_a_new_device_needs_a_row(self):
        for text in ('devices.key = { type: "unix-hotplug" };', "'driver = \"virtio-gpu-rutabaga\"'", "`-display dbus,gl=on`"):
            found = check.problems(ROWS, {**FOUND, **check.used({"New.js": text})}, CONFIG)
            self.assertEqual(len(found), 1, text)
            self.assertIn("New.js", found[0])

    def test_the_finished_tree_is_checked(self):
        with tempfile.TemporaryDirectory() as tree:
            for file in [file for _, file in ROWS.values()] + ["/usr/lib/virtiofsd"]:
                path = pathlib.Path(tree) / file.lstrip("/")
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            self.assertEqual(check.missing(ROWS, tree), [])
            (pathlib.Path(tree) / "usr/lib/qemu/hw-usb-host.so").unlink()
            self.assertEqual(len(check.missing(ROWS, tree)), 1)


if __name__ == "__main__":
    unittest.main()
