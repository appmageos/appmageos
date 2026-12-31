"""check-box-network.py finds a start and a network of a Box outside the guarded way, and parts that no longer fit."""
import importlib.util
import pathlib
import shutil
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("check_box_network", ROOT / "scripts/check-box-network.py")
check = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(check)


class BoxNetwork(unittest.TestCase):
    def tree(self, path=None, old="", new=""):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        for name in (check.BOXES, check.FOLDER):
            shutil.copytree(ROOT / name, root / name)
        for name in (check.FIREWALL, check.PANEL):
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / name, root / name)
        if path:
            text = (root / path).read_text()
            self.assertIn(old, text)
            (root / path).write_text(text.replace(old, new))
        return check.problems(root)

    def test_the_tree_is_in_order(self):
        self.assertEqual(self.tree(), [])

    def test_ways_around_it_are_found(self):
        box = f"{check.BOXES}/LinuxBox.js"
        for path, old, new in (
                (box, "await this.startOnly(id, ", 'await this.run(["start", id], '),
                (box, "await this.startOnly(id, ", 'await this.run(["restart", id], '),
                (box, "await this.startOnly(id, ", 'await this.spawn([\n  "start", id], '),
                (box, "await this.startOnly(id, ", 'await exec("/usr/bin/podman", ["container", "start", id], '),
                (box, "await this.startOnly(id, ", 'await shell(`podman start ${id}`, '),
                (box, "await this.checkRunning(", "await this.skip("),
                (f"{check.FOLDER}/pasta", "user <= 65535", "user <= 99999"),
                (box, "--network=pasta:", "--network=bridge:"),
                (box, "...(networkBackend === \"pasta\" && boxNetworkEnvironment())", ""),
                (f"{check.BOXES}/WineBox.js", '"--init"', '"--init", "--network=pasta"'),
                (f"{check.BOXES}/WineBox.js", '"--init"', '"--init", "--network", mode'),
                (f"{check.BOXES}/BoxNetwork.js", "groups-from", "elsewhere"),
                (f"{check.FOLDER}/containers.conf", "/usr/lib/appmage/box-network", "/usr/lib/other"),
                (f"{check.FOLDER}/pasta", "--regid=1 ", ""),
                (check.FIREWALL, "meta skgid {BOX_GROUPS_FROM}-", "meta skgid 1000000-"),
                (check.PANEL, '"virbr0"', '"vmnet0"')):
            with self.subTest(path=path, new=new):
                self.assertNotEqual(self.tree(path, old, new), [])


if __name__ == "__main__":
    unittest.main()
