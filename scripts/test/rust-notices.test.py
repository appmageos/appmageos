#!/usr/bin/env python3
"""Licence notices for Rust crates (scripts/rust-notices.py)."""
import importlib.util
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("rust_notices", ROOT / "scripts/rust-notices.py")
notices = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notices)


class Notices(unittest.TestCase):
    def crate(self, folder, licence="MIT", files=()):
        for name, text in files:
            (pathlib.Path(folder) / name).write_text(text)
        return {"name": "x", "version": "1", "license": licence, "license_file": None, "authors": ["A. Author"],
                "repository": None, "manifest_path": f"{folder}/Cargo.toml"}

    def test_expressions(self):
        for good in ("MIT", "MIT/Apache-2.0", "GPL-3.0-only OR MIT", "(MIT OR Apache-2.0) AND Unicode-3.0", "Apache-2.0 WITH LLVM-exception OR MIT"):
            self.assertTrue(notices.allowed(good), good)
        for bad in (None, "", "GPL-3.0-only", "MIT AND MPL-2.0", "(MIT OR ISC) AND LGPL-2.1-only", "MIT AND", "Apache-2.0 WITH Other-exception"):
            self.assertFalse(notices.allowed(bad), bad)

    def test_a_crate_we_may_not_ship_or_without_a_text_is_named(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(len(notices.notices({("x", "1"): (self.crate(folder, "AGPL-3.0-only", [("LICENSE", "text")]), ["shell"])})[1]), 1)
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(len(notices.notices({("x", "1"): (self.crate(folder, "ISC"), ["shell"])})[1]), 1)
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(len(notices.notices({("x", "1"): (self.crate(folder, None), ["shell"])})[1]), 2)

    def test_the_crates_own_text_is_used_once(self):
        with tempfile.TemporaryDirectory() as folder:
            crate = self.crate(folder, files=[("LICENSE-MIT", "the crate's own text")])
            text, problems = notices.notices({("x", "1"): (crate, ["shell"]), ("y", "2"): ({**crate, "name": "y"}, ["meshd"])})
        self.assertEqual(problems, [])
        self.assertEqual(text.count("the crate's own text"), 1)
        self.assertIn("x 1, y 2", text)

    def test_a_forgotten_mit_text_names_the_authors(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertIn("Copyright (c) A. Author", notices.texts(self.crate(folder))[0])

    def test_only_linked_crates_count(self):
        def node(name, *deps):
            return {"id": name, "deps": [{"pkg": pkg, "dep_kinds": [{"kind": kind}]} for pkg, kind in deps]}
        packages = [{"id": name, "source": None if name == "own" else "registry"} for name in ("own", "a", "b", "tool")]
        metadata = {"packages": packages, "resolve": {"root": "own", "nodes": [node("own", ("a", None), ("tool", "build")), node("a", ("b", None)), node("b"), node("tool")]}}
        self.assertEqual({crate["id"] for crate in notices.linked(metadata)}, {"a", "b"})

    def test_every_program_of_the_build_is_covered(self):
        text = (ROOT / "scripts/build-os.sh").read_text()
        self.assertEqual(len(notices.programs(text)), text.count("cargo build --release"))


if __name__ == "__main__":
    unittest.main()
