#!/usr/bin/env python3
"""Open an XDG ScreenCast portal stream and pass its restricted FD to the native probe."""

import argparse
import importlib.util
import os
import pathlib
import subprocess


ROOT = pathlib.Path.cwd()
INSTALLED_WORKER = pathlib.Path("/usr/lib/appmage/remote-sessiond/media_worker.py")
WORKER = pathlib.Path(os.environ.get(
    "APPMAGE_MEDIA_WORKER",
    INSTALLED_WORKER if INSTALLED_WORKER.exists() else
    ROOT / "subsystems/web-runtime/remote-sessiond/media_worker.py",
))


def load_portal_class():
    spec = importlib.util.spec_from_file_location("appmage_media_worker", WORKER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.PortalScreenCast


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("probe", type=pathlib.Path)
    args = parser.parse_args()
    portal = load_portal_class()()
    session, fd, node = portal.create_stream()
    try:
        print(f"portal session={session} fd={fd} node={node}", flush=True)
        return subprocess.run(
            [str(args.probe), "--video-fd", str(fd), str(node)],
            pass_fds=(fd,), check=False,
        ).returncode
    finally:
        os.close(fd)


if __name__ == "__main__":
    raise SystemExit(main())
