"""Folders and files that others reach have their mode whatever the umask is (appmage_modes.py), and the gate that keeps
it so (scripts/check-shared-modes.py)."""
import importlib.util, os, pathlib, stat, subprocess, sys, tempfile, unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import appmage_modes

spec = importlib.util.spec_from_file_location("check_shared_modes", ROOT / "scripts/check-shared-modes.py")
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


def mode(path):
    return stat.S_IMODE(os.lstat(path).st_mode)


class HelperTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name)

    def under(self, umask, action):
        before = os.umask(umask)
        try:
            return action()
        finally:
            os.umask(before)

    def test_folders_and_files_have_their_mode_under_every_umask(self):
        for umask in (0o077, 0o022, 0):
            with self.subTest(umask=oct(umask)):
                top = self.root / oct(umask)
                self.under(umask, lambda: appmage_modes.folder(top / "a/b", 0o711))
                os.close(self.under(umask, lambda: appmage_modes.create(top / "file", 0o644)))
                self.assertEqual([0o711, 0o711, 0o711, 0o644], [mode(top / name) for name in (".", "a", "a/b", "file")])

    def test_a_closed_folder_is_opened_and_what_is_above_it_stays(self):
        top = self.root / "top"
        (top / "in").mkdir(parents=True)
        os.chmod(top / "in", 0o700)
        os.chmod(top, 0o750)
        appmage_modes.folder(top / "in", 0o755)
        self.assertEqual((0o750, 0o755), (mode(top), mode(top / "in")))

    def test_a_link_is_never_followed_and_a_file_never_replaced(self):
        (self.root / "private").mkdir(mode=0o700)
        (self.root / "link").symlink_to("private")
        with self.assertRaises(OSError):
            appmage_modes.folder(self.root / "link", 0o755)
        self.assertEqual(0o700, mode(self.root / "private"))
        (self.root / "dangling").symlink_to("new")
        for name in ("link", "dangling"):
            with self.assertRaises(FileExistsError):
                appmage_modes.create(self.root / name, 0o644)


class GateTests(unittest.TestCase):
    def test_the_programs_as_they_are_pass(self):
        self.assertEqual([], gate.check())

    def test_every_way_to_lose_a_mode_is_refused(self):
        for line in ("os.mkdir(p, 0o755)", "os.makedirs(p, mode=0o711)", "p.mkdir(0o755)", "p.mkdir(mode=0o750)", "p.mkdir(mode=wanted)",
                     "os.open(p, os.O_WRONLY | os.O_CREAT, 0o644)", "p.touch(mode=0o644)", "os.mkfifo(p, 0o622)"):
            with self.subTest(line=line):
                self.assertEqual(1, len(gate.problems_in(line + "\n", "appmage-any")))
        for line in ("os.mkdir(p, 0o700)", "p.mkdir(mode=0o700)", "os.open(p, os.O_WRONLY | os.O_CREAT, 0o600)", "os.open(p, os.O_RDONLY)",
                     "os.mkdir(p, 0o755)  # shared-mode: this process has its own umask"):
            with self.subTest(line=line):
                self.assertEqual([], gate.problems_in(line + "\n", "appmage-any"))

    def test_every_folder_states_its_mode(self):
        for name in ("appmage_dbus_server/any.py", "appmage-any"):
            self.assertEqual(1, len(gate.problems_in("p.mkdir(parents=True)\n", name)))

    def test_every_unit_states_its_umask(self):
        self.assertEqual([], gate.check_units())
        start = "[Service]\nExecStart=/usr/lib/appmage/any\n"
        for unit in (start, start + "UMask=0022\n", start + "# umask: no\nUMask=0022\n"):
            with self.subTest(unit=unit):
                self.assertTrue(gate.unit_problem(unit))
        for unit in (start + "UMask=0077\n", start + "# umask: every account reads what it writes\nUMask=0022\n", "[Unit]\nDescription=x\n"):
            with self.subTest(unit=unit):
                self.assertIsNone(gate.unit_problem(unit))

    def test_a_new_storage_folder_is_open_to_pass_through_under_a_strict_umask(self):
        text = (ROOT / "mkosi.extra/usr/lib/appmage/prepare-persistent-storage").read_text()
        body = text[text.index("ensure_subvolume() {"):text.index("\n}\n") + 3]
        with tempfile.TemporaryDirectory() as folder:
            fake = 'btrfs() { [[ "$2" == create ]] && mkdir "$3"; }\n'
            subprocess.run(["bash", "-c", f"set -euo pipefail\numask 077\n{fake}{body}ensure_subvolume \"$1\"", "test", f"{folder}/home"], check=True)
            self.assertEqual(0o755, mode(f"{folder}/home"))


if __name__ == "__main__":
    unittest.main()
