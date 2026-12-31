"""Image-size cleanup and guard (TASK-214).

Spec: project/docs/architecture/specs/image-size-and-partition-layout.md.
Run: python3 scripts/test/image-size-guard.test.py
"""
import importlib.util
import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("image_size_guard", REPO / "scripts/image-size-guard.py")
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
MIB = 1024 * 1024
BUDGET = json.loads((REPO / "mkosi.size-budget.json").read_text())


def write(path, size=0):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\0" * size)


def image_root(tmp, langs=("ar", "en", "es", "hi", "ta")):
    root = Path(tmp)
    for lang in langs:
        write(root / guard.I18N_DIR / f"{lang}.json")
    return root


class LocaleTest(unittest.TestCase):
    def test_ui_languages_come_from_the_i18n_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = image_root(tmp)
            write(root / guard.I18N_DIR / "index.json")  # not a language
            self.assertEqual(guard.ui_languages(root), ["ar", "en", "es", "hi", "ta"])

    def test_refuses_an_empty_language_list(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                guard.ui_languages(Path(tmp))
            with self.assertRaises(ValueError):
                guard.prune_locales(Path(tmp), [])

    def test_prune_keeps_every_variant_of_the_ui_languages(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = image_root(tmp)
            gettext = root / "usr/share/locale"
            for name in ("en", "en_GB", "en@quot", "es_MX", "ar", "hi", "ta_LK", "de", "zh_CN", "eo", "sr@latin"):
                write(gettext / name / "LC_MESSAGES/gtk40.mo", 10)
            write(gettext / "locale.alias", 10)
            sources = root / "usr/share/i18n/locales"
            for name in ("en_US", "en_IN", "es_MX", "ar_EG", "hi_IN", "ta_LK", "de_DE", "zh_CN",
                         "i18n", "i18n_ctype", "translit_combining", "iso14651_t1", "POSIX", "C", "eo"):
                write(sources / name, 10)
            guard.prune_locales(root, guard.ui_languages(root))
            self.assertEqual(sorted(p.name for p in gettext.iterdir()),
                             sorted(["en", "en_GB", "en@quot", "es_MX", "ar", "hi", "ta_LK", "locale.alias"]))
            self.assertEqual(sorted(p.name for p in sources.iterdir()),
                             sorted(["en_US", "en_IN", "es_MX", "ar_EG", "hi_IN", "ta_LK", "i18n", "i18n_ctype",
                                     "translit_combining", "iso14651_t1", "POSIX", "C", "eo"]))

    def test_locale_gen_selects_all_utf8_variants_of_the_ui_languages(self):
        supported = "\n".join([
            "en_US.UTF-8 UTF-8", "en_US ISO-8859-1", "en_GB.UTF-8 UTF-8", "en_IN UTF-8", "en_AU.UTF-8 UTF-8",
            "es_MX.UTF-8 UTF-8", "es_ES@euro ISO-8859-15", "ar_EG.UTF-8 UTF-8", "ar_IN UTF-8",
            "hi_IN UTF-8", "ta_IN UTF-8", "ta_LK UTF-8", "de_DE.UTF-8 UTF-8", "eo UTF-8", "zh_CN.UTF-8 UTF-8",
        ])
        self.assertEqual(guard.locale_gen_lines(supported, ["ar", "en", "es", "hi", "ta"]), [
            "en_US.UTF-8 UTF-8", "en_GB.UTF-8 UTF-8", "en_IN UTF-8", "en_AU.UTF-8 UTF-8", "es_MX.UTF-8 UTF-8",
            "ar_EG.UTF-8 UTF-8", "ar_IN UTF-8", "hi_IN UTF-8", "ta_IN UTF-8", "ta_LK UTF-8",
        ])

    def test_locale_gen_on_this_hosts_glibc_list_covers_regional_variants(self):
        host = Path("/usr/share/i18n/SUPPORTED")
        if not host.is_file():
            self.skipTest("no glibc SUPPORTED list on this host")
        lines = guard.locale_gen_lines(host.read_text(), ["ar", "en", "es", "hi", "ta"])
        names = {line.split(" ")[0] for line in lines}
        for expected in ("en_US.UTF-8", "en_GB.UTF-8", "en_IN", "es_MX.UTF-8", "ar_EG.UTF-8", "hi_IN", "ta_LK"):
            self.assertIn(expected, names)
        self.assertFalse(any(name.startswith(("de_", "zh_", "fr_")) for name in names))


class DocsTest(unittest.TestCase):
    def test_keeps_only_doc_appmage(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / "usr/share/doc/appmage/ai-agent/manifest.json", 10)
            write(root / "usr/share/doc/bash/README", 10)
            write(root / "usr/share/doc/README.txt", 10)
            guard.prune_docs(root)
            self.assertEqual([p.name for p in (root / "usr/share/doc").iterdir()], ["appmage"])
            self.assertTrue((root / "usr/share/doc/appmage/ai-agent/manifest.json").is_file())


class BudgetTest(unittest.TestCase):
    def _tree(self, tmp, appmage_mib):
        root = Path(tmp)
        write(root / "usr/share/appmage/big.bin", appmage_mib * MIB)
        write(root / "usr/bin/tool", MIB)
        write(root / "var/lib/huge.bin", 50 * MIB)  # not part of the root partition
        return root

    def test_over_a_directory_cap_fails_and_names_it(self):
        budget = {"totalMiB": 100, "directoriesMiB": {"/usr/share/appmage": 4, "/usr/bin": 10}}
        with tempfile.TemporaryDirectory() as tmp:
            report = guard.evaluate_tree(self._tree(tmp, 5), budget)
        self.assertEqual([c["directory"] for c in report["over"]], ["/usr/share/appmage"])
        self.assertEqual(report["totalBytes"], 6 * MIB)  # /var excluded

    def test_under_the_caps_passes(self):
        budget = {"totalMiB": 100, "directoriesMiB": {"/usr/share/appmage": 6, "/usr/bin": 10}}
        with tempfile.TemporaryDirectory() as tmp:
            report = guard.evaluate_tree(self._tree(tmp, 5), budget)
        self.assertEqual(report["over"], [])
        self.assertTrue(report["largestDirectories"])

    def test_hard_links_count_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root / "usr/bin/a", MIB)
            (root / "usr/bin/b").hardlink_to(root / "usr/bin/a")
            self.assertEqual(guard.directory_bytes(root, "/usr/bin"), MIB)

    def test_profile_mapping(self):
        self.assertEqual(guard.budget_profile("appmageos-release"), "release")
        self.assertEqual(guard.budget_profile("appmageos-dev"), "dev")
        self.assertEqual(set(BUDGET["profiles"]), {"release", "dev"})


class FloorTest(unittest.TestCase):
    def _table(self, root_bytes, verity_bytes):
        return {"partitiontable": {"sectorsize": 1, "partitions": [
            {"type": "C12A7328-F81F-11D2-BA4B-00A0C93EC93B", "size": 1024, "start": 0, "name": "esp"},
            {"type": guard.ROOT_TYPE.upper(), "size": root_bytes, "start": 1, "name": "AppMageOS_0.3.0-alpha.1"},
            {"type": guard.VERITY_TYPE.upper(), "size": verity_bytes, "start": 2, "name": "AppMageOS_0.3.0-alpha.1_verity"},
            {"type": guard.ROOT_TYPE.upper(), "size": 6 * 1024**3, "start": 3, "name": "_empty"},
            {"type": guard.VERITY_TYPE.upper(), "size": 64 * MIB, "start": 4, "name": "_empty"},
        ]}}

    @unittest.skipUnless(shutil.which("mkfs.ext4") and shutil.which("dumpe2fs"), "needs e2fsprogs")
    def test_a_dev_root_is_read_as_dumpe2fs_reads_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            for options in ([], ["-O", "^64bit"], ["-b", "1024"]):
                plain, inside = Path(tmp, "plain"), Path(tmp, "inside")
                plain.write_bytes(b"\0" * (24 * MIB))
                subprocess.run(["mkfs.ext4", "-q", "-F", *options, str(plain)], check=True)
                inside.write_bytes(b"\0" * (3 * MIB) + plain.read_bytes())
                out = subprocess.run(["dumpe2fs", "-h", str(plain)], check=True, capture_output=True, text=True).stdout
                field = lambda name: int(re.search(rf"(?m)^{name}: +(\d+)$", out)[1])
                self.assertEqual(guard.ext4_size(inside, 3 * MIB),
                                 (field("Block count") * field("Block size"), field("Free blocks") * field("Block size")))
            with self.assertRaises(SystemExit):
                guard.ext4_size(inside, 0)

    def test_the_image_check_does_not_need_dumpe2fs(self):
        """1.47.2 refuses the option together with an offset, after the whole image was built."""
        self.assertNotIn('"dumpe2fs"', (REPO / "scripts/image-size-guard.py").read_text())

    def test_floor_is_the_0_2_0_slot(self):
        self.assertEqual(guard.floors(BUDGET), (5_661_839_360, 44_593_152))
        self.assertEqual(int(5_661_839_360 * BUDGET["rootMarginFraction"]), 5_095_655_424)

    def test_root_boundary(self):
        self.assertTrue(guard.evaluate_release(self._table(5_095_655_424, 30 * MIB), BUDGET)[0])
        self.assertFalse(guard.evaluate_release(self._table(5_095_655_425, 30 * MIB), BUDGET)[0])

    def test_verity_boundary(self):
        self.assertTrue(guard.evaluate_release(self._table(3 * 1024**3, 44_593_152), BUDGET)[0])
        self.assertFalse(guard.evaluate_release(self._table(3 * 1024**3, 44_593_153), BUDGET)[0])


class BuildDefinitionTest(unittest.TestCase):
    """Every §1 removal is declared where the spec says."""

    def test_remove_files_are_declared(self):
        base = (REPO / "mkosi.conf").read_text()
        for path in ("/usr/lib/*.a", "/usr/lib/python3*/config-*/*.a", "/usr/share/gir-1.0", "/usr/share/gtk-doc",
                     "/usr/share/info", "/usr/lib/incus/agents/incus-agent.linux.aarch64",
                     "/usr/lib/incus/agents/incus-agent.windows.i686", "/usr/bin/podman-remote",
                     "/usr/bin/incus-migrate", "/usr/bin/qemu-system-i386", "/usr/lib/firmware/mrvl/prestera",
                     "/usr/share/fonts/noto-cjk/NotoSerifCJK-*"):
            self.assertRegex(base, rf"(?m)^    {re.escape(path)}$")
        for kept in ("incus-agent.linux.x86_64", "incus-agent.windows.x86_64", "NotoSansCJK"):
            self.assertNotIn(kept, base)
        dev = (REPO / "mkosi.profiles/dev/mkosi.conf").read_text()
        self.assertRegex(dev, r"(?m)^    /usr/share/man$")
        self.assertRegex(dev, r"(?m)^    /usr/include$")

    def test_release_root_is_compressed_and_minimized(self):
        conf = (REPO / "mkosi.profiles/release/mkosi.repart/10-root.conf").read_text()
        self.assertRegex(conf, r"(?m)^Compression=lz4hc$")
        self.assertRegex(conf, r"(?m)^Minimize=best$")
        self.assertNotRegex(conf, r"(?m)^SizeMinBytes=")

    def test_finalize_runs_the_guard(self):
        self.assertIn("image-size-guard.py\" finalize", (REPO / "mkosi.finalize").read_text())
        self.assertIn("image-size-guard.py\" locale-gen", (REPO / "mkosi.postinst").read_text())

    def test_build_script_prunes(self):
        build = (REPO / "scripts/build-os.sh").read_text()
        self.assertIn("test_umd2.js", build)
        for suffix in ("*.js.map", "*.mjs.map", "*.cjs.map", "*.css.map", "*.d.ts", "*.d.mts", "*.d.cts"):
            self.assertIn(f"'{suffix}'", build)
        self.assertRegex(build, r"for app_dir in system-ui-server user-session-server whatsapp-bridge; do")


class DevImageTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("mkfs.ext4") and shutil.which("sfdisk"), "needs mkfs.ext4 and sfdisk")
    def test_the_free_space_of_a_dev_root_is_read_inside_the_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            image, budget = Path(tmp) / "dev.raw", Path(tmp) / "budget.json"
            with image.open("wb") as file:
                file.truncate(64 * MIB)
            subprocess.run(["sfdisk", "-q", image], input=f"label: gpt\nstart=2048, size=122880, type={guard.ROOT_TYPE}\n",
                           text=True, check=True, capture_output=True)
            subprocess.run(["mkfs.ext4", "-q", "-F", "-E", f"offset={MIB}", image, "60M"], check=True, capture_output=True)
            check = ["python3", str(REPO / "scripts/image-size-guard.py"), "image", str(image), "--budget", str(budget)]
            for least, code in ((16 * MIB, 0), (128 * MIB, 1)):
                budget.write_text(json.dumps({"devMinFreeBytes": least}))
                run = subprocess.run(check, text=True, capture_output=True)
                self.assertEqual(run.returncode, code, run.stdout + run.stderr)


if __name__ == "__main__":
    unittest.main()
