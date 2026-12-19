"""Sound and microphone for an Android Box: its own restricted PulseAudio socket.

Waydroid binds $PULSE_RUNTIME_PATH/native into the container. Machines starts
the Android session with PULSE_RUNTIME_PATH set to this Box's pulse directory,
so Android plays and records through a BoxAudio server with the same rules as
a Linux or Wine Box: the microphone is refused until Machines allows it, and a
refusal asks the person once a minute. Never the person's own PulseAudio socket.
"""
import os
from pathlib import Path
import signal
import socket
import sys
from uuid import UUID

from gi.repository import GLib


def main(box, transport=None):
    if str(UUID(box)) != box or not os.getuid():
        raise ValueError("Expected a Box owned by a desktop account")
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from box_audio import BoxAudio
    from box_session import media_request
    notify = os.environ.pop("NOTIFY_SOCKET")
    directory = Path("/run/user") / str(os.getuid()) / ("appmage-box-" + box)
    pulse = directory / "pulse"
    pulse.mkdir(mode=0o700, exist_ok=True)
    loop = GLib.MainLoop()
    audio = BoxAudio(directory, directory / "policy.json", lambda device: media_request(box, transport, device),
                     socket_path=pulse / "native")
    try:
        audio.start()

        def reload():
            # Machines changed Sound or Microphone: restart the server on the same socket.
            audio.start()
            return True
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, loop.quit)
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGHUP, reload)
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as ready:
            ready.connect("\0" + notify[1:] if notify.startswith("@") else notify)
            ready.send(b"READY=1")
        loop.run()
    finally:
        audio.close()


if __name__ == "__main__":
    main(sys.argv[1])
