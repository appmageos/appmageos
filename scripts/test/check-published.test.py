#!/usr/bin/env python3
"""Tests of scripts/check-published.py and scripts/clear-download-cache.py, against a server of their own."""
import contextlib
import http.server
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / f"scripts/{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


published = load("check-published")
cache = load("clear-download-cache")


class Published(unittest.TestCase):
    def setUp(self):
        self.answers = answers = {}
        self.asked = asked = []

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self):
                asked.append(self.path)
                answer = answers.get(self.path, (404, b"not found"))
                if isinstance(answer, list):
                    answer = answer.pop(0) if len(answer) > 1 else answer[0]
                status, body = answer
                self.send_response(status)
                if status == 302:
                    self.send_header("Location", body.decode())
                    body = b""
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_HEAD(self):
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        (self.folder / "store/ab").mkdir(parents=True)
        (self.folder / "store/ab/one.cacnk").write_bytes(b"one")
        (self.folder / "store/ab/two.cacnk").write_bytes(b"two" * 1_000_000)

    def run_it(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = published.main([str(arg) for arg in args])
        return code, out.getvalue() + err.getvalue()

    def test_a_folder_that_is_there_as_uploaded(self):
        self.answers["/s/ab/one.cacnk"] = (302, b"/files/one")
        self.answers["/files/one"] = (200, b"one")
        self.answers["/s/ab/two.cacnk"] = (200, b"two" * 1_000_000)
        self.assertEqual(self.run_it(self.folder / "store", f"{self.base}/s"), (0, "2 published files read back, all as uploaded\n"))

    def test_an_old_not_found_is_wrong_though_head_looks_right(self):
        self.answers["/s/ab/one.cacnk"] = (302, b"/files/one")
        self.answers["/s/ab/two.cacnk"] = (200, b"two" * 1_000_000)
        code, said = self.run_it(self.folder / "store", f"{self.base}/s")
        self.assertEqual(code, 1)
        self.assertIn(f"WRONG {self.base}/s/ab/one.cacnk answers 404 (from {self.base}/files/one)", said)
        self.assertIn("1 of 2", said)

    def test_other_content_and_a_cut_file_are_wrong(self):
        one = self.folder / "store/ab/one.cacnk"
        self.answers["/a"] = (200, b"eno")
        self.assertIn("has other content", self.run_it(one, f"{self.base}/a")[1])
        self.answers["/a"] = (200, b"on")
        self.assertIn("has 2 bytes, not 3", self.run_it(one, f"{self.base}/a")[1])

    def test_it_waits_for_a_right_answer(self):
        self.answers["/a"] = [(404, b""), (200, b"one")]
        self.assertEqual(published.wrong_answers([(self.folder / "store/ab/one.cacnk", f"{self.base}/a")], wait=5, pause=0.05), [])
        self.assertEqual(self.asked, ["/a", "/a"])

    def test_no_server_and_no_secure_address_are_wrong(self):
        one = self.folder / "store/ab/one.cacnk"
        self.assertIn("gave no whole answer", self.run_it(one, "http://127.0.0.1:1/a")[1])
        self.assertIn("not a secure address", self.run_it(one, "http://downloads.invalid/a")[1])


class Clearing(unittest.TestCase):
    ZONE = "0" * 32

    def test_only_whole_addresses(self):
        for wrong in ("https://a.example", "https://a.example/", "http://a.example/x", "https://a.example/*", "a.example/x", "https://u@a.example/x"):
            with self.assertRaises(SystemExit):
                cache.addresses([wrong])
        self.assertEqual(cache.addresses(["https://a.example/x", "https://a.example/x"]), ["https://a.example/x"])

    def test_thirty_at_a_time_and_the_token_only_in_the_header(self):
        sent = []

        def send(request, timeout):
            sent.append(request)
            return io.BytesIO(b'{"success": true}')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            cache.clear([f"https://a.example/{i}" for i in range(31)], "s3cret", self.ZONE, send)
        self.assertEqual([len(json.loads(r.data)["files"]) for r in sent], [30, 1])
        self.assertEqual(sent[0].full_url, f"https://api.cloudflare.com/client/v4/zones/{self.ZONE}/purge_cache")
        self.assertEqual(sent[0].get_header("Authorization"), "Bearer s3cret")
        self.assertNotIn("s3cret", out.getvalue())

    def test_a_refusal_fails_and_names_no_token(self):
        with self.assertRaises(SystemExit) as refused:
            cache.clear(["https://a.example/x"], "s3cret", self.ZONE, lambda request, timeout: io.BytesIO(b'{"success": false, "errors": [{"code": 10000, "message": "s3cret"}]}'))
        self.assertIn("10000", str(refused.exception))
        self.assertNotIn("s3cret", str(refused.exception))

    def test_settings_come_from_the_file_or_the_environment(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "cache.env"
            with self.assertRaises(SystemExit):
                cache.settings({}, file)
            file.write_text(f'export CLOUDFLARE_CACHE_TOKEN="abc"\nCLOUDFLARE_ZONE_ID={self.ZONE}\n')
            self.assertEqual(cache.settings({}, file), ("abc", self.ZONE))
            self.assertEqual(cache.settings({"CLOUDFLARE_CACHE_TOKEN": "def"}, file), ("def", self.ZONE))

    def test_a_bad_address_is_refused_before_any_setting_is_read(self):
        done = subprocess.run([sys.executable, ROOT / "scripts/clear-download-cache.py", "https://a.example/*"], capture_output=True, text=True, env={**os.environ, "CLOUDFLARE_CACHE_TOKEN": "s3cret"})
        self.assertEqual(done.returncode, 1)
        self.assertNotIn("s3cret", done.stdout + done.stderr)


if __name__ == "__main__":
    unittest.main()
