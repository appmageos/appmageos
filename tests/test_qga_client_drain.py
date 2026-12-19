"""qga-client reads the replies it still has due before it closes.

qemu-ga keeps a reply nobody read and spins on it at about 78% of a CPU, with no client
connected, until the next client drains it (found 2026-12-06). A client that gives up on a
slow reply (a timeout, an interrupt) must stay long enough to read it."""
import importlib.util
import json
import os
import socket
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_client():
    spec = importlib.util.spec_from_file_location("qga_client_under_test", ROOT / "scripts" / "qga-client.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ClampedSocket:
    """A real socket whose timeouts are capped, so the client's 15 s reply wait times out fast."""

    def __init__(self, *args):
        self._sock = socket.socket(*args)

    def settimeout(self, value):
        self._sock.settimeout(None if value is None else min(value, 0.3))

    def __getattr__(self, name):
        return getattr(self._sock, name)


class FakeAgent(threading.Thread):
    """Answers guest-sync-delimited at once and the next command after a delay."""

    def __init__(self, path, delay):
        super().__init__(daemon=True)
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(path)
        self.server.listen(1)
        self.delay = delay
        self.reply_delivered = None

    def run(self):
        conn, _ = self.server.accept()
        reader = conn.makefile("rb")
        sync = json.loads(reader.readline().lstrip(b"\xff"))
        conn.sendall(b"\xff" + json.dumps({"return": sync["arguments"]["id"]}).encode() + b"\n")
        reader.readline()  # the command
        time.sleep(self.delay)
        try:
            conn.sendall(json.dumps({"return": {"version": "test"}}).encode() + b"\n")
            # The client is still there and reads it: its close comes only after.
            conn.settimeout(3)
            self.reply_delivered = conn.recv(1) == b""
        except OSError:
            self.reply_delivered = False
        conn.close()


class DrainTest(unittest.TestCase):
    def test_a_timed_out_exchange_reads_its_reply_before_closing(self):
        client = load_client()
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "qga.sock")
            agent = FakeAgent(path, delay=1.0)
            agent.start()
            client.SOCKET_PATH = path
            client.socket = types.SimpleNamespace(AF_UNIX=socket.AF_UNIX, SOCK_STREAM=socket.SOCK_STREAM,
                                                  timeout=socket.timeout, error=socket.error, socket=ClampedSocket)
            with self.assertRaises(OSError):
                with client.qga_session() as send_recv:
                    send_recv("guest-info")
            agent.join(5)
            self.assertTrue(agent.reply_delivered, "the client closed with its reply still unread")

    def test_nothing_due_closes_at_once(self):
        client = load_client()
        sock = types.SimpleNamespace(settimeout=lambda v: None, recv=lambda n: self.fail("read with nothing due"))
        started = time.monotonic()
        client.drain(sock, 0)
        self.assertLess(time.monotonic() - started, 0.1)


if __name__ == "__main__":
    unittest.main()
