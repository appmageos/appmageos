#!/usr/bin/env python3
"""Validate portal FD -> AppMage native source -> GStreamer without WebRTC."""

import importlib.util
import os
import pathlib
import subprocess


INSTALLED_WORKER = pathlib.Path("/usr/lib/appmage/remote-sessiond/media_worker.py")
OUTPUT_PATH = pathlib.Path(os.environ.get(
    "APPMAGE_CAPTURE_PROBE_OUTPUT", "/tmp/appmage-capture-probe.png"))


def load_portal_class():
    spec = importlib.util.spec_from_file_location("appmage_media_worker", INSTALLED_WORKER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.PortalScreenCast


def main():
    portal = load_portal_class()()
    session, fd, node = portal.create_stream()
    try:
        environment = os.environ.copy()
        environment["GST_PLUGIN_PATH"] = "/tmp/appmage-gst-plugins"
        result = subprocess.run([
            "gst-launch-1.0", "-m",
            "pipewiresrc", f"fd={fd}", f"path={node}", "do-timestamp=true", "num-buffers=1",
            "!", "queue", "max-size-buffers=1", "leaky=downstream",
            "!", "videoconvert",
            "!", "pngenc", "snapshot=true",
            "!", "filesink", f"location={OUTPUT_PATH}", "sync=false",
        ], env=environment, pass_fds=(fd,), timeout=8, check=False)
        return result.returncode
    finally:
        os.close(fd)
        portal.close_session(session)


if __name__ == "__main__":
    raise SystemExit(main())
