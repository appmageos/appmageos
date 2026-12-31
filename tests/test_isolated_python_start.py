"""A program started with `python3 -I` does not find the files beside it unless it names their folder first.

Without that it ends at its first import. The move of an account's data into its home did so at every sign-in."""
import ast
import os
import pathlib
import pwd
import re
import stat
import subprocess
import sys
import tempfile
import unittest

EXTRA = pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra"
ROOT = EXTRA / "usr/lib/appmage"
sys.path.insert(0, str(ROOT))
import appmage_user_dirs  # noqa: E402


def texts():
    for path in sorted(EXTRA.rglob("*")):
        if path.is_file() and not path.is_symlink() and "__pycache__" not in path.parts:
            try:
                yield path, path.read_text()
            except UnicodeDecodeError:
                continue


def neighbours_before_their_folder(source, names):
    """Modules beside the program that it imports at the top before it has added a folder to the path."""
    found = []
    for node in ast.parse(source).body:
        if "sys.path.insert(" in ast.unparse(node):
            break
        if isinstance(node, ast.Import):
            found += [alias.name for alias in node.names if alias.name.split(".")[0] in names]
        elif isinstance(node, ast.ImportFrom) and (node.level or node.module.split(".")[0] in names):
            found.append(node.module or ".")
    return found


class IsolatedPythonStart(unittest.TestCase):
    def test_copy_as_the_account_starts(self):
        # The real command of _run_as_user, only without root's change of account.
        with tempfile.TemporaryDirectory() as folder:
            fake = pathlib.Path(folder) / "setpriv"
            fake.write_text('#!/bin/sh\nwhile [ "${1#--}" != "$1" ]; do shift; done\ncd / && exec "$@"\n')
            fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
            real, asked = subprocess.run, []

            def run(command, **options):
                asked.append(command)
                return real([str(fake), *command[1:]], **options)

            subprocess.run = run
            try:
                appmage_user_dirs._run_as_user(pwd.getpwuid(os.getuid()), None)
            except RuntimeError as error:
                self.assertNotIn("ModuleNotFoundError", str(error))
            finally:
                subprocess.run = real
            self.assertEqual(asked[0][0], "setpriv")
            self.assertIn("-I", asked[0])

    def test_no_isolated_program_imports_a_neighbour_too_early(self):
        everything = dict(texts())
        whole = "\n".join(everything.values())
        names = {path.stem for path in ROOT.glob("*.py")} | {path.name for path in ROOT.iterdir() if path.is_dir()}
        checked = 0
        for path, source in everything.items():
            if ROOT not in path.parents or not (path.suffix == ".py" or source.startswith("#!/usr/bin/python3")):
                continue
            isolated = (re.match(r"#!\S*python3 .*-[A-Za-z]*I", source) or re.search(r'"-I".{0,120}?__file__', source, re.S)
                        or re.search(r"-I\b[^\n]{0,60}/" + re.escape(path.name) + r"\b", whole))
            if isolated:
                checked += 1
                self.assertEqual(neighbours_before_their_folder(source, names), [], path.relative_to(EXTRA))
        self.assertGreater(checked, 10, "the programs that start isolated are found")


if __name__ == "__main__":
    unittest.main()
