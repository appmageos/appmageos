"""Who still uses a system extension, before its files leave /usr.

Asked by appmage-subsystemctl, so by every way that turns an extension off or removes it. The extension's own
services (appmage-<name>-*.service) don't count: they are stopped as a part of the removal.
"""
import pathlib
import subprocess
import sys

IMAGES = pathlib.Path("/var/lib/extensions")
RELEASES = pathlib.Path("/usr/lib/extension-release.d")
PROC = pathlib.Path("/proc")
IN_USE = 75  # the exit status Root1 answers as Error.InUse; no tool the helper runs ends with it
USE_UNKNOWN = 76  # the same for Error.UseUnknown
REASONS = {IN_USE: "InUse", USE_UNKNOWN: "UseUnknown"}
MOST_NAMES = 5


class Unknown(Exception):
    """What the extension holds could not be read, so nobody knows who uses it."""


def files(name):
    """The files this extension puts into the system, or none when it isn't part of the running system."""
    if not (RELEASES / f"extension-release.appmage-{name}").exists():
        return frozenset()
    try:
        listed = subprocess.run(["systemd-dissect", "--list", str(IMAGES / f"appmage-{name}.raw")],
                                capture_output=True, text=True, timeout=60, check=True).stdout
    except (OSError, subprocess.SubprocessError) as error:
        raise Unknown(type(error).__name__) from error
    found = frozenset(f"/{line.strip('/')}" for line in listed.splitlines() if line and not line.endswith("/"))
    if not found:
        raise Unknown("an empty list")
    return found


def _paths(process):
    """The program, libraries, scripts and open files of a process."""
    yield str((process / "exe").readlink())
    for line in (process / "maps").read_text(encoding="utf-8", errors="surrogateescape").splitlines():
        fields = line.split(maxsplit=5)
        if len(fields) == 6:
            yield fields[5]
    yield from (process / "cmdline").read_text(encoding="utf-8", errors="surrogateescape").split("\0")
    for link in (process / "fd").iterdir():
        try:
            yield str(link.readlink())
        except FileNotFoundError:
            continue  # closed meanwhile


def _own(process, name):
    return any(part.startswith(f"appmage-{name}-") and part.endswith(".service")
               for part in (process / "cgroup").read_text(encoding="utf-8").strip().split("/"))


def users(name):
    """The names of the programs that use a file of this extension."""
    wanted, found = files(name), set()
    if not wanted:
        return []
    for process in PROC.glob("[0-9]*"):
        try:
            if any(path.removesuffix(" (deleted)") in wanted for path in _paths(process)) and not _own(process, name):
                found.add((process / "comm").read_text(encoding="utf-8", errors="replace").strip())
        except PermissionError as error:
            raise Unknown("a program that may not be looked at") from error
        except OSError:
            continue  # it ended, or it is a kernel thread without a program
    return sorted(found)


def main(name):
    try:
        found = users(name)
    except Unknown:
        sys.stderr.write("This computer could not check whether something still uses this part of the system. "
                         "Restart the computer and try again. Nothing was changed.\n")
        return USE_UNKNOWN
    if not found:
        return 0
    more = f" and {len(found) - MOST_NAMES} more" if len(found) > MOST_NAMES else ""
    sys.stderr.write(f"This part of the system is still used by: {', '.join(found[:MOST_NAMES])}{more}. Close them and try again. Nothing was changed.\n")
    return IN_USE
