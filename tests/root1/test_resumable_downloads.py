"""Interrupted artifact downloads resume with Range + If-Range.

A local HTTP server plays the object store/CDN: it can drop the connection
mid-body, honour or ignore Range, and replace the object between requests.
The DownloadManager http worker is exercised through real curl, the
subsystem stager through real urllib.
"""
import hashlib
import http.server
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
import re
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(ROOT))
from appmage_dbus_server import subsystems as ext  # noqa: E402

_loader = SourceFileLoader("appmage_download_worker", str(ROOT / "appmage-download-worker"))
worker = module_from_spec(spec_from_loader(_loader.name, _loader))
_loader.exec_module(worker)


class FakeObjectStore(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.body = bytes(range(256)) * 4096          # 1 MiB
        self.etag = '"v1"'
        self.honour_range = True
        self.drop_after = []                          # per-request byte caps, consumed in order
        self.requests = []                            # (range, if-range, status)

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_address[1]}/public/AppMageOS-test.img.xz"


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        store = self.server
        body, size = store.body, len(store.body)
        wanted, if_range = self.headers.get("Range"), self.headers.get("If-Range")
        start, status = 0, 200
        if wanted and store.honour_range and (if_range is None or if_range == store.etag):
            match = re.fullmatch(r"bytes=(\d+)-", wanted)
            start = int(match.group(1))
            if start >= size:
                store.requests.append((wanted, if_range, 416))
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = 206
        store.requests.append((wanted, if_range, status))
        payload = body[start:]
        self.send_response(status)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("ETag", store.etag)
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{size - 1}/{size}")
        self.end_headers()
        cap = store.drop_after.pop(0) if store.drop_after else None
        if cap is not None:
            self.wfile.write(payload[:cap])
            self.wfile.flush()
            self.close_connection = True
            self.connection.shutdown(2)
            return
        self.wfile.write(payload)


class ResumableDownloadCase(unittest.TestCase):
    def setUp(self):
        self.store = FakeObjectStore()
        threading.Thread(target=self.store.serve_forever, daemon=True).start()
        self.addCleanup(self.store.server_close)
        self.addCleanup(self.store.shutdown)
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.dest = self.dir / "image.img.xz"

    def assert_complete(self, body=None):
        body = self.store.body if body is None else body
        self.assertEqual(hashlib.sha256(self.dest.read_bytes()).hexdigest(), hashlib.sha256(body).hexdigest())


class WorkerResumeTests(ResumableDownloadCase):
    """appmage-download-worker http provider (App Center assets, AI models)."""

    def setUp(self):
        super().setUp()
        self.enterContext(patch.object(worker.time, "sleep", lambda _s: None))

    def fetch(self):
        return worker._fetch_resumable(self.store.url, str(self.dest), lambda **_kw: None,
                                       len(self.store.body))

    def test_interrupted_download_resumes_with_range_and_if_range(self):
        self.store.drop_after = [300_000]
        self.assertTrue(self.fetch())
        self.assert_complete()
        self.assertEqual(self.store.requests[1], ("bytes=300000-", '"v1"', 206))
        self.assertFalse(Path(str(self.dest) + ".part.validator").exists())

    def test_a_signal_that_ends_curl_too_is_a_cancel_or_a_pause(self):
        class Curl:
            """The signal went to the whole unit: curl is gone at the first look."""
            returncode, stdout = 2, None

            def __init__(self, asked):
                self.asked = asked

            def poll(self):
                self.asked.set()
                return self.returncode
        for asked in (worker.stop, worker.paused):
            self.addCleanup(asked.clear)
            with patch.object(worker.subprocess, "Popen", lambda *_a, **_k: Curl(asked)):
                self.assertFalse(self.fetch())
            asked.clear()

    def test_server_ignoring_range_restarts_instead_of_failing(self):
        self.store.drop_after = [300_000]
        self.store.honour_range = False
        self.assertTrue(self.fetch())
        self.assert_complete()
        self.assertEqual([r[2] for r in self.store.requests][-1], 200)

    def test_object_replaced_mid_download_never_splices_versions(self):
        self.store.drop_after = [300_000]
        old = self.store.body
        original_get = Handler.do_GET

        def replace_after_first(handler):
            original_get(handler)
            if len(self.store.requests) == 1:
                self.store.body, self.store.etag = bytes(reversed(old)), '"v2"'

        with patch.object(Handler, "do_GET", replace_after_first):
            self.assertTrue(self.fetch())
        self.assert_complete(bytes(reversed(old)))

    def test_stale_part_larger_than_object_restarts(self):
        Path(str(self.dest) + ".part").write_bytes(b"x" * (len(self.store.body) + 10))
        Path(str(self.dest) + ".part.validator").write_text('"v1"')
        self.assertTrue(self.fetch())
        self.assert_complete()
        self.assertIn(416, [r[2] for r in self.store.requests])


class SubsystemResumeTests(ResumableDownloadCase):
    """Root1 subsystem stager (Windows/extension .raw.zst images)."""

    def setUp(self):
        super().setUp()
        self.enterContext(patch.object(ext, "RETRY_SLEEP", lambda _s: None))

    def test_interrupted_download_resumes_with_range_and_if_range(self):
        self.store.drop_after = [300_000]
        ext.download_resumable(self.store.url, self.dest)
        self.assert_complete()
        self.assertEqual(self.store.requests[1], ("bytes=300000-", '"v1"', 206))

    def test_server_ignoring_range_rewrites_from_zero(self):
        self.store.drop_after = [300_000]
        self.store.honour_range = False
        ext.download_resumable(self.store.url, self.dest)
        self.assert_complete()

    def test_gives_up_after_bounded_attempts(self):
        self.store.drop_after = [10] * 10
        with self.assertRaises(OSError):
            ext.download_resumable(self.store.url, self.dest, attempts=3)
        self.assertEqual(len(self.store.requests), 3)


if __name__ == "__main__":
    unittest.main()
