"""appmage-download-worker waits for the network instead of failing.

First-Run spec §2: every attempt has a connect timeout, a stall limit and an
overall limit; "the network is down or behind a sign-in page" is a distinct
outcome (job phase waiting-for-network, exit 75, the .part kept for the next
job) from a real failure (not found, refused, checksum, disk full), and the
job's reason is a code, never a URL or curl output.
"""
import http.server
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"
sys.path.insert(0, str(ROOT))

_loader = SourceFileLoader("appmage_download_worker_net", str(ROOT / "appmage-download-worker"))
worker = module_from_spec(spec_from_loader(_loader.name, _loader))
_loader.exec_module(worker)


def _closed_port_url():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    return f"http://127.0.0.1:{port}/models/model.gguf"


class Source(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.body = bytes(range(256)) * 1024          # 256 KiB
        self.mode = "ok"                              # ok | 404 | 503 | portal | stall-once
        self.requests = 0

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_address[1]}/models/model.gguf"


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        src = self.server
        src.requests += 1
        if src.mode in ("404", "503"):
            payload = b"<html>error</html>"
            self.send_response(int(src.mode))
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        if src.mode == "portal":
            payload = b"<html><body>Sign in to this Wi-Fi</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        start = 0
        wanted = self.headers.get("Range")
        if wanted:
            start = int(wanted.split("=")[1].rstrip("-"))
        payload = src.body[start:]
        self.send_response(206 if start else 200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("ETag", '"v1"')
        if start:
            self.send_header("Content-Range", f"bytes {start}-{len(src.body) - 1}/{len(src.body)}")
        self.end_headers()
        if src.mode == "stall-once" and src.requests == 1:
            self.wfile.write(payload[:50_000])
            self.wfile.flush()
            time.sleep(20)                            # a dead connection that never closes
            return
        self.wfile.write(payload)


class Case(unittest.TestCase):
    def setUp(self):
        self.src = Source()
        threading.Thread(target=self.src.serve_forever, daemon=True).start()
        self.addCleanup(self.src.server_close)
        self.addCleanup(self.src.shutdown)
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.dest = self.dir / "model.gguf"
        self.enterContext(patch.object(worker.time, "sleep", lambda _s: None))

    def fetch(self, url=None):
        return worker._fetch_resumable(url or self.src.url, str(self.dest), lambda **_kw: None,
                                       len(self.src.body))


class NetworkOutcomeTests(Case):
    def test_unreachable_source_is_network_unavailable_and_keeps_the_part(self):
        part = Path(str(self.dest) + ".part")
        part.write_bytes(b"x" * 1000)
        started = time.monotonic()
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch(_closed_port_url())
        self.assertEqual(caught.exception.code, worker.NETWORK_UNAVAILABLE)
        self.assertLess(time.monotonic() - started, 20)
        self.assertEqual(part.read_bytes(), b"x" * 1000)   # the next job resumes it

    def test_every_attempt_has_connect_stall_and_overall_limits(self):
        seen = []
        real_popen = worker.subprocess.Popen

        def spy(cmd, *args, **kwargs):
            seen.append(cmd)
            return real_popen(cmd, *args, **kwargs)

        with patch.object(worker.subprocess, "Popen", spy):
            self.assertTrue(self.fetch())
        cmd = seen[0]
        for flag in ("--connect-timeout", "--speed-limit", "--speed-time", "--max-time"):
            self.assertIn(flag, cmd)

    def test_stalled_connection_is_cut_and_resumed(self):
        self.src.mode = "stall-once"
        with patch.object(worker, "STALL_SECONDS", 2), patch.object(worker, "STALL_BYTES_PER_S", 1000):
            started = time.monotonic()
            self.assertTrue(self.fetch())
        self.assertLess(time.monotonic() - started, 15)
        self.assertEqual(self.dest.read_bytes(), self.src.body)
        self.assertEqual(self.src.requests, 2)

    def test_not_found_fails_at_once_with_its_own_code(self):
        self.src.mode = "404"
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch()
        self.assertEqual(caught.exception.code, worker.NOT_FOUND)
        self.assertEqual(self.src.requests, 1)

    def test_server_error_is_not_network_down(self):
        self.src.mode = "503"
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch()
        self.assertEqual(caught.exception.code, worker.SERVER_UNAVAILABLE)

    def test_sign_in_page_is_never_saved_as_the_file(self):
        self.src.mode = "portal"
        with self.assertRaises(worker.TransferError) as caught:
            self.fetch()
        self.assertEqual(caught.exception.code, worker.NETWORK_UNAVAILABLE)
        self.assertFalse(self.dest.exists())
        part = Path(str(self.dest) + ".part")
        self.assertFalse(part.exists() and b"<html" in part.read_bytes())


class FakeStore:
    def __init__(self):
        self.updates = []

    def update(self, job_id, **changes):
        self.updates.append(changes)


class JobStateTests(unittest.TestCase):
    def run_with(self, error, kind="download.http"):
        store = FakeStore()

        def handler(_md, _update):
            raise error

        status = worker.run_job(store, "job", handler, {"kind": kind, "metadata": {}}, lambda **_kw: None)
        return status, store.updates[-1]

    def test_network_down_ends_waiting_for_network_with_its_exit_status(self):
        status, last = self.run_with(worker.TransferError(worker.NETWORK_UNAVAILABLE, "curl exit 7"))
        self.assertEqual(status, worker.EXIT_NETWORK)
        self.assertNotEqual(status, worker.EXIT_FAILED)
        self.assertEqual(last["phase"], "waiting-for-network")
        self.assertEqual(last["reason"], "network-unavailable")

    def test_real_failure_reason_is_a_code_without_urls_or_output(self):
        status, last = self.run_with(worker.TransferError(worker.CHECKSUM_MISMATCH, "got a, want b"))
        self.assertEqual(status, worker.EXIT_FAILED)
        self.assertEqual(last["reason"], "checksum-mismatch")
        self.assertNotIn("want", last["message"])
        status, last = self.run_with(RuntimeError("download failed after retries: https://example.invalid/x"))
        self.assertEqual(last["reason"], "transfer-failed")
        self.assertNotIn("https://", last["message"] + last["reason"])

    def test_disk_full_has_its_own_code(self):
        _status, last = self.run_with(OSError(28, "No space left on device"))
        self.assertEqual(last["reason"], "disk-full")


if __name__ == "__main__":
    unittest.main()
