"""Home folder limits on /var's btrfs: simple quotas only (disk-encryption-and-home-storage.md §5.7).

homed applies a subvolume home's diskSize as a btrfs qgroup limit and turns quotas on in *full*
qgroup mode when quotas are off (homework-quota.c, v262). The kernel's quota enable is a no-op when
quotas are already on, so enabling simple quotas (squota) first keeps homed on squota. Full qgroups
across all of /var (Boxes, incus, podman) carry the known qgroup costs; squota does not. Root1 never
turns full qgroups on itself, and refuses a limit when they are on (HomeLimitsUnavailable).
"""

import logging
import os
import subprocess

import dbus

LOG = logging.getLogger("appmage-dbus-server.home-quota")

SYSFS_BTRFS = "/sys/fs/btrfs"
OFF, SIMPLE, FULL = "off", "squota", "qgroup"


def _run(args, timeout):
    return subprocess.run(args, text=True, capture_output=True, timeout=timeout, check=False)


def fsid(var="/var", *, run=_run):
    """The btrfs file system UUID under VAR (its /sys/fs/btrfs/<uuid> directory), or None."""
    try:
        completed = run(["findmnt", "-n", "-o", "FSTYPE,UUID", "--target", var], 10)
    except (OSError, subprocess.SubprocessError) as error:
        LOG.warning("findmnt failed: %s", type(error).__name__)
        return None
    fields = (completed.stdout or "").split()
    if completed.returncode != 0 or len(fields) != 2 or fields[0] != "btrfs":
        return None
    return fields[1]


def mode(var="/var", *, run=_run, sysfs=SYSFS_BTRFS):
    """"off", "squota" or "qgroup" for VAR's btrfs; "off" also when VAR is not btrfs."""
    uuid = fsid(var, run=run)
    if not uuid:
        return OFF
    qgroups = os.path.join(sysfs, uuid, "qgroups")
    try:
        with open(os.path.join(qgroups, "mode"), encoding="ascii") as handle:
            value = handle.read().strip()
    except FileNotFoundError:
        # No qgroups directory: quotas are off. A kernel without the mode file runs full qgroups.
        return FULL if os.path.isdir(qgroups) else OFF
    except OSError:
        return OFF
    return SIMPLE if value == SIMPLE else FULL if value == FULL else OFF


def unavailable(message="Home folder limits can't be used on this computer."):
    return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.HomeLimitsUnavailable")


def ensure_simple(var="/var", *, run=_run, sysfs=SYSFS_BTRFS):
    """Simple quotas on VAR (enabled now when quotas are off). Refused on full qgroups or a file
    system that is not btrfs."""
    current = mode(var, run=run, sysfs=sysfs)
    if current == SIMPLE:
        return SIMPLE
    if current == FULL:
        LOG.warning("home folder limit refused: full qgroups are on")
        raise unavailable()
    if not fsid(var, run=run):
        raise unavailable()
    try:
        completed = run(["btrfs", "quota", "enable", "--simple", var], 120)
    except (OSError, subprocess.SubprocessError) as error:
        LOG.error("btrfs quota enable failed: %s", type(error).__name__)
        raise unavailable() from None
    if completed.returncode != 0:
        LOG.error("btrfs quota enable --simple failed (exit %s)", completed.returncode)
        raise unavailable()
    if mode(var, run=run, sysfs=sysfs) != SIMPLE:
        raise unavailable()
    LOG.info("simple quotas enabled on %s", var)
    return SIMPLE
