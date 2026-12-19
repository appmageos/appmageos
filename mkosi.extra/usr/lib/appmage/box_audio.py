"""Sound and microphone for one Box: its own PulseAudio socket, never the person's.

A separate pipewire-pulse server listens only on the Box's private desktop
directory. Its clients are "restricted": the session manager gives them read
and execute access, so they can play to the default output but cannot change
other applications' streams or devices. While the Box's microphone setting is
off, every record stream is refused (block-record-stream), and the refusal is
reported once a minute so the person can allow it in Machines. Changing a
setting restarts this server only, which ends the Box's open streams at once.

An Android Box gets the same server through a socket that must outlive each
restart: Waydroid binds the socket file itself into the container, so a new
file would leave Android without sound. There BoxAudio owns the listening
socket and hands it to each pipewire as an activated socket (LISTEN_FDS),
and with Sound off the server keeps running but refuses playback as well.
"""
import socket
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import time

from gi.repository import GLib

SOCKET = "pulse"  # Inside the Box: unix:/tmp/appmage-session/pulse
# reply.c logs a refused command at warning level, which pipewire prints by default.
REFUSED = re.compile(r"ERROR command:\d+ \(CREATE_RECORD_STREAM\) tag:\d+ error:\d+ \(Operation not permitted\)")
NOTICE_INTERVAL = 60.0
# Android's audio HAL retries a refused recording about every 50 ms and keeps each
# refused connection open. At the server's client limit Android then cannot play
# either. On an activated socket the server restarts once refusals stop, which
# closes those connections while the socket (and Android's binding of it) stays.
RECOVER_AFTER = 2.0


def media_policy(policy_file):
    """Sound defaults to on and the microphone to off when Machines says nothing."""
    try:
        media = json.loads(Path(policy_file).read_text()).get("media") or {}
    except FileNotFoundError:
        media = {}
    sound = media.get("sound", True) is not False
    return {"sound": sound, "microphone": sound and media.get("microphone") is True, "camera": media.get("camera") is True}


EVERY_CLIENT = '{ pulse.server.type = "~.*" }'


def server_config(socket_path, microphone, sound=True):
    """A self-contained pipewire-pulse configuration for one Box.

    No module-always-sink and no other pulse.cmd: this server must not add
    devices to the person's audio graph. sound=False (activated socket only)
    refuses playback and recording.
    """
    # An empty match object matches nothing (verified on a test VM: recording
    # and monitor capture both went through). pulse.server.type is set by the
    # server for every connection and a client's proplist updates only merge,
    # so a Box app cannot escape the rule.
    quirks = ([] if microphone and sound else ["block-record-stream"]) + ([] if sound else ["block-playback-stream"])
    rules = "" if not quirks else f"""
pulse.rules = [
    {{ matches = [ {EVERY_CLIENT} ] actions = {{ quirks = [ {" ".join(quirks)} ] }} }}
]"""
    # Every stream of this server goes to the default output or comes from the
    # default input. A Box never picks a device, a sink monitor or another
    # application's stream, so it cannot record what other apps play.
    rules += f"""
stream.rules = [
    {{ matches = [ {EVERY_CLIENT} ]
      actions = {{ update-props = {{ target.object = "" target.stream = "" stream.capture.sink = false }} }} }}
]"""
    return f"""context.properties = {{
    log.level = 2
}}
context.spa-libs = {{
    audio.convert.* = audioconvert/libspa-audioconvert
    support.*       = support/libspa-support
}}
context.modules = [
    {{ name = libpipewire-module-protocol-native }}
    {{ name = libpipewire-module-client-node }}
    {{ name = libpipewire-module-adapter }}
    {{ name = libpipewire-module-metadata }}
    {{ name = libpipewire-module-protocol-pulse args = {{ }} }}
]
pulse.properties = {{
    server.address = [
        {{ address = "unix:{socket_path}" client.access = "restricted" max-clients = 32 }}
    ]
}}{rules}
"""


