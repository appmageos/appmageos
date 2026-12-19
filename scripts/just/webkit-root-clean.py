"""Dedicated WebKit guest only. Never follow an image deletion into its parents."""
import json
import os
import re
import subprocess
import sys


def removals(images, approved, used):
    remaining = {item["Id"]: item for item in images}
    ordered = []
    while True:
        parents = {item["Parent"] for item in remaining.values()}
        leaves = sorted(key for key, item in remaining.items()
                        if key in approved and key not in parents and key not in used
                        and not item.get("RepoTags") and not item.get("RepoDigests"))
        if not leaves:
            return ordered
        for key in leaves:
            ordered.append(key)
            del remaining[key]


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=90).strip()


def available():
    info = os.statvfs("/")
    return info.f_bavail * info.f_frsize


def clean(approved):
    if not approved or not all(re.fullmatch(r"sha256:[a-f0-9]{64}", key) for key in approved):
        raise ValueError("Expected exact image IDs")
    root = docker("info", "--format", "{{.DockerRootDir}}")
    if (root != "/var/lib/docker" or os.stat(root).st_dev != os.stat("/").st_dev
            or os.path.ismount("/mnt/webkit") or docker("ps", "-q")):
        raise RuntimeError("Not an idle boot-disk Docker store")
    containers = docker("ps", "-aq", "--no-trunc").split()
    used = set(docker("container", "inspect", "--format", "{{.Image}}", *containers).split()) if containers else set()
    ids = docker("image", "ls", "-aq", "--no-trunc").split()
    images = json.loads(docker("image", "inspect", *ids))
    if not approved.issubset({image["Id"] for image in images}):
        raise RuntimeError("Image inventory changed")
    before = available()
    sys.stdout.write(f"before={before}\n")
    for key in removals(images, approved, used):
        docker("image", "rm", "--no-prune", key)
        sys.stdout.write(f"removed={key}\n")
        sys.stdout.flush()
    os.sync()
    after = available()
    sys.stdout.write(f"after={after} freed={after-before}\n")


if __name__ == "__main__":
    clean(set(sys.argv[1:]))
