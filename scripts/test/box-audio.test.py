"""Box sound and microphone: a private PulseAudio socket with the microphone gated per Box."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
import box_audio  # noqa: E402
from box_audio import BoxAudio, media_policy, server_config  # noqa: E402

REFUSAL = ("[W][00:00:01.0] pulse-server | [reply.c:56 reply_error()] client 0x5 [parecord]: ERROR command:3 "
           "(CREATE_RECORD_STREAM) tag:7 error:2 (Operation not permitted)\n")


class FakeProcess:
    stderr = None

    def __init__(self):
        self.signals = []

    def poll(self):
        return 0 if self.signals else None

    def send_signal(self, value):
        self.signals.append(value)

    def wait(self, timeout=None):
        return 0


class BoxAudioTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        (self.dir / "desktop").mkdir()
        self.policy = self.dir / "policy.json"

    def write(self, media):
        self.policy.write_text(json.dumps({"online": True, "folders": [], **({"media": media} if media is not None else {})}))

    def test_sound_on_and_microphone_off_unless_machines_allows_it(self):
        self.write(None)
        self.assertEqual(media_policy(self.policy), {"sound": True, "microphone": False, "camera": False})
        self.write({"sound": True, "microphone": True})
        self.assertEqual(media_policy(self.policy), {"sound": True, "microphone": True, "camera": False})
        self.write({"sound": False, "microphone": True})
        self.assertEqual(media_policy(self.policy), {"sound": False, "microphone": False, "camera": False})
        self.write({"microphone": "yes"})
        self.assertFalse(media_policy(self.policy)["microphone"])

    def test_config_is_private_restricted_and_adds_no_devices(self):
        blocked = server_config(self.dir / "desktop/pulse", False)
        self.assertIn('address = "unix:' + str(self.dir / "desktop/pulse") + '"', blocked)
        self.assertIn('client.access = "restricted"', blocked)
        self.assertIn("block-record-stream", blocked)
        self.assertNotIn("module-always-sink", blocked)
        self.assertNotIn("unix:native", blocked)
        allowed = server_config(self.dir / "desktop/pulse", True)
        self.assertNotIn("block-record-stream", allowed)
        for config in (blocked, allowed):
            # An empty match object matches no client: every rule must name a key.
            self.assertNotRegex(config, r"matches = \[\s*\{\s*\}\s*\]")
            self.assertEqual(config.count('matches = [ { pulse.server.type = "~.*" } ]'), config.count("matches"))
        for config in (blocked, allowed):  # Never a monitor or another app's stream.
            self.assertIn("stream.capture.sink = false", config)
            self.assertIn('target.object = ""', config)

    def test_settings_change_restarts_only_the_audio_server(self):
        spawned = []

        def spawn(config):
            spawned.append(Path(config).read_text())
            return FakeProcess()
        audio = BoxAudio(self.dir, self.policy, lambda device: None, spawn=spawn)
        self.write({"sound": True, "microphone": False})
        self.assertTrue(audio.start())
        first = audio.process
        self.assertEqual(oct((self.dir / "appmage-box-pulse.conf").stat().st_mode & 0o777), "0o600")
        self.write({"sound": True, "microphone": True})
        audio.start()
        self.assertTrue(first.signals, "the previous server and its streams end")
        self.assertIn("block-record-stream", spawned[0])
        self.assertNotIn("block-record-stream", spawned[1])
        self.write({"sound": False})
        self.assertFalse(audio.start())
        self.assertIsNone(audio.process)

    def test_android_keeps_one_socket_and_sound_off_refuses_playback(self):
        # Waydroid binds the socket file into the container, so every restart must reuse it.
        spawned = []

        def spawn(config, listen_fd=None):
            spawned.append((Path(config).read_text(), listen_fd))
            return FakeProcess()
        socket_path = self.dir / "pulse" / "native"
        socket_path.parent.mkdir()
        audio = BoxAudio(self.dir, self.policy, lambda device: None, spawn=spawn, socket_path=socket_path)
        self.write({"sound": True, "microphone": False})
        self.assertTrue(audio.start())
        inode = socket_path.stat().st_ino
        self.assertEqual(oct(socket_path.stat().st_mode & 0o777), "0o666")
        self.write({"sound": False})
        self.assertTrue(audio.start(), "the server keeps running so the socket stays usable")
        self.assertEqual(socket_path.stat().st_ino, inode)
        self.assertIsNotNone(spawned[0][1])
        self.assertIn("block-record-stream", spawned[1][0])
        self.assertIn("block-playback-stream", spawned[1][0])
        self.assertNotIn("block-playback-stream", spawned[0][0])
        audio.close()
        self.assertFalse(socket_path.exists())

    def test_android_server_restarts_once_refusals_stop(self):
        # Android's HAL keeps every refused connection open; at the client limit it
        # could not play either (test laptop: "Failed to open pcm_out after 100 tries").
        timers, spawned, asked, now = [], [], [], [100.0]

        def spawn(config, listen_fd=None):
            spawned.append(listen_fd)
            return FakeProcess()
        socket_path = self.dir / "pulse" / "native"
        socket_path.parent.mkdir()
        audio = BoxAudio(self.dir, self.policy, asked.append, spawn=spawn, clock=lambda: now[0], socket_path=socket_path,
                         timer=lambda seconds, run: timers.append(run) or len(timers), cancel=lambda handle: None)
        self.write({"sound": True, "microphone": False})
        audio.start()
        inode = socket_path.stat().st_ino
        audio.feed(REFUSAL * 3)
        self.assertEqual(len(timers), 1, "one pending recovery")
        now[0] += 1
        audio.feed(REFUSAL)
        self.assertTrue(timers[0](), "still refusing: wait")
        self.assertEqual(len(spawned), 1)
        now[0] += 3
        self.assertFalse(timers[0]())
        self.assertEqual(len(spawned), 2, "the server restarted")
        self.assertEqual(socket_path.stat().st_ino, inode)
        self.assertEqual(asked, ["microphone"], "a restart is not a new request")
        audio.close()

    def test_a_refused_recording_asks_once_a_minute(self):
        asked, now = [], [100.0]
        audio = BoxAudio(self.dir, self.policy, asked.append, clock=lambda: now[0])
        audio.feed(REFUSAL[:40])
        self.assertEqual(asked, [])
        audio.feed(REFUSAL[40:])
        audio.feed(REFUSAL)
        self.assertEqual(asked, ["microphone"])
        now[0] += 61
        audio.feed("unrelated warning\n" + REFUSAL)
        self.assertEqual(asked, ["microphone", "microphone"])


def pipewire_available():
    runtime = os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid())
    return all(shutil.which(tool) for tool in ("pipewire", "pactl", "parecord")) and \
        os.path.exists(os.path.join(runtime, "pipewire-0"))


@unittest.skipUnless(os.environ.get("APPMAGE_AUDIO_TEST") and pipewire_available(),
                     "set APPMAGE_AUDIO_TEST=1 with a running PipeWire session")
class LiveBoxAudioTests(BoxAudioTests):
    """Against the real PipeWire of this session; nothing is played or kept."""

    def server(self, microphone):
        self.write({"sound": True, "microphone": microphone})
        asked = []
        audio = BoxAudio(self.dir, self.policy, asked.append)
        audio.start()
        self.addCleanup(audio.stop)
        for _ in range(50):
            if audio.socket.exists():
                break
            time.sleep(0.1)
        return audio, asked

    def record(self, audio):
        env = {**os.environ, "PULSE_SERVER": "unix:" + str(audio.socket)}
        return subprocess.run(["timeout", "2", "parecord", "--raw", "/dev/null"], env=env,
                              capture_output=True, text=True)

    def drain(self, audio):
        from gi.repository import GLib
        context = GLib.MainContext.default()
        end = time.monotonic() + 2
        while time.monotonic() < end:
            context.iteration(False)
            time.sleep(0.05)

    def test_live_microphone_off_refuses_and_asks(self):
        audio, asked = self.server(False)
        env = {**os.environ, "PULSE_SERVER": "unix:" + str(audio.socket)}
        self.assertEqual(subprocess.run(["pactl", "info"], env=env, capture_output=True).returncode, 0)
        result = self.record(audio)
        self.assertNotEqual(result.returncode, 124, "recording must be refused, not run")
        self.drain(audio)
        self.assertEqual(asked, ["microphone"])

    def test_live_microphone_on_records(self):
        audio, asked = self.server(True)
        self.assertEqual(self.record(audio).returncode, 124, "recording runs until the timeout")
        self.assertEqual(asked, [])

    def test_live_microphone_on_cannot_record_other_apps(self):
        audio, _ = self.server(True)
        env = {**os.environ, "PULSE_SERVER": "unix:" + str(audio.socket)}
        sink = subprocess.run(["pactl", "get-default-sink"], env=env, capture_output=True, text=True).stdout.strip()
        subprocess.Popen(["timeout", "3", "parecord", "--raw", "-d", sink + ".monitor", "/dev/null"], env=env)
        time.sleep(1.5)
        links = subprocess.run(["pw-link", "-l"], capture_output=True, text=True).stdout
        self.assertNotIn(sink + ":monitor", links.split("parecord")[0][-400:] if "parecord" in links else "",
                         "a Box stream must never be linked to a sink monitor")


if __name__ == "__main__":
    unittest.main()
