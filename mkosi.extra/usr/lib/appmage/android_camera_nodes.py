"""Bind the host camera into Android only when its Box's Camera setting is on.

Waydroid writes every /dev/video* node it finds into the container's node
list when it initialises, so any Android app with the camera permission could
use the camera whatever the Box said. The Android Box bootstrap runs this as
root right before it starts the container: the list keeps every other entry,
loses the video nodes, and gets them back only when the camera is allowed. A
running container keeps what it started with, so a change applies at the
next Box start.

Usage: android_camera_nodes.py on|off
"""
import glob
import os
import re
import sys
import tempfile

NODES = "/var/lib/waydroid/lxc/waydroid/config_nodes"
VIDEO = re.compile(r"^\s*lxc\.mount\.entry\s*=\s*/dev/video[0-9]+\s")


def entry(device):
    # Waydroid's own form (tools/helpers/lxc.py add_node_entry).
    return "lxc.mount.entry = {0} {1} none bind,create=file,optional 0 0".format(device, device.lstrip("/"))


def rewrite(text, allowed, devices):
    lines = [line for line in text.splitlines() if not VIDEO.match(line)]
    if allowed:
        lines += [entry(device) for device in sorted(devices) if re.fullmatch(r"/dev/video[0-9]+", device)]
    return "\n".join(lines) + "\n"


def apply(allowed, path=NODES, devices=None):
    with open(path, encoding="utf-8") as current:
        text = current.read()
    updated = rewrite(text, allowed, glob.glob("/dev/video*") if devices is None else devices)
    if updated == text:
        return False
    directory = os.path.dirname(path)
    fd, temporary = tempfile.mkstemp(dir=directory, prefix=".config_nodes.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(updated)
        os.chmod(temporary, 0o644)
        os.replace(temporary, path)
    except BaseException:
        os.unlink(temporary)
        raise
    return True


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ("on", "off"):
        sys.exit(2)
    apply(sys.argv[1] == "on")