class BoxAudio:
    def __init__(self, directory, policy_file, on_refused, spawn=None, clock=time.monotonic, socket_path=None,
                 timer=None, cancel=None):
        self.directory = Path(directory)
        self.timer = timer or (lambda seconds, run: GLib.timeout_add(int(seconds * 1000), run))
        self.cancel = cancel or GLib.source_remove
        self.recovery = None
        self.last_refusal = 0.0
        # An activated socket (Android): created once here and kept across restarts.
        self.activated = socket_path is not None
        self.socket_path = Path(socket_path) if self.activated else None
        self.listener = None
        self.policy_file = Path(policy_file)
        self.on_refused = on_refused
        self.spawn = spawn or self._spawn
        self.clock = clock
        self.process = None
        self.watch = None
        self.buffer = ""
        self.last_notice = None
        self.policy = None

    @property
    def socket(self):
        return self.socket_path if self.activated else self.directory / "desktop" / SOCKET

    def _listen(self):
        """The activated socket, created once. Any process may connect (Android's audio
        HAL is not the person's UID); the Box's private directory guards it on the host."""
        if self.listener is None:
            try:
                self.socket.unlink()
            except FileNotFoundError:
                pass
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                listener.bind(str(self.socket))
                os.chmod(self.socket, 0o666)
                listener.listen(64)
            except BaseException:
                listener.close()
                raise
            self.listener = listener
        return self.listener.fileno()

    def _spawn(self, config, listen_fd=None):
        def prepare():
            # Under systemd, pipewire logs to the journal instead of stderr, and
            # feed() would never see a refused recording (no request notice).
            os.environ.pop("JOURNAL_STREAM", None)
            os.environ["PIPEWIRE_LOG_SYSTEMD"] = "false"
            if listen_fd is not None:
                # sd_listen_fds: the socket is fd 3 and LISTEN_PID names pipewire itself.
                os.dup2(listen_fd, 3)
                os.environ.update(LISTEN_FDS="1", LISTEN_PID=str(os.getpid()))
        return subprocess.Popen(["/usr/bin/pipewire", "-c", str(config)], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, preexec_fn=prepare,
                                start_new_session=True, **({"pass_fds": (3,)} if listen_fd is not None else {}))

    def start(self):
        self.stop()
        self.policy = media_policy(self.policy_file)
        if not self.policy["sound"] and not self.activated:
            return False
        # The name is not pipewire-pulse.conf, so the person's own drop-ins never apply.
        config = self.directory / "appmage-box-pulse.conf"
        fd = os.open(config, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        with os.fdopen(fd, "w") as file:
            file.write(server_config(self.socket, self.policy["microphone"], self.policy["sound"]))
        self.process = self.spawn(config, self._listen()) if self.activated else self.spawn(config)
        if self.process.stderr is not None:
            self.watch = GLib.io_add_watch(self.process.stderr.fileno(), GLib.PRIORITY_DEFAULT,
                                           GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._readable)
        return True

    def _readable(self, fd, condition):
        data = os.read(fd, 65536) if condition & GLib.IO_IN else b""
        if not data:
            self.watch = None
            return False
        self.feed(data.decode("utf-8", "replace"))
        return True

    def feed(self, text):
        """Look for refused record streams in the server's log output."""
        self.buffer = (self.buffer + text)[-65536:]
        *lines, self.buffer = self.buffer.split("\n")
        for line in lines:
            if REFUSED.search(line):
                now = self.clock()
                if self.last_notice is None or now - self.last_notice >= NOTICE_INTERVAL:
                    self.last_notice = now
                    self.on_refused("microphone")
                if self.activated:
                    self.last_refusal = now
                    if self.recovery is None:
                        self.recovery = self.timer(RECOVER_AFTER, self._recover)

    def _recover(self):
        """Restart once no recording has been refused for RECOVER_AFTER seconds."""
        if self.clock() - self.last_refusal < RECOVER_AFTER:
            return True  # Still refusing: check again later.
        self.recovery = None
        last_notice = self.last_notice
        self.start()
        self.last_notice = last_notice  # A restart is not a new request.
        return False

    def stop(self):
        if self.recovery is not None:
            self.cancel(self.recovery)
            self.recovery = None
        if self.watch is not None:
            GLib.source_remove(self.watch)
            self.watch = None
        if self.process is not None:
            if self.process.poll() is None:
                self.process.send_signal(signal.SIGTERM)
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait()
            if self.process.stderr is not None:
                self.process.stderr.close()
            self.process = None
        if not self.activated:
            try:
                self.socket.unlink()
            except FileNotFoundError:
                pass
        self.buffer = ""

    def close(self):
        """Stop the server and remove an activated socket (the Box stopped)."""
        self.stop()
        if self.listener is not None:
            self.listener.close()
            self.listener = None
            try:
                self.socket.unlink()
            except FileNotFoundError:
                pass
