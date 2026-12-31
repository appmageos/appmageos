#!/usr/bin/env python3
"""The check for known security faults in our own programs' libraries (scripts/check-library-advisories.py)."""
import importlib.util
import json
import pathlib
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("library_advisories", ROOT / "scripts/check-library-advisories.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

CARGO = """[[package]]
name = "ours"
version = "0.1.0"
[[package]]
name = "zip"
version = "2.4.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
"""
BUN = '{ "packages": { "zod": ["zod@3.25.76", "", {}, "sha512-x"], "@a/b/zod": ["@s/zod@4.0.0", "", {},], "here": ["here@workspace:x"], }, }'
NPM = {"packages": {"": {"name": "app", "version": "1.0.0"}, "../../packages/sdk": {"version": "0.1.0"}, "node_modules/@o/sdk": {"resolved": "../sdk", "link": True},
                    "node_modules/a/node_modules/b": {"version": "2.0.0", "resolved": "https://registry.npmjs.org/b/-/b-2.0.0.tgz"}}}
ZIP = ("crates.io", "zip", "2.4.2")
FAULT = {"id": "GHSA-1", "aliases": ["CVE-1"], "summary": "bad", "database_specific": {"severity": "HIGH"}}
GOOD = {"library": "crates.io zip", "versions": ["2.4.2"], "advisories": ["CVE-1"], "locks": ["a/Cargo.lock"], "why": "only compiles", "source": "https://example.org"}


class Libraries(unittest.TestCase):
    def test_published_libraries_are_read_and_our_own_are_not(self):
        self.assertEqual(check.cargo_libraries(CARGO), {ZIP})
        self.assertEqual(check.bun_libraries(BUN), {("npm", "zod", "3.25.76"), ("npm", "@s/zod", "4.0.0")})
        self.assertEqual(check.npm_libraries(json.dumps(NPM)), {("npm", "b", "2.0.0")})

    def test_every_lock_file_of_this_checkout_can_be_read(self):
        found = check.libraries(check.lock_files(), lambda name: (ROOT / name).read_text())
        self.assertGreater(len(found), 500)
        self.assertFalse([library for library in found if "appmage" in library[1]])

    def test_a_folder_without_libraries_is_refused(self):
        with self.assertRaises(SystemExit):
            check.libraries([], str)


class Faults(unittest.TestCase):
    def lines(self, *entries, locks=("a/Cargo.lock",)):
        return check.faults({ZIP: list(locks)}, {"crates.io zip 2.4.2": list(entries)})

    def test_one_fault_under_two_names_is_one_line(self):
        self.assertEqual(len(self.lines({"id": "RUSTSEC-1", "aliases": ["CVE-1"]}, FAULT)), 1)
        self.assertEqual(self.lines({"id": "RUSTSEC-1", "aliases": ["CVE-1"]}, FAULT)[0][1], "GHSA-1")
        self.assertEqual(len(self.lines(FAULT, {"id": "GHSA-2"})), 2)
        self.assertEqual(self.lines({**FAULT, "withdrawn": "2026-01-01"}), [])

    def test_a_decision_holds_for_its_version_its_programs_and_its_faults(self):
        self.assertEqual(check.report(self.lines(FAULT), [])[1], 1)
        self.assertEqual(check.report(self.lines(FAULT), [GOOD])[1], 0)
        self.assertGreater(check.report(self.lines(FAULT, locks=("a/Cargo.lock", "b/Cargo.lock")), [GOOD])[1], 0)
        for change in ({"why": ""}, {"source": ""}, {"versions": ["2.4.1"]}, {"advisories": ["CVE-2"]}, {"library": "npm zip"}):
            with self.subTest(change):
                self.assertGreater(check.report(self.lines(FAULT), [{**GOOD, **change}])[1], 0)

    def test_a_decision_nobody_needs_is_reported(self):
        self.assertEqual(check.report([], [GOOD])[1], 1)

    def test_no_answer_is_a_failure(self):
        with self.assertRaises(SystemExit):
            check.faults({ZIP: ["a/Cargo.lock"]}, {})
        with mock.patch.object(check, "API", "https://127.0.0.1:1"), self.assertRaises(SystemExit) as stopped:
            check.answers_of({ZIP: ["a/Cargo.lock"]})
        self.assertIn("nothing is known", str(stopped.exception))
        with mock.patch.object(check, "ask", return_value={"results": []}), self.assertRaises(SystemExit):
            check.answers_of({ZIP: ["a/Cargo.lock"]})

    def test_later_pages_are_read(self):
        pages = [{"results": [{"vulns": [{"id": "GHSA-1"}], "next_page_token": "p"}]}, {"results": [{"vulns": [{"id": "GHSA-2"}]}]}, {"id": "GHSA-1"}, {"id": "GHSA-2"}]
        with mock.patch.object(check, "ask", side_effect=pages) as asked:
            self.assertEqual([entry["id"] for entry in check.answers_of({ZIP: ["a/Cargo.lock"]})["crates.io zip 2.4.2"]], ["GHSA-1", "GHSA-2"])
        self.assertEqual(asked.call_args_list[1].args[1]["queries"][0]["page_token"], "p")


if __name__ == "__main__":
    unittest.main()
