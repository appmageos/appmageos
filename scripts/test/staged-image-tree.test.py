"""The staged image tree is self-contained and safely moded (found 2026-12-16: the
20261216 dev image shipped user-session-server/node_modules as a link into the
developer's checkout, and /etc/subuid as 0664; neither image reached the desktop)."""
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CHECK = ROOT / "scripts/check-staged-image-tree.py"
INSTALL = ROOT / "scripts/install-user-session-server.sh"
APP = "subsystems/web-runtime/apps/user-session-server"


def run(*args, **kwargs):
    return subprocess.run(list(args), capture_output=True, text=True, timeout=120, **kwargs)


class CheckStagedImageTree(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.tree = self.tmp / "tree"
        app = self.tree / "usr/share/appmage/web-runtime/apps/app"
        app.mkdir(parents=True)
        (app / "main.js").write_text("")
        os.chmod(app / "main.js", 0o644)
        (app / "node_modules/.bin").mkdir(parents=True)
        (app / "node_modules/pkg").mkdir()
        os.symlink("../pkg", app / "node_modules/.bin/pkg")
        os.symlink("/usr/lib/systemd/system/graphical.target", self.tree / "usr/share/appmage/default.target")
        os.symlink("../apps", app / "apps")
        for directory, dirs, _ in os.walk(self.tree):
            for name in dirs:
                os.chmod(os.path.join(directory, name), 0o755)
        os.chmod(self.tree, 0o755)
        self.app = app

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def check(self):
        return run("python3", str(CHECK), str(self.tree))

    def test_a_self_contained_tree_passes(self):
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_linked_node_modules_is_refused(self):
        shutil.rmtree(self.app / "node_modules")
        os.symlink(str(self.tmp / "checkout/node_modules"), self.app / "node_modules")
        r = self.check()
        self.assertEqual(r.returncode, 1)
        self.assertIn("node_modules is a symlink", r.stderr)

    def test_absolute_link_to_a_workstation_path_is_refused(self):
        os.symlink("/home/someone/Projects/x", self.app / "escape")
        r = self.check()
        self.assertEqual(r.returncode, 1)
        self.assertIn("absolute link outside the image", r.stderr)

    def test_relative_link_climbing_out_of_the_tree_is_refused(self):
        os.symlink("../../../../../../../outside", self.app / "escape")
        r = self.check()
        self.assertEqual(r.returncode, 1)
        self.assertIn("relative link escapes the image", r.stderr)

    def test_group_writable_file_is_refused(self):
        (self.tree / "etc").mkdir(mode=0o755)
        (self.tree / "etc/subuid").write_text("")
        os.chmod(self.tree / "etc/subuid", 0o664)
        r = self.check()
        self.assertEqual(r.returncode, 1)
        self.assertIn("/etc/subuid: group/world-writable mode 0664", r.stderr)

    def test_a_file_that_runs_with_more_rights_is_refused(self):
        for mode in (0o4755, 0o2755):
            os.chmod(self.app / "main.js", mode)
            result = self.check()
            self.assertNotEqual(0, result.returncode)
            self.assertIn("runs with the rights of its owner", result.stderr + result.stdout)

    def test_a_secret_every_account_can_read_is_refused(self):
        folder = self.tree / "etc/appmage"
        folder.parent.mkdir(mode=0o755)
        folder.mkdir(mode=0o755)
        for name in ("online-accounts.env", "endpoints.env", "portal-token", "relay.key"):
            (folder / name).write_text("")
            os.chmod(folder / name, 0o644)
        (self.app / "token.js").write_text("")  # program code may be about tokens
        os.chmod(self.app / "token.js", 0o644)
        r = self.check()
        self.assertEqual(r.returncode, 1)
        for name in ("online-accounts.env", "portal-token", "relay.key"):
            self.assertIn(f"/etc/appmage/{name}: named like a secret", r.stderr)
            os.chmod(folder / name, 0o600)
        self.assertNotIn("endpoints.env", r.stderr)
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stderr)


