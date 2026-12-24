"""scripts/check-static-library-notices.py: notices for another version, or without a text or a source, are refused."""
import copy
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("notices", Path(__file__).resolve().parents[1] / "check-static-library-notices.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

PART = {"name": "voice", "license": "GPL-3.0-or-later", "texts": ["GPL.txt"], "source": "https://example.org/v.zip", "sha256": "a" * 64}
RECORD = {"crate": "speech-sys", "version": "1.0.0", "builtFrom": ["a"], "sourceArchive": "speech-1.0.0.src.tar.gz", "parts": [PART], "models": []}
DECLARED = {"README.md", "provenance.json", "GPL.txt"}


def lock(version="1.0.0", name="speech-sys"):
    return {"package": [{"name": name, "version": version}]}


class StaticLibraryNotices(unittest.TestCase):
    def found(self, locks=None, declared=DECLARED, publisher="speech-1.0.0.src.tar.gz speech_record_sha256=r1", **part):
        record = copy.deepcopy(RECORD)
        record["parts"][0].update(part)
        return check.problems(record, locks or {"a": lock(), "b": lock(name="other")}, declared, publisher, "r1")

    def test_matching_notices_are_fine(self):
        self.assertEqual(self.found(), [])
        self.assertEqual(self.found(publisher=None), [], "the public source tree has no publisher script")

    def test_a_new_version_needs_new_notices(self):
        self.assertIn("a is built with speech-sys 1.1.0, the notices are for 1.0.0", self.found({"a": lock("1.1.0")}))

    def test_every_program_with_the_package_is_named(self):
        self.assertEqual(len(self.found({"a": lock(), "b": lock()})), 1)
        self.assertEqual(len(self.found({"a": lock(name="other")})), 1)

    def test_a_part_needs_a_text_a_source_and_its_hash(self):
        self.assertEqual(len(self.found(source="", sha256="")), 2)
        self.assertEqual(self.found(declared=DECLARED - {"GPL.txt"}), ["GPL.txt is named but not declared to Git"])
        self.assertEqual(self.found(declared=DECLARED | {"old.txt"}), ["old.txt belongs to no part in provenance.json"])

    def test_we_keep_the_source(self):
        self.assertEqual(len(self.found(publisher="speech_record_sha256=r1")), 1)

    def test_the_kept_source_archive_is_made_from_this_record(self):
        self.assertEqual(len(self.found(publisher="speech-1.0.0.src.tar.gz speech_record_sha256=old")), 1)


class CheckedPackage(unittest.TestCase):
    PREBUILT = {"url": "https://example.org/v1.0.0/speech.tar.bz2", "sha256": "b" * 64}
    CONFIG = {"env": {"SHERPA_ONNX_LIB_DIR": {"value": "../.runtime/sherpa-onnx/1.0.0/lib", "relative": True, "force": True}}}
    FETCH = "scripts/fetch-sherpa-onnx.sh\n"
    BUILD = FETCH + "docker run -w /workspace/a builder cargo build --release --locked"

    def found(self, prebuilt=PREBUILT, config=CONFIG, build=BUILD):
        return check.build_problems({**RECORD, "prebuilt": prebuilt}, {"a": config}, {"build.sh": build})

    def test_a_checked_package_is_fine(self):
        self.assertEqual(self.found(), [])

    def test_the_package_needs_a_hash_and_the_right_version(self):
        self.assertEqual(len(self.found(prebuilt={})), 1)
        self.assertEqual(len(self.found(prebuilt={**self.PREBUILT, "sha256": ""})), 1)
        self.assertEqual(len(self.found(prebuilt={**self.PREBUILT, "url": "https://example.org/v1.1.0/speech.tar.bz2"})), 1)

    def test_cargo_never_downloads_it_itself(self):
        setting = self.CONFIG["env"]["SHERPA_ONNX_LIB_DIR"]
        for config in (None, {}, {"env": {"SHERPA_ONNX_LIB_DIR": {**setting, "force": False}}},
                       {"env": {"SHERPA_ONNX_LIB_DIR": {**setting, "value": "../.runtime/sherpa-onnx/0.9.0/lib"}}}):
            self.assertEqual(len(self.found(config=config)), 1, config)

    def test_the_lock_file_decides_the_version(self):
        self.assertEqual(self.found(build=self.FETCH + "docker run -w /workspace/a builder cargo build --release"), ["build.sh builds a without --locked"])

    def test_the_package_is_fetched_before_the_first_compile(self):
        other, own = "docker run -w /workspace/other builder cargo build --release\n", self.BUILD.removeprefix(self.FETCH)
        late = other + self.FETCH + own
        self.assertEqual(self.found(build=late), [])
        self.assertEqual(len(self.found(build=own)), 1)
        found = check.build_problems({**RECORD, "prebuilt": self.PREBUILT}, {"a": self.CONFIG}, {"scripts/build-os.sh": late})
        self.assertEqual(found, ["scripts/build-os.sh compiles before it has run scripts/fetch-sherpa-onnx.sh"])


if __name__ == "__main__":
    unittest.main()
