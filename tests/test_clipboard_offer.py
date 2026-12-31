"""Copied files go on the clipboard in every type a program may ask for (a compositor of the test's own)."""
import json
import os
import pathlib
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib/appmage/appmage-clipboard-offer"


def text(value):
    data = value.encode() + b"\0"
    return struct.pack("=I", len(data)) + data + b"\0" * (-len(data) % 4)


class Compositor(threading.Thread):
    """Just enough of one: globals, a clipboard, and messages to the program that holds it."""

    def __init__(self, path, managers):
        super().__init__(daemon=True)
        self.managers = managers
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(path)
        self.listener.listen()
        self.client = None
        self.names = {}
        self.types = []
        self.bound = None
        self.selection = None
        self.destroyed = []
        self.source = None
        self.asks_at_once = None  # a type that a program asks for in the moment the clipboard is taken
        self.first_reader = None

    def close(self):
        self.listener.close()
        if self.client:
            self.client.close()

    def event(self, target, opcode, payload=b"", fds=()):
        message = struct.pack("=II", target, (len(payload) + 8) << 16 | opcode) + payload
        socket.send_fds(self.client, [message], list(fds)) if fds else self.client.sendall(message)

    def run(self):
        self.client, _ = self.listener.accept()
        data = b""
        while True:
            try:
                more = self.client.recv(65536)
            except OSError:
                return
            if not more:
                return
            data += more
            while len(data) >= 8 and len(data) >= struct.unpack_from("=I", data, 4)[0] >> 16:
                target, word = struct.unpack_from("=II", data)
                self.request(target, word & 0xFFFF, data[8:word >> 16])
                data = data[word >> 16:]

    def request(self, target, opcode, payload):
        first = struct.unpack_from("=I", payload)[0] if len(payload) >= 4 else None
        if target == 1 and opcode == 1:
            self.names[first] = "registry"
            for number, interface in enumerate(["wl_compositor", "wl_seat", *self.managers]):
                self.event(first, 0, struct.pack("=I", number + 10) + text(interface) + struct.pack("=I", 2))
        elif target == 1 and opcode == 0:
            self.event(first, 0, struct.pack("=I", 1))
        elif self.names.get(target) == "registry":
            size = struct.unpack_from("=I", payload, 4)[0]
            interface = payload[8:8 + size - 1].decode()
            _version, new_id = struct.unpack_from("=II", payload, len(payload) - 8)
            self.names[new_id] = "manager" if "manager" in interface else interface
            if "manager" in interface:
                self.bound = interface
        elif self.names.get(target) == "manager":
            self.names[first] = ["source", "device"][opcode]
            if opcode == 1:  # what was on the clipboard before is told first
                self.names[0xFF000000] = "offer"
                self.event(first, 0, struct.pack("=I", 0xFF000000))
                self.event(0xFF000000, 0, text("text/plain"))
        elif self.names.get(target) == "source" and opcode == 0:
            self.types.append(payload[4:4 + first - 1].decode())
        elif self.names.get(target) == "device" and opcode == 0:
            self.selection = self.source = first
            if self.asks_at_once:
                self.first_reader, writer = os.pipe()
                self.event(first, 0, text(self.asks_at_once), [writer])
                os.close(writer)
        elif self.names.get(target) == "offer" and opcode == 1:
            self.destroyed.append(target)

    def paste(self, kind):
        reader, writer = os.pipe()
        self.event(self.source, 0, text(kind), [writer])
        os.close(writer)
        with os.fdopen(reader, "rb") as pipe:
            return pipe.read().decode()


OFFERS = {"text/uri-list": "file:///home/u/a%20b.txt\r\n", "x-special/gnome-copied-files": "cut\nfile:///home/u/a%20b.txt", "text/plain;charset=utf-8": "x" * 300000}


class ClipboardOffer(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name

    def offer(self, managers, offers=None, asks_at_once=None):
        path = os.path.join(self.folder, "wayland-7")
        compositor = None
        if managers is not None:
            compositor = Compositor(path, managers)
            compositor.asks_at_once = asks_at_once
            compositor.start()
            self.addCleanup(compositor.close)
        done = subprocess.run([sys.executable, "-I", str(SCRIPT)], input=json.dumps({"offers": OFFERS if offers is None else offers}), text=True,
                              capture_output=True, timeout=20, env={"PATH": os.environ["PATH"], "XDG_RUNTIME_DIR": self.folder, "WAYLAND_DISPLAY": "wayland-7"})
        return compositor, done

    def test_every_type_is_answered_until_something_else_is_copied(self):
        for managers in (["zwlr_data_control_manager_v1", "ext_data_control_manager_v1"], ["zwlr_data_control_manager_v1"]):
            with self.subTest(managers=managers):
                compositor, done = self.offer(managers)
                self.assertEqual((done.returncode, done.stderr), (0, ""))
                self.assertEqual(compositor.bound, managers[-1])
                self.assertEqual(compositor.types, list(OFFERS))
                self.assertEqual(compositor.destroyed, [0xFF000000], "the offer it was told about is given back")
                for kind, value in OFFERS.items():
                    self.assertEqual(compositor.paste(kind), value, kind)
                self.assertEqual(compositor.paste("image/png"), "", "a type it does not have ends at once")
                compositor.event(compositor.source, 1)
                compositor.join(10)
                self.assertFalse(compositor.is_alive(), "the process in the background ends")
                os.unlink(os.path.join(self.folder, "wayland-7"))

    def test_a_reader_that_never_reads_holds_up_nobody(self):
        compositor, _done = self.offer(["ext_data_control_manager_v1"])
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        compositor.event(compositor.source, 0, text("text/plain;charset=utf-8"), [writer])
        os.close(writer)
        self.assertEqual(compositor.paste("text/uri-list"), OFFERS["text/uri-list"])
        compositor.event(compositor.source, 1)

    def test_a_program_that_asks_at_once_gets_all_of_it(self):
        kind = "text/plain;charset=utf-8"  # longer than a pipe holds, so the answer is still going on when the command ends
        compositor, done = self.offer(["ext_data_control_manager_v1"], asks_at_once=kind)
        self.assertEqual(done.returncode, 0)
        with os.fdopen(compositor.first_reader, "rb") as pipe:
            self.assertEqual(len(pipe.read()), len(OFFERS[kind]))
        compositor.event(compositor.source, 1)

    def test_what_cannot_be_done_is_an_error(self):
        for managers, offers in ((None, OFFERS), ([], OFFERS), (["ext_data_control_manager_v1"], {})):
            with self.subTest(managers=managers):
                _compositor, done = self.offer(managers, offers)
                self.assertEqual(done.returncode, 1)
                self.assertTrue(done.stderr.startswith("appmage-clipboard-offer: "))
                path = pathlib.Path(self.folder, "wayland-7")
                path.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
