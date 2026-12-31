"""/usr/bin/os-app-launch: what the system apps' desktop entries run (xdg-open, portals, native programs)."""
import base64
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROGRAM = ROOT / "mkosi.extra/usr/bin/os-app-launch"
BROWSER, FILES = "org.appmage.Browser", "org.appmage.Files"


def load():
    loader = importlib.machinery.SourceFileLoader("os_app_launch", str(PROGRAM))
    loader_spec = importlib.util.spec_from_loader("os_app_launch", loader)
    module = importlib.util.module_from_spec(loader_spec)
    loader.exec_module(module)
    return module


def codes_for(entry, app):
    """What an entry hands on: one link of the app's own kind, files, addresses as well, or nothing."""
    types = "".join(re.findall(r"^MimeType=(.*)$", entry, re.M))
    if app in (BROWSER, FILES):
        return "%U"
    if "x-scheme-handler/" in types:
        return "%u"
    return "%[FU]" if types else ""


class OsAppLaunchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="os-app-launch-")
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.log = self.home / "calls"
        self.answer = self.home / "answer"
        self.answer.write_text("0")
        fake = self.home / "os-cfg"
        fake.write_text(f"#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{self.log}'\nexit $(cat '{self.answer}')\n")
        fake.chmod(0o755)
        self.module = load()
        self.module.OS_CFG = str(fake)

    def run_with(self, *argv):
        """(exit code, what the session was asked, what was said)"""
        self.log.unlink(missing_ok=True)
        said = io.StringIO()
        with contextlib.redirect_stderr(said):
            code = self.module.main(list(argv))
        asked = []
        for line in self.log.read_text().splitlines() if self.log.exists() else []:
            command, _, encoded = line.rpartition(" ")
            method = re.fullmatch(r"rpc call DesktopAppRegistryRpc\.(launchApp|openUrl) --params-base64", command)
            self.assertTrue(method, command)
            params = json.loads(base64.urlsafe_b64decode(encoded))
            asked.append(params if method[1] == "launchApp" else (method[1], params))
        return code, asked, said.getvalue()

    def test_an_app_opens_by_its_id(self):
        self.assertEqual(self.run_with("org.appmage.Mail"), (0, [{"id": "org.appmage.Mail"}], ""))

    def test_the_browser_opens_web_addresses_as_they_are(self):
        for address in ("https://example.org/a?b=c&d=$(x)#e", "HTTP://example.org"):
            code, asked, _ = self.run_with(BROWSER, address)
            self.assertEqual((code, asked), (0, [{"id": BROWSER, "url": address, "startupIntent": "new"}]))

    def test_files_and_folders_open_by_address_or_path(self):
        folder = self.home / "My notes; $(x) ü"
        folder.mkdir()
        code, asked, _ = self.run_with(FILES, folder.as_uri(), str(folder), "file://localhost" + folder.as_uri()[7:])
        self.assertEqual((code, asked), (0, [{"id": FILES, "filePath": str(folder)}] * 3))

    def test_the_browser_gets_a_file_as_an_address(self):
        with tempfile.TemporaryDirectory() as folder:
            page = Path(folder) / "a page #1 50% ä?.html"
            page.write_text("x")
            asked = {"id": BROWSER, "url": page.as_uri(), "startupIntent": "new"}
            self.assertEqual(self.run_with(BROWSER, str(page), page.as_uri()), (0, [asked, asked], ""))
            self.assertRegex(asked["url"], r"/a%20page%20%231%2050%25%20%C3%A4%3F\.html$")

    def test_a_link_of_an_apps_own_kind_goes_to_the_session_as_it_is(self):
        for app, link in (("Mail", "mailto:pat@example.org?subject=a%20\"b\" $(id)"), ("Phone", "TEL:+15550100"), ("Chat", "whatsapp://send?phone=15550100")):
            self.assertEqual(self.run_with(f"org.appmage.{app}", link), (0, [("openUrl", {"url": link})], ""))
        for entry in (ROOT / "mkosi.extra/usr/share/applications").glob("*.desktop"):
            kinds = set(re.findall(r"x-scheme-handler/([\w.+-]+)", entry.read_text())) - {"http", "https"}
            if "Exec=/usr/bin/os-app-launch " in entry.read_text():
                self.assertEqual(kinds, set(self.module.LINKS.get(entry.stem, ())), entry.name)

    def test_everything_else_is_refused_before_anything_is_asked(self):
        here = self.home.as_uri()
        for argv in ((BROWSER, "javascript:alert(1)"), (BROWSER, "data:text/html,x"), (BROWSER, "ftp://example.org/x"), (BROWSER, "https:///x"),
                     (BROWSER, "http://[::1"), (FILES, "https://example.org/"), (FILES, "file://other.example/etc"), (FILES, "file:relative"), (FILES, "mailto:pat@example.org"), ("org.appmage.Mail", "tel:1"),
                     (FILES, here + "/gone"), (FILES, here + "%00"), (FILES, here, here + "/gone"), (FILES, *[here] * 21), ("../x",), ("-h",), ("a b",), ()):
            code, asked, said = self.run_with(*argv)
            self.assertEqual((code, asked), (2, []), argv)
            self.assertTrue(said.strip(), argv)

    def test_a_session_that_does_not_answer_is_an_error(self):
        self.answer.write_text("1")
        code, asked, said = self.run_with(BROWSER, "https://example.org/")
        self.assertEqual((code, len(asked)), (1, 1))
        self.assertIn("could not be opened", said)
        self.module.OS_CFG = str(self.home / "gone")
        self.assertEqual(self.run_with(BROWSER)[0], 1)

    def test_the_entries_name_apps_and_hand_on_only_what_the_app_takes(self):
        self.assertTrue(os.access(PROGRAM, os.X_OK))
        for entry in sorted((ROOT / "mkosi.extra/usr/share/applications").glob("*.desktop")):
            for line in re.findall(r"^Exec=/usr/bin/os-app-launch (.+)$", entry.read_text(), re.M):
                app, *codes = line.split()
                self.assertEqual(app, entry.stem)
                self.assertRegex(" ".join(codes), f"^(?:{codes_for(entry.read_text(), app)})$", entry.name)


if __name__ == "__main__":
    unittest.main()
