"""Stage a complete, digest-pinned Waydroid image pair before offline init."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import zipfile

MIB = 1024 * 1024
# Upstream waydroid_x86_64 OTA metadata. Review both parts on every pin bump.
PINS = {
    "VANILLA": ("20260927", 847449341, "053552725bf4ae25e2d3f7e6f1947203294aa9d73dc17fe1f3abe646e5d3bd8a"),
    "GAPPS": ("20260927", 1191198089, "1d79df0b17ab8f79d66fd3b5f94500cc02f1abe149cf8caa391380092ede6e2a"),
    "MAINLINE": ("20261022", 189818691, "91663c337013145208b6c533d7e1fa2a915a9864ddc8fc56966f40cd759648ac"),
}


def download(url, target, size):
    # verified-by: the caller compares the archive with the SHA-256 in PINS before it opens it
    deadline = time.monotonic() + 1200
    for attempt in range(3):
        if attempt:
            time.sleep(attempt)
        remaining = int(deadline - time.monotonic())
        if remaining < 1:
            raise TimeoutError("Android archive transfer timed out")
        offset = target.stat().st_size if target.exists() else 0
        if offset >= size:
            return True  # archive() verifies exact length and digest.
        result = subprocess.run([
            "/usr/bin/curl", "-q", "--silent", "--show-error", "--location", "--fail",
            "--proto", "=https,http", "--proto-redir", "=https", "--max-redirs", "6",
            "--connect-timeout", "15", "--max-time", str(remaining), "--continue-at", "-",
            "--max-filesize", str(size - offset), "--output", str(target), "--write-out", "%{http_code}",
            "--", url,
        ], stdout=subprocess.PIPE, text=True)
        # curl can report the response size limit before the HTTP error,
        # particularly near the end when only a small range is outstanding.
        if result.returncode in (22, 63):
            if result.stdout == "404":
                return False
            if result.stdout in ("408", "502", "503", "504"):
                continue
        ignored_range = result.returncode == 63 and result.stdout == "200"
        if offset and (result.returncode == 33 or result.stdout == "416" or ignored_range):
            # The mirror cannot continue this file. Restart within the same budget.
            target.unlink(missing_ok=True)
        elif result.returncode == 63:
            target.unlink(missing_ok=True)
            result.check_returncode()
        elif result.returncode == 0:
            if target.exists() and target.stat().st_size == size:
                return True
        elif result.returncode not in (5, 6, 7, 18, 28, 52, 55, 56, 92):
            result.check_returncode()
    result.check_returncode()
    raise RuntimeError("Incomplete Android archive")


def transfer_progress(cache):
    # The bootstrap service is the sole writer. Never expose file names or URLs.
    try:
        key = (cache / "transfer").read_text().strip()
        if key not in PINS:
            return None
        _, size, digest = PINS[key]
        part = cache / (digest + ".part")
        received = part.stat().st_size if part.exists() else 0
        if 0 <= received < size:
            return {"downloadedBytes": received, "totalBytes": size}
    except OSError:
        pass
    return None


def archive_name(variant):
    date = PINS[variant][0]
    kind = "vendor" if variant == "MAINLINE" else "system"
    prefix = "vendor" if kind == "vendor" else "system/lineage"
    return f"{prefix}/waydroid_x86_64/lineage-20.0-{date}-{variant}-waydroid_x86_64-{kind}.zip"


def verified_archive(target, variant):
    _, size, digest = PINS[variant]
    if target.is_symlink() or not target.is_file() or target.stat().st_size != size:
        return False
    with target.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest() == digest


def archive(cache, mirror, variant, fetch):
    _, size, digest = PINS[variant]
    name = archive_name(variant)
    kind = "vendor" if variant == "MAINLINE" else "system"
    target = cache / (digest + ".part")
    if target.is_symlink():
        raise ValueError("Invalid Android archive cache")
    if not target.exists() or target.stat().st_size < size:
        if mirror is None or not fetch(f"{mirror}/{name}", target, size):
            if not fetch(f"https://sourceforge.net/projects/waydroid/files/images/{name}/download", target, size):
                raise RuntimeError(f"Missing pinned {kind} archive")
    if not verified_archive(target, variant):
        target.unlink(missing_ok=True)
        raise ValueError(f"Android {kind} archive failed verification")
    return target


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def stage(root, variant, mirror, fetch=download):
    if variant not in ("VANILLA", "GAPPS") or not mirror.startswith(("http://", "https://")):
        raise ValueError("Invalid Android image request")
    images = root / "images"
    cache = root / "runtime"
    images.mkdir(mode=0o755, exist_ok=True)  # shared-mode: public system images; the Box's own unit decides
    cache.mkdir(mode=0o700, exist_ok=True)
    marker = cache / "transfer"
    marker.unlink(missing_ok=True)
    current = images / "current"
    pending = images / ".prepare"
    pins = {k: PINS[k][2] for k in (variant, "MAINLINE")}
    if current.exists():
        if (current / "appmage-variant").read_text().strip() != variant:
            raise ValueError("The device already uses a different Android image")
        state = json.loads((current / "manifest.json").read_text())
        if state["pins"] != pins:
            raise ValueError("Android image update required")
        for name in ("system.img", "vendor.img"):
            if (current / name).stat().st_size != state[name]:
                raise ValueError("Incomplete Android image")
        return
    if pending.exists():
        shutil.rmtree(pending)
    pending.mkdir(mode=0o700)
    state = {"pins": pins}
    for key, name in ((variant, "system.img"), ("MAINLINE", "vendor.img")):
        part = cache / (pins[key] + ".part")
        needed = PINS[key][1] - (part.stat().st_size if part.exists() else 0)
        if shutil.disk_usage(cache).free < needed + 1024 * MIB:
            raise OSError("Insufficient space for Android download")
        if needed > 0:
            marker.write_text(key)
        try:
            source = archive(cache, mirror, key, fetch)
        finally:
            marker.unlink(missing_ok=True)
        with zipfile.ZipFile(source) as data:
            if data.namelist() != [name]:
                raise ValueError("Unexpected Android archive contents")
            size = data.getinfo(name).file_size
            if not 0 < size <= 6144 * MIB or shutil.disk_usage(images).free < size + 1024 * MIB:
                raise OSError("Invalid Android image size or insufficient storage")
            with data.open(name) as src, (pending / name).open("xb") as dst:
                shutil.copyfileobj(src, dst, MIB)
                if dst.tell() != size:
                    raise ValueError("Incomplete Android extraction")
                dst.flush()
                os.fsync(dst.fileno())
            state[name] = size
    for name, value in (("manifest.json", json.dumps(state)), ("appmage-variant", variant)):
        with (pending / name).open("x") as output:
            output.write(value + "\n")
            output.flush()
            os.fsync(output.fileno())
    pending.chmod(0o755)
    sync_dir(pending)
    pending.rename(current)
    sync_dir(images)
    for digest in pins.values():
        (cache / (digest + ".part")).unlink(missing_ok=True)


if __name__ == "__main__":
    stage(Path("/var/lib/waydroid"), sys.argv[1], sys.argv[2])
