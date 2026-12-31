"""TASK-746. Local opt-in for the reviewed WebKit, libsoup3 and Rice packages."""
import argparse
import fcntl
import hashlib
import logging
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tarfile
import tempfile

REPO = Path(".runtime/custom-packages")
JOB = "e0b23644018d"
OBJECT = f"gs://appmage-webkit-315582913888/jobs/{JOB}/result.tar"
ARCHIVE = "2bd0b02b90e7f8ec5e74f46c8358479f96bdcb808d23ee5567c900a613884b10"
RICE = "appmage-librice-0.4.3-3-x86_64.pkg.tar.zst"
SOUP = "libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst"
WEBKIT = "webkitgtk-6.0-2.54.5-1.4-x86_64.pkg.tar.zst"
PINS = {
    RICE: "2e584331b33c12c3f3bec6541d1be9ed3d2453a4422927a1e681185e6bfe9bd1",
    SOUP: "5d11b9c66d4e7c2e0370fe5c4455619d2ffc65883864a103a2932b74032ece26",
    WEBKIT: "e11eed98b8c6cb1ac6d5c37e93f5f51e0d6b102121d40de286596304222aef51",
}
log = logging.getLogger("webkit-admission")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check(repo):
    if repo.is_symlink():
        raise ValueError("Refusing symlinked package directory")
    present = {p.name for p in repo.glob("*.pkg.tar*")
               if p.name.startswith(("webkitgtk-6.0-", "appmage-librice-", "libsoup3-")) and not p.name.endswith(".sig")}
    if not present:
        return False
    if present != PINS.keys():
        raise ValueError("Incomplete or conflicting WebKit/libsoup3/Rice set")
    for name, expected in PINS.items():
        package = repo / name
        if package.is_symlink() or not package.is_file() or digest(package) != expected:
            raise ValueError(f"Invalid package or digest: {name}")
        fields = subprocess.check_output(
            ["tar", "--zstd", "-xOf", package, ".PKGINFO"], text=True).splitlines()
        pkg, version, release = name.removesuffix("-x86_64.pkg.tar.zst").rsplit("-", 2)
        required = {f"pkgname = {pkg}", f"pkgver = {version}-{release}", "arch = x86_64"}
        if name == WEBKIT:
            required.update({"depend = appmage-librice=0.4.3-3", "depend = libsoup3"})
        if not required.issubset(fields):
            raise ValueError(f"Unexpected package metadata: {name}")
    return True


def extract(archive, stage):
    if digest(archive) != ARCHIVE:
        raise ValueError("Unexpected WebKit archive digest")
    with tarfile.open(archive, "r:") as bundle:
        members = bundle.getmembers()
        names = {*PINS, "PKGBUILD", "CMakeCache.txt", "SHA256SUMS"}
        if (len(members) != len(names) or {m.name for m in members} != names
                or not all(m.isfile() for m in members)):
            raise ValueError("Unexpected WebKit archive inventory")
        for name in PINS:
            target = stage / name
            with bundle.extractfile(name) as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst)
                dst.flush()
                os.fsync(dst.fileno())
            target.chmod(0o644)
    if not check(stage):
        raise ValueError("Empty package archive")


def prepare(local, stage):
    archive = stage / "result.tar"
    try:
        mode = local.lstat().st_mode
    except FileNotFoundError:
        subprocess.run(["gcloud", "storage", "cp", OBJECT, archive, "--quiet"],
                       check=True, timeout=180,
                       # Otherwise gcloud writes its commands and tokens into log files.
                       env=dict(os.environ, CLOUDSDK_CORE_DISABLE_FILE_LOGGING="1"))
    else:
        if not stat.S_ISREG(mode):
            raise ValueError("Invalid local archive type")
        fd = os.open(local, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as src, archive.open("xb") as dst:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("Invalid local archive type")
            shutil.copyfileobj(src, dst)
    extract(archive, stage)


def publish(stage, repo):
    linked = []
    try:
        for name in PINS:
            source, target = stage / name, repo / name
            os.link(source, target)
            linked.append((source, target))
        if not check(repo):
            raise ValueError("Missing installed packages")
    except BaseException:
        for source, target in reversed(linked):
            if not target.is_symlink() and target.exists() and source.samefile(target):
                target.unlink()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["admit", "check"])
    args = parser.parse_args()
    if args.action == "check" and not REPO.exists() and not REPO.is_symlink():
        log.info("No local WebKit override. Using stock.")
        return
    REPO.mkdir(exist_ok=True, parents=True)
    directory = os.open(REPO, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX if args.action == "admit" else fcntl.LOCK_SH)
        present = check(REPO)
        if args.action == "admit":
            with tempfile.TemporaryDirectory(dir=REPO.parent, prefix=".webkit-stage-") as tmp:
                stage = Path(tmp)
                prepare(REPO.parent / "webkit" / JOB / "result.tar", stage)
                if not present:
                    publish(stage, REPO)
                    os.fsync(directory)
        elif not present:
            log.info("No local WebKit override. Using stock.")
            return
        for name, sha in PINS.items():
            log.info("Verified %s SHA256 %s", name, sha)
    finally:
        os.close(directory)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    main()
