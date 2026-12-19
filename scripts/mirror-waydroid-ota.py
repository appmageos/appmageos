"""Prepare the exact Android Box archives served by the local artifact portal."""
import argparse
import fcntl
import logging
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
import android_box_images as images

log = logging.getLogger("android-mirror")


def prepare(dist, *, check=False, fetch=images.download):
    # The portal serves the ota subtree as static assets. No rewritten
    # upstream metadata, portal origin or extension manifest is needed.
    root = dist / "subsystems/ota"
    targets = {key: root / images.archive_name(key) for key in images.PINS}
    if check:
        missing = [key for key, path in targets.items() if not images.verified_archive(path, key)]
        if missing:
            raise ValueError("Missing or invalid Android archives: " + ", ".join(missing))
        return
    cache = dist / ".android-mirror"
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (cache / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for key, target in targets.items():
            if images.verified_archive(target, key):
                log.info("Verified %s", key)
                continue
            log.info("Fetching %s (%d bytes)", key, images.PINS[key][1])
            source = images.archive(cache, None, key, fetch)
            target.parent.mkdir(parents=True, exist_ok=True)
            source.replace(target)
            images.sync_dir(target.parent)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify local archives without writing or downloading")
    logging.basicConfig(level=logging.INFO, format="%(name)s %(levelname)s %(message)s")
    try:
        prepare(ROOT / "dist", check=parser.parse_args().check)
    except (ValueError, OSError, RuntimeError) as error:
        parser.exit(1, str(error) + "\n")