class UserSessionServerFromWorktree(unittest.TestCase):
    """A linked git worktree has a .git *file*; it must still be staged from the index."""

    def test_worktree_build_copies_only_indexed_files(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        try:
            repo = tmp / "repo"
            (repo / "scripts").mkdir(parents=True)
            shutil.copy(INSTALL, repo / "scripts/")
            for rel in (APP, "subsystems/web-runtime/apps/machine-agent"):
                files = run("git", "-C", str(ROOT), "ls-files", "-z", rel).stdout.split("\0")
                for name in filter(None, files):
                    src, dst = ROOT / name, repo / name
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    if src.is_symlink():
                        os.symlink(os.readlink(src), dst)
                    else:
                        shutil.copy(src, dst)
            for so in ("remote-capture-poc/libgstappmagepipewire.so", "remote-capture-poc/libappmage-remote.so",
                       "remote-capture-poc/libappmage-capture.so", "remote-capture-poc/libappmage-a11y.so",
                       "voip/appmage_voip.so"):
                (repo / ".runtime/build" / so).parent.mkdir(parents=True, exist_ok=True)
                (repo / ".runtime/build" / so).write_text("")
            (repo / ".gitignore").write_text(".runtime/\nnode_modules\n")
            git = ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", str(repo)]
            self.assertEqual(run(*git, "init", "-q").returncode, 0)
            run(*git, "add", "-A")
            self.assertEqual(run(*git, "commit", "-qm", "fixture").returncode, 0)
            worktree = tmp / "worktree"
            self.assertEqual(run(*git, "worktree", "add", "-q", "--detach", str(worktree)).returncode, 0)
            self.assertTrue((worktree / ".git").is_file())
            shutil.copytree(repo / ".runtime", worktree / ".runtime")
            os.symlink(str(repo / APP / "node_modules"), worktree / APP / "node_modules")
            (worktree / APP / "stray-untracked.js").write_text("")
            root = tmp / "root"
            r = run("bash", str(worktree / "scripts/install-user-session-server.sh"), str(root),
                    env={**os.environ, "APPMAGE_SOURCE_ROOT": str(worktree)})
            self.assertEqual(r.returncode, 0, r.stderr)
            staged = root / "usr/share/appmage/web-runtime/apps/user-session-server"
            self.assertTrue((staged / "package.json").is_file())
            self.assertFalse(os.path.lexists(staged / "node_modules"), "linked node_modules was staged")
            self.assertFalse(os.path.lexists(staged / "stray-untracked.js"), "untracked file was staged")
        finally:
            shutil.rmtree(tmp)


class BuildWiring(unittest.TestCase):
    def test_build_os_sets_umask_normalizes_modes_and_checks_the_tree(self):
        build = (ROOT / "scripts/build-os.sh").read_text()
        head = build.split("\n", 8)[:8]
        self.assertIn("umask 022", head)
        self.assertIn('chmod -R a+rX,go-w "$BUILD_TREE"', build)
        # The one secret of the image is closed again after every mode was opened for reading.
        self.assertLess(build.index('chmod -R a+rX,go-w "$BUILD_TREE"'),
                        build.index('chmod 0600 "$BUILD_TREE/etc/appmage/online-accounts.env"'))
        self.assertIn('python3 scripts/check-staged-image-tree.py "$BUILD_TREE"', build)
        self.assertLess(build.index("check-staged-image-tree.py"), build.index('sudo "$MKOSI_BIN" "${ARGS[@]}"'))

    def test_postinst_seals_subuid_and_subgid_0644(self):
        postinst = (ROOT / "mkosi.postinst").read_text()
        self.assertIn("for idmap in /etc/subuid /etc/subgid; do", postinst)
        self.assertIn('chmod 0644 "$idmap"', postinst)


if __name__ == "__main__":
    unittest.main()
