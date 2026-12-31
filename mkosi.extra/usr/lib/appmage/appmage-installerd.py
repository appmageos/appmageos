#!/usr/bin/env python3
"""Privileged, boot-mode-gated AppMageOS installer planning service."""

import base64
import contextlib
import ctypes
import hmac
import json
import logging
import os
import pathlib
import platform
import pwd
import re
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid

import dbus
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))  # /usr/lib/appmage
from appmage_dbus_server import homed_record, polkit, recovery_key  # noqa: E402
import appmage_disk_protection as disk_protection  # noqa: E402
import appmage_install_progress as install_progress  # noqa: E402
import appmage_keyboard  # noqa: E402
import appmage_manual_partitions as manual_partitions  # noqa: E402
import appmage_modes  # noqa: E402
import appmage_other_systems as other_systems  # noqa: E402
import appmage_drive_checks as drive_checks  # noqa: E402
from appmage_install_progress import FLUSHING, MIB, SMALL_WORK, WORKING, WRITING, InstallProgress, Phase, WriteMeter  # noqa: E402
import appmage_secureboot_keys as secureboot_keys  # noqa: E402
from appmage_other_systems import InstallerError, shrink_partition_filesystem  # noqa: E402


BUS_NAME = "org.appmage.Installer1"
OBJECT_PATH = "/org/appmage/Installer1"
INTERFACE = "org.appmage.Installer1"
DEVELOPMENT_MODE = pathlib.Path("/usr/lib/appmage/development-mode")
LIVE_VAR_BACKING = pathlib.Path("/run/appmage/live-var-backing")
INSTALLED_MARKER = pathlib.Path("/var/lib/appmage/provisioning/installed.json")
MARK_INSTALLED = "/usr/lib/appmage/appmage-mark-installed"
# Matches System Requirements' stated minimum (project/docs/user/getting-started/
# system-requirements.md). An erase install needs the ESP, two SYSTEM_SLOT_BYTES
# root slots, two verity slots and a var partition (21.25 GiB before var);
# 40 GB leaves var about 16 GiB, above COEXIST_MIN_VAR_BYTES. Decimal on
# purpose: a disk sold as "40 GB" (37.25 GiB) must qualify. See
# image-size-and-partition-layout.md §5.
MIN_TARGET_BYTES = 40 * 1000**3
# One constant sizes the system slots for EVERY install path -- erase, coexist
# and reinstall (image-size-and-partition-layout.md §5). The
# image's own root partition stays minimized (Minimize=best), so the update
# manifest's payloadSize stays the real payload and 0.2 installs, which keep
# their 5,399.5 MiB A slot for life, can still take updates. Root A and root B
# are the same size so updates can alternate between them. 10 GiB (since
# 2026-12-16; was 12 GiB on 0.3 pre-releases, whose installs keep 12 GiB and
# update the same way): about 3x the lz4hc 0.3 root (3.2 GiB) and about 1.9x
# the uncompressed 0.2 tree, and it leaves a 40 GB disk a var big enough for
# the first encrypted home.
SYSTEM_SLOT_BYTES = 10 * 1024**3
# dm-verity hash slot for each release root slot (A and B). A 10 GiB data
# device needs about 81 MiB of sha256 hash tree at 4 KiB blocks; 128 MiB keeps
# headroom for a smaller hash block later.
SYSTEM_SLOT_VERITY_BYTES = 128 * 1024**2
USERNAME_PATTERN = re.compile(r"^[a-z_][a-z0-9_-]{0,30}$")
HOSTNAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
LOCALE_PATTERN = re.compile(r"^[A-Za-z0-9_.@-]{1,40}$")
# Regional formats: the installer's "Formats" choice is written to these
# categories next to LANG, so an English speaker in India gets Indian dates, numbers and currency.
# appmage-firstboot's FORMAT_CATEGORIES must match.
FORMAT_CATEGORIES = ("LC_TIME", "LC_NUMERIC", "LC_MONETARY", "LC_MEASUREMENT", "LC_PAPER")
KEYMAP_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
# Flipped True for the 0.2 milestone -- erase-install and coexist-install
# are real, destructive disk operations from this point on. Both remain
# gated behind explicit UI-side acknowledgment (a checkbox the user must
# tick, separate from this flag) and PolicyKit authorization
# (org.appmage.installer.execute, restricted to the live "appmage"
# account -- see 49-appmage-live-installer.rules) before ExecutePlan()
# ever reaches real disk I/O. Re-validation against a fresh inventory()
# snapshot at execute time (never trusting the plan snapshot) still
# applies unchanged to both paths.
DISK_INSTALL_ENABLED = True
# Same GPT partition type GUIDs the OS's own build already assigns to
# these partitions (confirmed live via `sgdisk`/`lsblk` against a real
# built image) -- new coexistence partitions must carry the identical
# type so systemd and the installed system's own boot/mount logic
# recognize them exactly like a whole-disk install's partitions.
_ROOT_PARTTYPE = "4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
# dm-verity hash partition for the x86-64 root (Discoverable Partitions
# Spec). The release image's root is a verity-sealed erofs: the data
# partition holds the erofs, this holds its hash tree, and the UKI's
# signed roothash= cmdline pins both -- systemd-veritysetup-generator
# finds them purely by PARTUUID (first/last 128 bits of the roothash),
# so a coexist/reinstall MUST recreate this pair with exactly those GUIDs
# (dev's plain writable root has no verity partition -- live_verity_source()
# returns None there).
_ROOT_VERITY_PARTTYPE = "2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
_VAR_PARTTYPE = "4d21b016-b534-45c2-a9fb-5c16e091fd2d"
# The Discoverable Partitions Specification / Boot Loader Specification's
# "Extended Boot Loader Partition" type -- the real, standard fix (same
# one Fedora/Ubuntu-adjacent systemd-boot setups use) for "the existing
# OS's ESP is too small to also hold our UKI(s)". systemd-boot natively
# auto-discovers UKIs from an XBOOTLDR partition on the same disk exactly
# like it does from the ESP itself; systemd-gpt-auto-generator mounts it
# at /boot automatically from this type GUID alone, same as root/var
# above -- no fstab entry needed. Confirmed live 2026-09-06: a real
# Windows install's 100MiB ESP could not fit our ~156MiB UKI at all, on
# any machine with a similarly small existing ESP (not case-specific).
_XBOOTLDR_PARTTYPE = "bc13c2ff-59e6-4262-a352-b275fd6f7172"
# Matches the repart profiles' own Label=AppMageOS_%A on the
# occupied root slot -- systemd-sysupdate's [Target] Type=partition
# matching extracts a version from this exact GPT partition NAME (its "@v"
# wildcard) to know what's currently installed. A coexist install runs
# this code live from the very system being installed, so its own
# /etc/os-release IS the correct source for that version, same field
# repart's %A specifier reads from at build time.
_ROOT_LABEL_PATTERN = re.compile(r"^(root-x86-64|AppMageOS_.+)$")


def current_appmageos_root_label():
    """The GPT partition NAME to assign this install's root partition --
    version-carrying (AppMageOS_<version>) so systemd-sysupdate can find
    it, falling back to the pre-A/B literal "root-x86-64" name only if
    IMAGE_VERSION is somehow unset (should not happen on a real built
    image, but a missing version must never crash an install over a
    labeling nicety)."""
    version = platform.freedesktop_os_release().get("IMAGE_VERSION", "").strip()
    return f"AppMageOS_{version}" if version else "root-x86-64"
# Lower bound on the var partition's size when carving space out of an
# existing OS's disk (not "grow to fill the rest of the disk", unlike the
# whole-disk-owned erase install, whose var takes the rest of the disk -- this disk is shared).
# Also the floor for an erase install's var. 15 GiB: system state (about
# 3 GiB) plus room for the people's homes, which share var's space with no
# fixed size (disk-encryption-and-home-storage.md §5.5).
COEXIST_MIN_VAR_BYTES = 15 * 1024**3
# 1GiB matches the low end of upstream's own "at least 1GiB, preferably
# 2GiB" guidance for XBOOTLDR -- our current single UKI is ~156MiB, so
# this comfortably holds several kernel-update generations before ever
# filling up, without a disproportionate carve-out from a shared disk.
COEXIST_XBOOTLDR_BYTES = 1024**3
# Root slot B and its verity slot are created at
# SYSTEM_SLOT_BYTES / SYSTEM_SLOT_VERITY_BYTES on every path: reserved, empty,
# "_empty"-labelled, no filesystem, so the UpdateEngine has a second slot to
# stage an update into. The release image ships no slot B; a portable USB
# gets B and C from live-repart.d at the same sizes. The dev
# image's 11-root-b.conf is for its own medium only.
# Small safety margin so a coexistence plan never proposes consuming
# literally every free byte reported by estimate_free_bytes() (which
# itself already ignores GPT/alignment overhead) -- leaves room for GPT
# secondary header/entries and partition alignment without a failed sgdisk
# call at execute time.
COEXIST_FREE_SPACE_MARGIN_BYTES = 64 * 1024**2
# Safety floor for the *existing* OS after a shrink -- refuse to leave
# someone's Windows/Linux install so small it's unusable or fails its own
# next update. Deliberately generous rather than the bare minimum a
# filesystem tool would technically allow.
SHRINK_MIN_REMAINING_BYTES = 20 * 1024**3
# What the window's offer leaves free for the other system beyond its files; ntfsresize refuses less than the files.
SHRINK_FREE_FOR_OTHER_BYTES = 5 * 1024**3
# The window offers at most about this many sizes, and leaves this much of a gap unused (alignment).
ALONGSIDE_CHOICES = 250
GAP_SPARE_MIB = 4
SHRINKABLE_FSTYPES = ("ntfs", "ext4", "ext3", "ext2", "btrfs")
# `efibootmgr` prints the label followed by a TAB and the full device
# path on the SAME line (e.g. "Boot0002* AppMageOS\tPciRoot(...)"), not
# label-then-newline -- an earlier version of this pattern matched `\s*$`
# right after the label, which (confirmed live 2026-09-06) never matched
# anything in practice, silently leaving duplicate "AppMageOS" NVRAM
# entries behind on every reinstall. See test_installer_os_detection.py's
# RemoveAppMageOsBootEntriesRegexTest for the regression coverage.
_APPMAGEOS_BOOT_ENTRY_PATTERN = r"^Boot([0-9A-Fa-f]{4})\*?\s+AppMageOS(\s|$)"
IWD_CREDENTIALS_DIR = pathlib.Path("/var/lib/iwd")
# Every client password is at least this long: the installer window, InstallerRpc's
# schemas and validated_profile() all use it (first-run spec §4).
MIN_PASSWORD_LENGTH = 10
ERROR_NAME_PREFIX = "org.appmage.Installer1.Error."
ERROR_CODE_PATTERN = re.compile(r"[A-Z][A-Z0-9_]{2,63}")


class ProfileError(InstallerError, ValueError):
    """An account profile validated_profile() refuses."""


def error_code(error, fallback="INSTALL_FAILED"):
    """The stable code an exception carries, or FALLBACK for anything else
    (a command's own output, a library message): those only reach the log."""
    code = getattr(error, "code", None)
    return code if isinstance(code, str) and ERROR_CODE_PATTERN.fullmatch(code) else fallback


def bus_error(code, detail, name):
    """A D-Bus refusal with a stable code. NAME keeps the coarse D-Bus error
    name; the message is "<CODE>: <detail>". appmage-installerctl hands the
    code to the session and the detail only reaches logs."""
    logging.getLogger("appmage-installerd").warning("refused %s: %s", code, detail)
    return dbus.exceptions.DBusException(f"{code}: {detail}", name=ERROR_NAME_PREFIX + name)


def is_installed() -> bool:
    """True once installed.json exists on /var -- the single source of truth for
    "has this system been made persistent," regardless of how (disk install,
    persisting a live USB in place, or a development fixture). Consolidated
    2026-08-18: portable.json and development.json used to be separate
    markers checked in parallel everywhere; now every persist path writes
    installed.json via appmage-mark-installed (with a distinct
    APPMAGE_INSTALL_SOURCE for provenance), one meaning, one file."""
    return INSTALLED_MARKER.is_file()


def is_live() -> bool:
    """True when /var is ephemeral (no installed marker)."""
    return not INSTALLED_MARKER.is_file()


def is_development() -> bool:
    """True when running a development image (DEVELOPMENT_MODE sentinel file present)."""
    return DEVELOPMENT_MODE.is_file()


def command_json(arguments):
    completed = subprocess.run(arguments, text=True, capture_output=True, timeout=30, check=False)
    if completed.returncode:
        raise RuntimeError(completed.stderr.strip() or completed.stdout.strip() or arguments[0])
    return json.loads(completed.stdout)


def source_disks():
    sources = set()
    data = command_json(["findmnt", "--json", "--output", "SOURCE", "/"])
    for filesystem in data.get("filesystems", []):
        source = str(filesystem.get("source", ""))
        if source.startswith("/dev/"):
            ancestry = subprocess.run(
                ["lsblk", "--inverse", "--noheadings", "--output", "PATH,TYPE", source],
                text=True, capture_output=True, check=False, timeout=10,
            ).stdout.splitlines()
            for line in ancestry:
                parts = line.split()
                if len(parts) == 2 and parts[1] == "disk":
                    sources.add(parts[0])
    return sources


def refuse_running_from_target(path):
    """The running system's root is on this disk, so it can't be written. On a
    live stick that means the initrd mounted an installed root instead of the
    stick's own (two roots with the same PARTUUID; the initrd's boot-disk rule,
    image-size-and-partition-layout.md §5.5, prevents it). A distinct code, so
    the page says what happened instead of "this drive can't be used"."""
    if path in source_disks():
        raise bus_error("INSTALLER_RUNNING_FROM_TARGET",
                        f"The running system's root is on {path}; it can't be the installation target.",
                        "InvalidTarget")


def backing_disks(mountpoint):
    """Return whole block devices backing a mountpoint."""
    try:
        data = command_json(["findmnt", "--json", "--output", "SOURCE", mountpoint])
    except RuntimeError:
        return set()
    disks = set()
    for filesystem in data.get("filesystems", []):
        source = str(filesystem.get("source", "")).split("[", 1)[0]
        if not source.startswith("/dev/"):
            continue
        ancestry = subprocess.run(
            ["lsblk", "--inverse", "--noheadings", "--output", "PATH,TYPE", source],
            text=True, capture_output=True, check=False, timeout=10,
        ).stdout.splitlines()
        for line in ancestry:
            parts = line.split()
            if len(parts) == 2 and parts[1] == "disk":
                disks.add(parts[0])
    return disks


def portable_media_status():
    """Prove that persistence targets writable storage on the boot medium."""
    # is_live() (i.e. !is_installed()) already covers "already configured" --
    # persisting writes installed.json too now, so a prior success would have
    # made this False already. No separate "already-configured" check needed.
    if not is_live():
        return {"available": False, "reason": "not-live-media"}
    try:
        data = command_json(["findmnt", "--json", "--output", "SOURCE,FSTYPE", str(LIVE_VAR_BACKING)])
        filesystem = (data.get("filesystems") or [])[0]
        fstype = str(filesystem.get("fstype") or "")
    except (RuntimeError, IndexError):
        fstype = "btrfs"
    # Support btrfs (production live) and ext4/overlay/tmpfs (dev/writable live)
    if fstype not in ("btrfs", "ext4", "overlay", "tmpfs"):
        return {"available": False, "reason": "data-partition-invalid"}
    root_disks = backing_disks("/")
    var_disks = backing_disks(str(LIVE_VAR_BACKING))
    common_disks = root_disks & var_disks if (root_disks and var_disks) else (root_disks or var_disks)
    if not common_disks:
        return {"available": False, "reason": "data-partition-not-on-boot-media"}
    disk = next(iter(common_disks))
    attributes = subprocess.run(
        ["lsblk", "--noheadings", "--nodeps", "--output", "RO", disk],
        text=True, capture_output=True, check=False, timeout=10,
    )
    if attributes.returncode == 0 and attributes.stdout.strip() != "0":
        return {"available": False, "reason": "boot-media-read-only"}
    # Checked before anyone confirms anything (First-Run §7): a stick that cannot hold the
    # update slots and the var floor is shown as unavailable on step 1, instead of failing
    # with PORTABLE_DRIVE_TOO_SMALL after the person confirmed. systemd-repart still decides
    # at execute time (prepare_portable_partitions).
    try:
        size, required = portable_drive_need(disk)
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError, TypeError):
        size = required = None
    if size is not None and size < required:
        return {"available": False, "reason": "drive-too-small", "device": disk}
    return {"available": True, "reason": None, "device": disk}


def portable_required_bytes(partitions):
    """The smallest boot stick portable setup fits on, from the stick's own partitions
    ({parttype, partlabel, size}) and the installer constants that live-repart.d mirrors
    (tests/test_installer_portable_slots.py keeps them equal): every partition but var stays
    as it is; slots B and C with their verity slots are added when the stick has no slot B
    yet (portable_repart_partitions); var grows to at least COEXIST_MIN_VAR_BYTES; plus room
    for the GPT and alignment. About 42.4 GB for the 0.3 release medium, so a 32 or 40 GB
    stick is refused and a stick sold as 64 GB (often a little under 64e9 bytes) or 48 GB
    fits (image-size-and-partition-layout.md, portable slots)."""
    kept = var = 0
    has_slot_b = False
    for part in partitions or []:
        ptype = str(part.get("parttype") or "").lower()
        size = int(part.get("size") or 0)
        if ptype == _VAR_PARTTYPE:
            var = max(var, size)
            continue
        kept += size
        if ptype == _ROOT_PARTTYPE and str(part.get("partlabel") or "") == "_empty":
            has_slot_b = True
    new_slots = 0 if has_slot_b else 2 * (SYSTEM_SLOT_BYTES + SYSTEM_SLOT_VERITY_BYTES)
    return kept + new_slots + max(var, COEXIST_MIN_VAR_BYTES) + COEXIST_FREE_SPACE_MARGIN_BYTES


def portable_drive_need(disk):
    """(the boot stick's size, the size portable setup needs) in bytes."""
    listing = command_json(["lsblk", "--json", "--bytes", "--output", "PATH,TYPE,PARTTYPE,PARTLABEL,SIZE", str(disk)])
    entries = list(_flatten_blockdevices(listing.get("blockdevices")))
    whole = next((entry for entry in entries if entry.get("type") == "disk"), None)
    if not whole or not int(whole.get("size") or 0):
        raise RuntimeError("the boot stick's size is unknown")
    return int(whole["size"]), portable_required_bytes([entry for entry in entries if entry.get("type") == "part"])


# GPT partition type GUIDs we recognize without needing to mount anything.
# Values we don't recognize (most Linux ext4/btrfs/xfs partitions all
# share the same generic "Linux filesystem" GUID, 0fc63daf-...) fall
# through to detect_linux_os(), which mounts read-only to check for a
# real install.
_ESP_PARTTYPE = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b"
_MSR_PARTTYPE = "e3c9e316-0b5c-4db8-817d-f92df00215ae"  # Windows Microsoft Reserved
_WINRE_PARTTYPE = "de94bba4-06d1-4d40-a16a-bfd50179d6ac"  # Windows Recovery
_LVM_PARTTYPE = "e6d6d379-f507-44c2-a23c-238f2a3df928"  # Linux LVM


# "ro" alone still replays the journal of a file system that wasn't closed cleanly (a hibernated or
# crashed system), which writes to it. Looking must change nothing.
LOOK_ONLY_OPTIONS = {"ext4": "ro,noload", "ext3": "ro,noload", "xfs": "ro,norecovery", "btrfs": "ro,rescue=nologreplay",
                     "f2fs": "ro,norecovery", "ext2": "ro", "vfat": "ro", "exfat": "ro", "erofs": "ro"}


def detect_linux_os(device_path, fstype):
    """Mount read-only, check for a real Linux install, always unmount.

    Never called for anything but an already-identified filesystem type
    the kernel can mount natively (ext4/btrfs/xfs/f2fs/erofs) -- no new
    tooling dependency. erofs mounts read-only directly (dm-verity is not
    needed just to read it). On any failure (corrupt fs, wrong fs, mount
    refused for any reason) this returns None rather than raising -- OS
    detection is informational only and must never be able to block or
    crash disk inventory.
    """
    options = LOOK_ONLY_OPTIONS.get(str(fstype or "").lower())
    if not options:
        return None
    mount_dir = None
    try:
        mount_dir = tempfile.mkdtemp(prefix="appmage-osdetect-")
        result = subprocess.run(
            ["mount", "-o", options, device_path, mount_dir],
            capture_output=True, timeout=15, check=False,
        )
        if result.returncode != 0:
            return None
        os_release = pathlib.Path(mount_dir) / "etc" / "os-release"
        if os_release.is_file():
            fields = {}
            for line in os_release.read_text(errors="replace").splitlines():
                if "=" in line:
                    key, _, value = line.partition("=")
                    fields[key.strip()] = value.strip().strip('"')
            name = fields.get("PRETTY_NAME") or fields.get("NAME")
            if name:
                return {"name": name, "kind": "linux", "confidence": "high"}
        if (pathlib.Path(mount_dir) / "boot" / "grub").is_dir() or (pathlib.Path(mount_dir) / "boot" / "grub2").is_dir():
            return {"name": "Linux (unidentified distribution)", "kind": "linux", "confidence": "medium"}
        return None
    except Exception:
        return None
    finally:
        if mount_dir:
            subprocess.run(["umount", "-l", mount_dir], capture_output=True, timeout=10, check=False)
            try:
                os.rmdir(mount_dir)
            except OSError:
                pass


def detect_windows_os(device_path):
    """Mirrors detect_linux_os()'s safety contract exactly: mount
    read-only via ntfs-3g (added to the base image specifically for
    this, see mkosi.conf), check for a real Windows install, always
    unmount, never raises. Most people who dual-boot do so with Windows,
    so this gets the same verified-mount rigor as the Linux path rather
    than staying a label-guessing heuristic -- "Windows" (high
    confidence) now means we actually looked inside the partition, not
    that its NTFS label happened to contain a recognizable word.
    """
    mount_dir = None
    try:
        mount_dir = tempfile.mkdtemp(prefix="appmage-osdetect-")
        result = subprocess.run(
            ["ntfs-3g", "-o", "ro", device_path, mount_dir],
            capture_output=True, timeout=15, check=False,
        )
        if result.returncode != 0:
            return None
        system32 = pathlib.Path(mount_dir) / "Windows" / "System32"
        if system32.is_dir():
            # Precise version (10 vs 11 vs a specific build) needs parsing
            # the SOFTWARE registry hive -- real, but nontrivial and not
            # attempted here; "Windows" without a version number is a
            # correct, honestly-scoped result, not a placeholder.
            return {"name": "Windows", "kind": "windows", "confidence": "high"}
        return None
    except Exception:
        return None
    finally:
        if mount_dir:
            subprocess.run(["umount", "-l", mount_dir], capture_output=True, timeout=10, check=False)
            try:
                os.rmdir(mount_dir)
            except OSError:
                pass


def detect_partition_os(child):
    """Best-effort, read-only, never-blocking OS identification for one
    partition. Cheap lsblk-reported metadata (fstype/label/parttype)
    first, since that needs no mount at all; both NTFS (detect_windows_os)
    and ext/btrfs/xfs/f2fs (detect_linux_os) partitions fall through to
    an actual, read-only, always-unmounted verification mount rather than
    stopping at a label guess -- dual-boot-with-Windows is the single
    most common real-world coexistence case, so it gets the same rigor
    as Linux detection, not a lesser heuristic.
    """
    fstype = str(child.get("fstype") or "").lower()
    parttype = str(child.get("parttype") or "").lower()
    path = child.get("path")

    if parttype in (_MSR_PARTTYPE, _WINRE_PARTTYPE):
        return None  # Windows-adjacent but not itself the OS partition.
    if parttype == _ESP_PARTTYPE:
        return None  # EFI System Partition -- present on almost every OS, not identifying on its own.
    if fstype == "ntfs" and path:
        return detect_windows_os(path)
    # erofs: the release image's own root fs -- a coexist-installed
    # AppMageOS on a shared disk otherwise shows as "nothing here" and a
    # reinstall/overwrite can't be offered for it.
    if fstype in ("ext4", "ext3", "ext2", "btrfs", "xfs", "f2fs", "erofs") and path:
        return detect_linux_os(path, fstype)
    return None


def detect_operating_systems(children):
    found = []
    for child in children or []:
        if child.get("type") != "part":
            continue
        result = detect_partition_os(child)
        if result:
            found.append({**result, "partition": child.get("path")})
    return found


def estimate_free_bytes(item, children):
    """Approximate, not exact -- sums partition sizes already reported by
    the same lsblk call and subtracts from the disk's own size. Ignores
    GPT/alignment overhead (a few MB, immaterial for informational
    display). Precise free-space accounting belongs to the actual
    partitioning step at install time, not this inventory listing.
    """
    disk_size = int(item.get("size") or 0)
    used = sum(int(child.get("size") or 0) for child in children or [] if child.get("type") == "part")
    return max(disk_size - used, 0)


def gpt_backup_state_from_header(header, sector_size, disk_bytes):
    """Where a GPT's backup header sits, from its primary header (LBA 1) and the
    disk's real size: "ok" (the last sector, as the UEFI spec places it),
    "misplaced" (short of the end -- a disk image or clone moved onto a larger
    disk, common when Windows is cloned onto a bigger SSD), "beyond-end" (the
    table describes a larger disk than this one), or None (no GPT)."""
    if sector_size <= 0 or len(header) < 56 or header[:8] != b"EFI PART":
        return None
    (alternate_lba,) = struct.unpack_from("<Q", header, 32)
    last_lba = disk_bytes // sector_size - 1
    if alternate_lba == last_lba:
        return "ok"
    return "misplaced" if alternate_lba < last_lba else "beyond-end"


def gpt_backup_state(device_path):
    """gpt_backup_state_from_header() for a whole disk, read without writing
    anything; None when the disk can't be read or carries no GPT."""
    try:
        name = pathlib.Path(os.path.realpath(device_path)).name
        try:
            sector_size = int(pathlib.Path(f"/sys/class/block/{name}/queue/logical_block_size").read_text().strip())
        except (OSError, ValueError):
            sector_size = 512
        fd = os.open(device_path, os.O_RDONLY | os.O_CLOEXEC)
        try:
            disk_bytes = os.lseek(fd, 0, os.SEEK_END)
            header = os.pread(fd, 92, sector_size)
        finally:
            os.close(fd)
    except OSError:
        return None
    return gpt_backup_state_from_header(header, sector_size, disk_bytes)


def relocate_backup_gpt(disk_path):
    """Move a misplaced backup GPT (gpt_backup_state "misplaced") to the end of
    the disk so the whole disk is usable: `sgdisk -e` rewrites only the GPT
    headers and entry arrays, never a partition entry or a partition's data.
    The coexist plan counts its free space to the end of the disk and lists
    this as its first change (image-size-and-partition-layout.md §5.4)."""
    subprocess.run(["sgdisk", "-e", str(disk_path)], check=True, timeout=30)
    reread_partition_table(disk_path)
    subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    state = gpt_backup_state(disk_path)
    if state not in (None, "ok"):
        raise InstallerError("PARTITION_TABLE_DAMAGED", f"The backup partition table of {disk_path} is still {state}.")


def block_descendants(children):
    """Every block device under CHILDREN (partitions, and what lsblk nests under them: opened
    LUKS mappings, LVM volumes), depth first, deepest last."""
    found = []
    for child in children or []:
        found.append(child)
        found.extend(block_descendants(child.get("children")))
    return found


def release_block_holders(children):
    """Close the device-mapper devices (opened LUKS containers, active LVM volumes) on
    a disk about to be erased, deepest first, so the partition table can be replaced. Nothing
    here is mounted (inventory refuses a disk with anything mounted). A mapping that will not
    close is DISK_BUSY, before anything was written."""
    mapped = [entry for entry in block_descendants(children) if str(entry.get("type") or "") in ("crypt", "lvm", "dm")]
    for entry in reversed(mapped):
        name = str(entry.get("name") or pathlib.PurePosixPath(str(entry.get("path") or "")).name)
        if not re.fullmatch(r"[A-Za-z0-9._+-]{1,128}", name):
            raise InstallerError("DISK_BUSY", "A device on the target has an unexpected name.")
        result = subprocess.run(["dmsetup", "remove", "--retry", name], capture_output=True, text=True, check=False, timeout=60)
        if result.returncode != 0:
            raise InstallerError("DISK_BUSY", f"{name} on the target could not be closed: {result.stderr.strip()[:300]}")


def appmage_var_encrypted(children):
    """The disk's AppMageOS var partition (GPT name "var") is a LUKS container."""
    return any(child.get("type") == "part" and str(child.get("partlabel") or "") == "var"
               and str(child.get("fstype") or "").lower() == "crypto_luks" for child in children or [])


def inventory():
    fields = "NAME,PATH,TYPE,SIZE,MODEL,SERIAL,TRAN,RM,RO,WWN,MOUNTPOINTS,FSTYPE,LABEL,PARTTYPE,PARTLABEL,PARTUUID"
    data = command_json(["lsblk", "--json", "--bytes", "--output", fields])
    protected = source_disks()
    disks = []
    for item in data.get("blockdevices", []):
        if item.get("type") != "disk":
            continue
        path = str(item.get("path") or f"/dev/{item.get('name')}")
        size = int(item.get("size") or 0)
        children = item.get("children", [])
        reasons = []
        if path in protected:
            reasons.append("running-system-source")
        if bool(item.get("ro")):
            reasons.append("read-only")
        if size < MIN_TARGET_BYTES:
            reasons.append("too-small")
        # Anything in use, however deep (a mounted partition, or a file system inside an opened
        # LUKS container or an LVM volume), keeps the whole disk out.
        mounted = any(any(entry.get("mountpoints") or []) for entry in block_descendants(children))
        if mounted:
            reasons.append("contains-mounted-filesystem")
        stable = str(item.get("wwn") or item.get("serial") or "").strip()
        if not stable:
            reasons.append("missing-stable-identity")
        # An encrypted (LUKS) or LVM disk can be erased; the page warns that everything
        # in it is lost, and execute_erase_install closes its unmounted mappings first
        # (release_block_holders). Shrinking or installing alongside on such a disk is not
        # offered: the shrink math assumes a plain file system directly on the partition.
        erase_warnings = []
        if any(
            str(child.get("fstype") or "").lower() == "lvm2_member"
            or str(child.get("parttype") or "").lower() == _LVM_PARTTYPE
            for child in children
        ):
            erase_warnings.append("lvm")
        if any(str(child.get("fstype") or "").lower() == "crypto_luks" for child in children):
            erase_warnings.append("luks")
        # Detection below is pure informational metadata -- it never adds
        # to `reasons` and never changes `eligible`. Coexistence/alongside
        # installs are a distinct, not-yet-implemented execution path
        # (tracked separately); reporting what's already on a disk here is
        # deliberately decoupled from whether today's erase-only
        # ExecutePlan considers that disk eligible.
        disks.append({
            "path": path,
            "size": size,
            "model": str(item.get("model") or "Unknown disk").strip(),
            "serial": str(item.get("serial") or ""),
            "transport": str(item.get("tran") or ""),
            "fstype": item.get("fstype"),   # a whole drive in a RAID array
            "removable": bool(item.get("rm")),
            "stableId": stable,
            "eligible": not reasons,
            "ineligibleReasons": reasons,
            "eraseWarnings": erase_warnings,
            # An earlier AppMageOS whose var is encrypted (a protected install).
            # Step 2 of "Reinstall, keep my files" then asks for its recovery key.
            "appmageVarEncrypted": appmage_var_encrypted(children),
            "children": children,
            "detectedOperatingSystems": detect_operating_systems(children),
            # Counted to the end of the disk. When the backup GPT sits short of it
            # (gptBackup "misplaced"), a coexist install relocates it first.
            "estimatedFreeBytes": estimate_free_bytes(item, children),
            "gptBackup": gpt_backup_state(path),
        })
    return disks


def block_device_size(device_path):
    """Real byte size of a whole block device (not a regular file, so
    .stat().st_size doesn't work) via BLKGETSIZE64, same ioctl
    `blockdev --getsize64` uses."""
    result = subprocess.run(
        ["blockdev", "--getsize64", device_path],
        capture_output=True, text=True, timeout=10, check=True,
    )
    return int(result.stdout.strip())


# Safety margin appended after the last real partition when computing how
# much of a source disk actually needs cloning -- covers the secondary
# GPT header + partition-entry array sgdisk reserves at the very end of a
# disk (33 sectors on a default 128-entry table; this is deliberately a
# bit more generous than that exact number rather than hand-tuned to it).
DISK_USED_BYTES_TAIL_MARGIN = 1 * 1024 * 1024


def disk_used_bytes(device_path):
    """How many bytes of a whole-disk source actually need copying: from
    byte 0 through the end of its last real partition, not the disk's
    full declared capacity. A boot medium's declared capacity can be,
    and often is, considerably larger than its actual content -- this
    dev VM's own boot disk carries several GB of deliberate headroom
    (for /var-growth testing) beyond its ~7GB of real content, and nothing
    stops a real installer USB stick from being much bigger than the
    image written to it either. dd'ing the full declared size wastes
    real time copying nothing. Falls back to the full device size if the
    partition table can't be parsed, rather than risk truncating real
    data.
    """
    full_size = block_device_size(device_path)
    try:
        result = subprocess.run(
            ["sgdisk", "-p", str(device_path)],
            capture_output=True, text=True, check=True, timeout=15,
        )
    except (FileNotFoundError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return full_size
    sector_size = 512
    sector_match = re.search(r"Sector size \(logical/physical\):\s*(\d+)/\d+ bytes", result.stdout)
    if sector_match:
        sector_size = int(sector_match.group(1))
    end_sectors = [
        int(match.group(1))
        for match in re.finditer(r"^\s*\d+\s+\d+\s+(\d+)\s", result.stdout, re.MULTILINE)
    ]
    if not end_sectors:
        return full_size
    used_bytes = (max(end_sectors) + 1) * sector_size + DISK_USED_BYTES_TAIL_MARGIN
    return min(used_bytes, full_size)


def erase_install_source_status():
    """Erase-install has no separate staged "payload" file or manifest to
    verify -- the release image already IS the live boot medium (see
    scripts/build-installer-media.sh's own header: "the release image is
    the distributable medium itself... there is no separate live image
    to build and no installed payload to embed into it"). Writing it to
    a target disk is exactly the same whole-disk clone a coexist-install
    already does at the single-partition level via live_coexist_source()
    -- just source = live_boot_disk() instead of a partition. This is
    only ever unavailable when live_boot_disk() itself can't identify
    the boot medium (e.g. an unusual environment with no discoverable
    root source), not because of any separately-staged file.

    sizeBytes is the disk's real USED content (disk_used_bytes()), not
    its full declared capacity -- a boot medium's capacity can be, and
    often is, considerably larger than what's actually on it (deliberate
    dev-VM headroom, or just a bigger-than-needed real USB stick), and
    cloning that unused tail wastes real, measurable install time for no
    reason.
    """
    disk = live_boot_disk()
    if not disk:
        return {"ready": False, "reason": "boot-medium-not-found", "device": None, "sizeBytes": None}
    try:
        size = disk_used_bytes(disk)
    except (subprocess.CalledProcessError, ValueError):
        return {"ready": False, "reason": "boot-medium-size-unknown", "device": disk, "sizeBytes": None}
    return {"ready": True, "reason": None, "device": disk, "sizeBytes": size}


def reread_partition_table(disk_path):
    """`blockdev --rereadpt` right after a GPT write (sgdisk) can fail
    transiently with a generic nonzero exit -- the kernel/udev haven't
    finished settling from the write yet, so the device briefly reports
    busy. Confirmed live: a real coexist-install failed here, and the
    exact same command succeeded when retried by hand moments later,
    with the partitions already correctly present either way. A short
    bounded retry (not indefinite -- a real failure here should still
    surface) is the correct fix, not a longer fixed sleep beforehand
    that would either be too short some of the time or waste time every
    other time."""
    last_error = None
    for attempt in range(5):
        result = subprocess.run(["blockdev", "--rereadpt", str(disk_path)], capture_output=True, text=True, timeout=30)
        if result.returncode == 0:
            return
        last_error = result.stderr.strip() or result.stdout.strip() or "blockdev --rereadpt failed"
        time.sleep(0.5 * (attempt + 1))
    raise InstallerError("DISK_BUSY", f"Could not reread the partition table on {disk_path} after 5 attempts: {last_error}")


def partition_device_path(disk_path, number):
    """nvme/mmcblk/loop devices need a 'p' infix before the partition
    number (nvme0n1p1); plain sd*/vd*-style devices don't (vda1)."""
    base = str(disk_path)
    if re.search(r"(nvme\d+n\d+|mmcblk\d+|loop\d+)$", base):
        return f"{base}p{number}"
    return f"{base}{number}"


def live_root_partition():
    """The exact partition device the live root filesystem is mounted
    from (findmnt's own SOURCE for "/"), not just the whole disk. "/" is
    always mounted directly from this partition on both dev (ext4,
    writable) and release (erofs, read-only) builds -- only /etc and
    /var are bind-mounted elsewhere, root itself is not an overlay."""
    data = command_json(["findmnt", "--json", "--output", "SOURCE", "/"])
    filesystems = data.get("filesystems") or []
    if not filesystems or not str(filesystems[0].get("source") or "").startswith("/dev/"):
        raise RuntimeError("Could not determine the live root partition.")
    return str(filesystems[0]["source"])


def live_esp_partition():
    """The ESP on the same disk as the live root partition. Reuses
    inventory()'s own system-wide lsblk call (already proven to nest
    partitions under each disk's "children") rather than a fresh lsblk
    call scoped to one device -- confirmed live that `lsblk --json
    <device>` does not reliably nest partitions under "children" the
    way the unscoped system-wide call does."""
    disk = live_boot_disk()
    if not disk:
        return None
    match = next((item for item in inventory() if item["path"] == disk), None)
    if not match:
        return None
    return find_existing_esp(match["children"])


def live_coexist_source():
    """coexist-install only ever runs from AppMageOS's own booted live
    media (guaranteed by require_available()/is_live() before any of
    this is reachable) -- so the content to install is always already
    sitting right there as the live medium's own root and ESP
    partitions. No build-time extraction, no manifest file, and no
    "the image would have to contain a full copy of itself" problem
    that a pre-extracted-artifact design runs into: this just reads the
    live medium's own already-present partition table directly, the
    same medium the installer itself is currently running from.
    """
    root_partition = live_root_partition()
    esp_partition = live_esp_partition()
    if not esp_partition:
        raise RuntimeError("Could not find this live medium's own EFI System Partition.")
    root_entry = (command_json(["lsblk", "--json", "--bytes", "--output", "PATH,SIZE,FSTYPE", root_partition]).get("blockdevices") or [{}])[0]
    root_size = int(root_entry.get("size", 0) or 0)
    if root_size <= 0:
        raise RuntimeError("Could not determine the live root partition's size.")
    result = {"rootPartition": root_partition, "rootBytes": root_size, "espPartition": esp_partition,
              "rootFstype": str(root_entry.get("fstype") or "")}
    verity = live_verity_source()
    if verity:
        # Release: `/` is /dev/mapper/root (the verity mapper), not a real
        # partition -- coexist/reinstall must copy the REAL data + hash
        # partitions (found by the roothash-derived PARTUUIDs) so the
        # installed pair still matches the UKI's baked roothash.
        result["verity"] = verity
        result["rootPartition"] = verity["dataPartition"]
        result["rootBytes"] = verity["dataBytes"]
    return result


def _roothash_partuuids():
    """(data_partuuid, hash_partuuid) from the running kernel's
    `roothash=<64 hex>` cmdline arg -- the first/last 128 bits, formatted
    as GPT UUIDs. Returns None on a dev image (no roothash=)."""
    try:
        cmdline = pathlib.Path("/proc/cmdline").read_text()
    except OSError:
        return None
    match = re.search(r"(?:^|\s)roothash=([0-9A-Fa-f]{64})(?:\s|$)", cmdline)
    if not match:
        return None
    h = match.group(1).lower()
    def _fmt(x):
        return f"{x[0:8]}-{x[8:12]}-{x[12:16]}-{x[16:20]}-{x[20:32]}"
    return _fmt(h[0:32]), _fmt(h[32:64])


def live_verity_source():
    """On a verity release image: the live medium's real erofs-data and
    verity-hash partitions, their sizes, and the target GUIDs a fresh
    install's pair must carry. None on a dev image.

    Resolved by walking down from the live root device to its backing
    disk and picking that disk's root / root-verity partitions by GPT
    type -- NOT by the roothash PARTUUIDs: once a coexist install has
    written partitions carrying those same GUIDs onto the target disk,
    `/dev/disk/by-partuuid/<half>` is ambiguous and can point at the
    target instead of the live medium (confirmed live 2026-09-09)."""
    pair = _roothash_partuuids()
    if not pair:
        return None
    data_uuid, hash_uuid = pair

    # /dev/mapper/root -> backing partition -> disk. `lsblk -s` walks parents.
    chain = command_json(["lsblk", "-s", "--json", "--output", "PATH,TYPE,PKNAME",
                          live_root_partition()]).get("blockdevices") or []
    live_disk = None
    for entry in _flatten_blockdevices(chain):
        if entry.get("type") == "disk":
            live_disk = entry.get("path")
            break
    if not live_disk:
        raise RuntimeError("Could not find the live medium's backing disk for a verity coexist/reinstall.")

    parts = command_json(["lsblk", "--json", "--bytes", "--output", "PATH,TYPE,PARTTYPE,PARTLABEL,SIZE", live_disk]).get("blockdevices") or []
    data_real = hash_real = data_bytes = hash_bytes = None
    for entry in _flatten_blockdevices(parts):
        if entry.get("type") != "part":
            continue
        ptype = str(entry.get("parttype") or "").lower()
        label = str(entry.get("partlabel") or "")
        if ptype == _ROOT_PARTTYPE and label != "_empty" and not data_real:
            data_real, data_bytes = entry.get("path"), int(entry.get("size") or 0)
        elif ptype == _ROOT_VERITY_PARTTYPE and label != "_empty" and not hash_real:
            # The A/B update layout gave every release image a second root-x86-64-verity
            # typed partition (the reserved root-B verity slot, labeled
            # "_empty"). Without excluding it here, this loop picked
            # whichever of the two came last -- the empty one -- and
            # coexist/reinstall silently copied zeros into the new verity
            # partition (confirmed live: /dev/mapper/root never appeared,
            # veritysetup reported "not a valid VERITY device").
            hash_real, hash_bytes = entry.get("path"), int(entry.get("size") or 0)
    if not data_real or not hash_real:
        raise RuntimeError("The live medium is missing its root or root-verity partition -- cannot coexist/reinstall it.")
    return {
        "dataPartition": data_real,
        "dataBytes": data_bytes,
        "verityPartition": hash_real,
        "verityBytes": hash_bytes,
        "dataUuid": data_uuid,
        "hashUuid": hash_uuid,
    }


def _ceil_mib(size_bytes):
    """Whole MiB for an sgdisk `+<n>M` size, rounded up."""
    return (int(size_bytes) + 1024 * 1024 - 1) // (1024 * 1024)


def grow_root_filesystem(device_path, fstype):
    """A writable dev root (ext4) copied into a SYSTEM_SLOT_BYTES slot keeps
    the medium's smaller filesystem size until it is grown; grow it to fill
    the slot. An EROFS root is a fixed, verity-sealed image and is never
    resized. e2fsck exit codes 0 (clean) and 1 (errors corrected) are safe to
    continue from, same as shrink_ext()."""
    if fstype != "ext4":
        return
    # foreign-fs: AppMageOS's own system partition, copied by this run
    fsck = subprocess.run(["e2fsck", "-f", "-p", device_path], capture_output=True, timeout=600, check=False)
    if fsck.returncode >= 4:
        raise RuntimeError(f"Filesystem check failed on {device_path}; refusing to grow it.")
    subprocess.run(["resize2fs", device_path], check=True, timeout=1800)


def live_disk_partitions():
    """The live medium's own partitions, by role, for an erase install that
    lays out its own GPT (image-size-and-partition-layout.md §5): esp, root
    (the occupied slot), rootVerity, rootB, rootBVerity (the "_empty"
    slots) and var. Each is {path, size, partuuid, partlabel, fstype}, or
    None when the image has no such partition (dev has no verity)."""
    disk = live_boot_disk()
    if not disk:
        raise RuntimeError("Could not find the boot medium.")
    listing = command_json(["lsblk", "--json", "--bytes", "--output",
                            "PATH,TYPE,PARTTYPE,PARTLABEL,PARTUUID,SIZE,FSTYPE", disk]).get("blockdevices") or []
    roles = {"disk": disk, "esp": None, "root": None, "rootVerity": None, "rootB": None, "rootBVerity": None, "var": None}
    for entry in _flatten_blockdevices(listing):
        if entry.get("type") != "part":
            continue
        info = {"path": entry.get("path"), "size": int(entry.get("size") or 0),
                "partuuid": str(entry.get("partuuid") or "").lower() or None,
                "partlabel": str(entry.get("partlabel") or ""), "fstype": str(entry.get("fstype") or "")}
        ptype = str(entry.get("parttype") or "").lower()
        empty = info["partlabel"] == "_empty"
        if ptype == _ESP_PARTTYPE and not roles["esp"]:
            roles["esp"] = info
        elif ptype == _ROOT_PARTTYPE:
            key = "rootB" if empty else "root"
            roles[key] = roles[key] or info
        elif ptype == _ROOT_VERITY_PARTTYPE:
            key = "rootBVerity" if empty else "rootVerity"
            roles[key] = roles[key] or info
        elif ptype == _VAR_PARTTYPE and not roles["var"]:
            roles["var"] = info
    for required in ("esp", "root", "var"):
        if not roles[required]:
            raise RuntimeError(f"The boot medium has no {required} partition -- cannot install from it.")
    return roles


def erase_layout(live):
    """The partitions an erase install creates, in order (§5 of
    image-size-and-partition-layout.md). Sizes come from the one installer
    constant, never from the image's own partition table; var (sizeBytes
    None) takes the rest of the disk. PARTUUIDs of the slots and var are
    kept from the medium, exactly as the old whole-disk clone kept them: the
    release roothash halves select root A/A-verity, and the dev UKI pins
    root=PARTUUID= (and the dev update writer pins slot B). The ESP gets a
    fresh GUID, as the old post-clone re-randomisation gave it
    (a shared ESP PARTUUID let a still-inserted stick boot the installer).
    Refuses a payload larger than its slot before anything touches a disk."""
    verity = live.get("rootVerity")
    if live["root"]["size"] > SYSTEM_SLOT_BYTES:
        raise RuntimeError("The system image is larger than an install slot.")
    if verity and verity["size"] > SYSTEM_SLOT_VERITY_BYTES:
        raise RuntimeError("The system image's verity data is larger than its install slot.")

    def uuid(role):
        return (live.get(role) or {}).get("partuuid")

    layout = [
        {"role": "esp", "type": _ESP_PARTTYPE, "sizeBytes": live["esp"]["size"],
         "label": live["esp"]["partlabel"] or "esp", "partuuid": None,
         "copyFrom": live["esp"]["path"], "copyBytes": live["esp"]["size"], "fstype": live["esp"]["fstype"]},
        {"role": "root", "type": _ROOT_PARTTYPE, "sizeBytes": SYSTEM_SLOT_BYTES,
         "label": live["root"]["partlabel"] or current_appmageos_root_label(), "partuuid": uuid("root"),
         "copyFrom": live["root"]["path"], "copyBytes": live["root"]["size"], "fstype": live["root"]["fstype"]},
    ]
    if verity:
        layout.append({"role": "root-verity", "type": _ROOT_VERITY_PARTTYPE, "sizeBytes": SYSTEM_SLOT_VERITY_BYTES,
                       "label": verity["partlabel"] or "root-x86-64-verity", "partuuid": uuid("rootVerity"),
                       "copyFrom": verity["path"], "copyBytes": verity["size"]})
    layout.append({"role": "root-b", "type": _ROOT_PARTTYPE, "sizeBytes": SYSTEM_SLOT_BYTES,
                   "label": "_empty", "partuuid": uuid("rootB")})
    if verity:
        layout.append({"role": "root-b-verity", "type": _ROOT_VERITY_PARTTYPE, "sizeBytes": SYSTEM_SLOT_VERITY_BYTES,
                       "label": "_empty", "partuuid": uuid("rootBVerity")})
    layout.append({"role": "var", "type": _VAR_PARTTYPE, "sizeBytes": None, "label": "var",
                   "partuuid": uuid("var"), "copyFrom": live["var"]["path"], "copyBytes": live["var"]["size"],
                   "fstype": live["var"]["fstype"]})
    return layout


def erase_layout_required_bytes(layout):
    """Smallest target an erase layout fits: every fixed partition, a var no
    smaller than the medium's own var and COEXIST_MIN_VAR_BYTES, and room
    for the GPT headers and alignment."""
    fixed = sum(part["sizeBytes"] for part in layout if part["sizeBytes"])
    var = next(part for part in layout if part["role"] == "var")
    return fixed + max(var["copyBytes"], COEXIST_MIN_VAR_BYTES) + COEXIST_FREE_SPACE_MARGIN_BYTES


def find_existing_esp(children):
    """Coexistence always reuses an existing ESP rather than creating a
    new one -- a GPT disk with another OS already on it (Windows or any
    UEFI Linux distro) always has one, and adding a second ESP is both
    unnecessary and something firmware isn't guaranteed to enumerate
    predictably. If no ESP is present (legacy BIOS/MBR disk), coexistence
    is deliberately unsupported -- caught by CreateCoexistPlan."""
    for child in children or []:
        if child.get("type") == "part" and str(child.get("parttype") or "").lower() == _ESP_PARTTYPE:
            return child.get("path")
    return None


def existing_mountpoint(device):
    """Returns where `device` is already mounted, if anywhere -- the
    Linux kernel refuses a second mount of the same block device with
    different read-only/writable flags at a different mountpoint
    ("Can't mount, would change RO state"), confirmed live: the boot
    ESP is always already mounted read-write at /boot on a running
    AppMageOS system, so mounting it again read-only elsewhere always
    fails. Reading through the existing mount is just as safe for our
    read-only purposes here and avoids the conflict entirely."""
    result = subprocess.run(
        ["findmnt", "--json", "--output", "TARGET", "--source", str(device)],
        capture_output=True, text=True, timeout=15, check=False,
    )
    if result.returncode != 0:
        return None
    try:
        filesystems = json.loads(result.stdout).get("filesystems") or []
    except (ValueError, json.JSONDecodeError):
        return None
    return filesystems[0]["target"] if filesystems else None


_EFIBOOTMGR_ENTRY_PATTERN = re.compile(
    r"^Boot[0-9A-Fa-f]{4}\*?\s+(?P<label>.+?)\t.*?HD\(\d+,GPT,(?P<partuuid>[0-9A-Fa-f-]+),[^)]*\)/(?P<loader>\\[^\s]+\.efi)",
    re.IGNORECASE,
)


def foreign_boot_entries_on_esp(esp_partition_device):
    """Enumerates every EXISTING UEFI NVRAM boot entry that already
    points at this exact ESP partition -- i.e. whatever a REAL install
    of any other OS already registered for itself (Windows's own
    installer writes a "Windows Boot Manager" entry at
    \\EFI\\Microsoft\\Boot\\bootmgfw.efi; a real, non-chroot Ubuntu
    install's own grub-install writes one at \\EFI\\ubuntu\\grubx64.efi;
    any other Linux distro registers its own entry the same way). Not
    hardcoded to any specific OS, bootloader name, or fixed fallback
    path, and not limited to a single result -- generalizes to however
    many other OSes are already coexisting on this exact disk, using
    each one's own already-registered loader path verbatim. Matches by
    the ESP partition's own PARTUUID (confirmed live to appear
    byte-identical between `lsblk PARTUUID` and efibootmgr's own
    HD(...,GPT,<partuuid>,...) device-path component), so entries
    referencing a DIFFERENT disk's ESP are correctly excluded even if
    this machine has several.

    Deliberately NOT relied upon: assuming every foreign OS coexisting
    beforehand wrote to the well-known \\EFI\\BOOT\\BOOTX64.EFI fallback
    path -- that's only true for removable-media-style installs (e.g.
    this repo's own test fixture, built via grub-install --removable
    inside a chroot with no real firmware NVRAM access); a genuine
    installer running on real firmware registers its own dedicated
    entry instead and normally never touches that fallback path at all.
    """
    esp_partuuid = None
    lsblk = subprocess.run(
        ["lsblk", "--noheadings", "--output", "PARTUUID", str(esp_partition_device)],
        capture_output=True, text=True, timeout=15, check=False,
    )
    if lsblk.returncode == 0:
        esp_partuuid = lsblk.stdout.strip()
    if not esp_partuuid:
        return []
    listing = subprocess.run(["efibootmgr", "-v"], capture_output=True, text=True, timeout=15, check=False)
    if listing.returncode != 0:
        return []
    entries = []
    for line in listing.stdout.splitlines():
        match = _EFIBOOTMGR_ENTRY_PATTERN.match(line)
        if not match:
            continue
        if match.group("partuuid").lower() != esp_partuuid.lower():
            continue
        label = match.group("label").strip()
        if label == "AppMageOS":
            continue
        entries.append({"label": label, "loaderPath": match.group("loader")})
    return entries


BOOT_FILES_SYNC_S = 300   # a slow USB stick needs minutes


class BootFilesNotWritten(InstallerError):
    """The boot files may not be on the drive: this always fails the installation."""


def write_out_boot_files(mountpoint):
    try:
        subprocess.run(["sync", "-f", str(mountpoint)], check=True, timeout=BOOT_FILES_SYNC_S)
    except subprocess.SubprocessError as error:
        raise BootFilesNotWritten("INSTALL_FAILED", f"The boot files could not be written to the drive: {error}") from error


def merge_appmageos_into_esp(source_esp_device, target_esp_device, xbootldr_device, *, new_esp=False):
    """Sets up a real, visible multi-OS boot menu on the shared ESP,
    never touching the other OS's own /EFI/* files -- source_esp_device
    is the live medium's own ESP partition (see live_esp_partition()),
    reused via its existing mount (see existing_mountpoint()) rather
    than mounted again, since the live ESP is always already mounted
    read-write at /boot and the kernel refuses a second, differently-
    flagged mount of the same device.

    A raw NVRAM entry pointing directly at AppMageOS's own UKI (the
    original design here) is NOT a visible boot menu -- confirmed live
    2026-08-24: firmware just silently loads it instantly with zero UI,
    identical to a single-OS machine. Real dual-boot (e.g. Ubuntu's own
    GRUB) shows a menu because GRUB *itself* is what runs first and
    actively draws one; a bare firmware NVRAM entry never does that on
    its own. The fix is to make systemd-boot -- which AppMageOS already
    ships for its own boot -- the actual shared entry point instead:

    1. Copy systemd-boot's own binary onto the target ESP at a path
       that can never collide with another OS's own fallback loader
       (\\EFI\\systemd\\systemd-bootx64.efi -- NOT \\EFI\\BOOT\\BOOTX64.EFI,
       which stays whatever the other OS already put there, untouched).
    2. AppMageOS's own UKI(s) go on the freshly created XBOOTLDR
       partition (xbootldr_device), NOT the shared ESP -- confirmed live
       2026-09-06 that an existing OS's ESP can never be assumed big
       enough for our ~156MiB UKI (a stock 100MiB Windows ESP can't fit
       it at all). systemd-boot natively auto-discovers UKIs from an
       XBOOTLDR partition on the same disk exactly like it does the ESP
       itself (Boot Loader Specification "type 2" auto-discovery, same
       /EFI/Linux/<name>.efi convention, just a different partition) --
       no entry file needed there either.
    3. Write a real /loader/entries/*.conf chainloading whatever foreign
       \\EFI\\BOOT\\BOOTX64.EFI was already present before this ran (that
       file is never modified, only referenced) -- systemd-boot has no
       generic auto-discovery for an arbitrary other bootloader, so
       without an explicit entry the other OS would silently vanish
       from the menu even though its own files are all still intact.
    4. Ensure /loader/loader.conf has a real, nonzero timeout -- systemd-
       boot's own default is to boot the default entry immediately with
       no visible pause, which would recreate the exact same "no menu"
       problem one layer down.

    Returns the loader path for the freshly-copied systemd-boot binary
    (register_efi_boot_entry() should register THIS as the NVRAM entry
    now, not the raw UKI directly) plus the copied UKI names, or None
    for the loader path if no systemd-boot binary was found to copy.

    NEW_ESP: this installation made the ESP, so it also gets the fallback
    loader (\\EFI\\BOOT\\BOOTX64.EFI) firmware looks for when its own entry is lost.
    """
    copied_uki_names = []
    systemd_boot_loader_path = None
    already_mounted_at = existing_mountpoint(source_esp_device)
    source_mount = pathlib.Path(already_mounted_at) if already_mounted_at else pathlib.Path(tempfile.mkdtemp(prefix="appmage-coexist-esp-src-"))
    target_mount = pathlib.Path(tempfile.mkdtemp(prefix="appmage-coexist-esp-dst-"))
    xbootldr_mount = pathlib.Path(tempfile.mkdtemp(prefix="appmage-coexist-xbootldr-"))
    try:
        if not already_mounted_at:
            subprocess.run(["mount", "-o", "ro", str(source_esp_device), str(source_mount)], check=True, timeout=30)
        subprocess.run(["mount", str(target_esp_device), str(target_mount)], check=True, timeout=30)
        subprocess.run(["mount", str(xbootldr_device), str(xbootldr_mount)], check=True, timeout=30)
        source_linux_dir = source_mount / "EFI" / "Linux"
        if source_linux_dir.is_dir():
            # XBOOTLDR, not the shared ESP (target_mount) -- see this
            # function's own docstring for why.
            target_linux_dir = xbootldr_mount / "EFI" / "Linux"
            target_linux_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            for uki in source_linux_dir.glob("appmageos-*.efi"):
                subprocess.run(["cp", "-a", str(uki), str(target_linux_dir / uki.name)], check=True, timeout=120)
                copied_uki_names.append(uki.name)

        # Detect every OS already coexisting on this exact disk BEFORE
        # we touch anything -- primarily via foreign_boot_entries_on_esp
        # (each one's own real, already-registered NVRAM entry; not
        # hardcoded to any specific OS, and not limited to one result).
        # A fallback-path check only covers the removable-media-style
        # case (e.g. this repo's own chroot-built test fixture, which
        # has no real NVRAM entry to enumerate at all) -- used only when
        # NVRAM enumeration finds nothing, so it never masks or
        # duplicates a real registered entry.
        foreign_entries = foreign_boot_entries_on_esp(target_esp_device)
        if not foreign_entries:
            foreign_fallback = target_mount / "EFI" / "BOOT" / "BOOTX64.EFI"
            if foreign_fallback.is_file():
                already_ours = False
                try:
                    already_ours = "systemd" in subprocess.run(
                        ["file", "-b", str(foreign_fallback)], capture_output=True, text=True, timeout=15, check=False,
                    ).stdout.lower()
                except OSError:
                    pass
                if not already_ours:
                    foreign_entries = [{"label": "Other installed OS", "loaderPath": "\\EFI\\BOOT\\BOOTX64.EFI"}]

        source_systemd_boot = source_mount / "EFI" / "systemd" / "systemd-bootx64.efi"
        if source_systemd_boot.is_file():
            target_systemd_dir = target_mount / "EFI" / "systemd"
            target_systemd_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            subprocess.run(["cp", "-a", str(source_systemd_boot), str(target_systemd_dir / "systemd-bootx64.efi")], check=True, timeout=60)
            systemd_boot_loader_path = "\\EFI\\systemd\\systemd-bootx64.efi"
            if new_esp:
                (target_mount / "EFI" / "BOOT").mkdir(mode=0o700, parents=True, exist_ok=True)
                subprocess.run(["cp", "-a", str(source_systemd_boot), str(target_mount / "EFI" / "BOOT" / "BOOTX64.EFI")], check=True, timeout=60)

            loader_dir = target_mount / "loader"
            entries_dir = loader_dir / "entries"
            entries_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            loader_conf = loader_dir / "loader.conf"
            existing_conf = loader_conf.read_text() if loader_conf.is_file() else ""
            if "timeout" not in existing_conf:
                with loader_conf.open("a") as handle:
                    handle.write("timeout 10\n")
            ensure_loader_editor_off(loader_conf)
            # The enroll entry next to our systemd-boot, never automatic; an older
            # coexist install's XBOOTLDR may hold loader/keys/auto with only our key.
            sb = secureboot_keys.refresh(target_mount, source_mount / "loader" / "keys" / secureboot_keys.ENROLL_NAME,
                                         extra_roots=[xbootldr_mount])
            LOG.info("secure boot enrollment files on the shared ESP: %s", sb)

            for index, entry in enumerate(foreign_entries):
                entry_file = entries_dir / f"coexist-other-os-{index}.conf"
                if entry_file.is_file():
                    continue
                # title must be a single line with no raw newlines --
                # labels from efibootmgr are already single-line by
                # construction, this just guards against a stray
                # embedded tab/newline turning into a malformed entry.
                title = " ".join(str(entry["label"]).split()) or "Other installed OS"
                # BLS paths use forward slashes; NVRAM device paths use
                # backslashes. Passing the latter through makes bootctl
                # report a nonexistent loader on the mounted ESP.
                loader = "/" + entry["loaderPath"].replace("\\", "/").lstrip("/")
                entry_file.write_text(f"title {title}\nefi {loader}\n")

        write_out_boot_files(target_mount)
        write_out_boot_files(xbootldr_mount)
    finally:
        subprocess.run(["umount", "-l", str(xbootldr_mount)], capture_output=True, timeout=15, check=False)
        try:
            xbootldr_mount.rmdir()
        except OSError:
            pass
        subprocess.run(["umount", "-l", str(target_mount)], capture_output=True, timeout=15, check=False)
        try:
            target_mount.rmdir()
        except OSError:
            pass
        # Never unmount or remove the source mount if it's the live
        # system's own pre-existing mount (e.g. /boot) -- only clean up
        # the temporary mountpoint this function created itself.
        if not already_mounted_at:
            subprocess.run(["umount", "-l", str(source_mount)], capture_output=True, timeout=15, check=False)
            try:
                source_mount.rmdir()
            except OSError:
                pass
    return {"ukiNames": copied_uki_names, "systemdBootLoaderPath": systemd_boot_loader_path}


# Every UKI name AppMageOS puts in /EFI/Linux: the medium's own (appmageos-<...>.efi) and the
# update engine's (appmageos_<version>.efi), with or without a boot counter.
_APPMAGEOS_UKI_NAME = re.compile(r"^appmageos[-_].*\.efi$", re.IGNORECASE)


def refresh_boot_images(source_esp, target_esp):
    """Replaces the AppMageOS UKIs in TARGET_ESP/EFI/Linux with the ones in SOURCE_ESP (both
    mounted directories), and the systemd-boot binaries the medium carries. Every old UKI goes
    first: it boots a root that no longer exists (a stale version would even sort first), and
    its space is what the new one needs on an ESP the size of the medium's. Refuses before
    removing anything when the medium has no UKI. Returns the copied UKI names."""
    source_linux = pathlib.Path(source_esp) / "EFI" / "Linux"
    new = sorted(p for p in source_linux.glob("*.efi") if _APPMAGEOS_UKI_NAME.match(p.name)) if source_linux.is_dir() else []
    if not new:
        raise InstallerError("SOURCE_NOT_READY", "The boot medium has no AppMageOS boot image.")
    target_linux = pathlib.Path(target_esp) / "EFI" / "Linux"
    target_linux.mkdir(mode=0o700, parents=True, exist_ok=True)
    for old in target_linux.iterdir():
        if old.is_file() and _APPMAGEOS_UKI_NAME.match(old.name):
            old.unlink()
    for uki in new:
        shutil.copyfile(uki, target_linux / uki.name)
    for loader in (("EFI", "systemd", "systemd-bootx64.efi"), ("EFI", "BOOT", "BOOTX64.EFI")):
        source_loader = pathlib.Path(source_esp).joinpath(*loader)
        if source_loader.is_file():
            target_loader = pathlib.Path(target_esp).joinpath(*loader)
            target_loader.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            shutil.copyfile(source_loader, target_loader)
    # Secure Boot enrollment files: an ESP from an older medium may carry
    # loader/keys/auto with only our key (enrolling it removes Microsoft's). Replace it with the
    # medium's AppMageOS folder and `secure-boot-enroll manual`.
    sb = secureboot_keys.refresh(target_esp, pathlib.Path(source_esp) / "loader" / "keys" / secureboot_keys.ENROLL_NAME)
    LOG.info("secure boot enrollment files on the refreshed ESP: %s", sb)
    return [uki.name for uki in new]


def replace_appmageos_boot_images(source_esp_device, target_esp_device):
    """Reinstall over an erase install (no XBOOTLDR, see erase_layout_boot_esp): the disk's own
    ESP is a copy of an earlier medium's, so its UKIs and boot loader are refreshed in place
    from this medium's ESP (refresh_boot_images). Nothing else on it changes; loader.conf and
    the NVRAM entry are then handled by register_installed_disk_boot_entry(), as after an
    erase install."""
    already_mounted_at = existing_mountpoint(source_esp_device)
    source_mount = pathlib.Path(already_mounted_at) if already_mounted_at else pathlib.Path(tempfile.mkdtemp(prefix="appmage-reinstall-esp-src-"))
    target_mount = pathlib.Path(tempfile.mkdtemp(prefix="appmage-reinstall-esp-dst-"))
    try:
        if not already_mounted_at:
            subprocess.run(["mount", "-o", "ro", str(source_esp_device), str(source_mount)], check=True, timeout=30)
        subprocess.run(["mount", str(target_esp_device), str(target_mount)], check=True, timeout=30)
        names = refresh_boot_images(source_mount, target_mount)
        write_out_boot_files(target_mount)
        return names
    finally:
        subprocess.run(["umount", "-l", str(target_mount)], capture_output=True, timeout=15, check=False)
        try:
            target_mount.rmdir()
        except OSError:
            pass
        if not already_mounted_at:
            subprocess.run(["umount", "-l", str(source_mount)], capture_output=True, timeout=15, check=False)
            try:
                source_mount.rmdir()
            except OSError:
                pass


def register_efi_boot_entry(disk_path, esp_partition_device, loader_path, label="AppMageOS"):
    """Writes a real UEFI firmware NVRAM boot entry for loader_path (an
    ESP-relative, backslash path). Copying a boot file onto the ESP is
    necessary but not sufficient -- firmware boot menus and other OSes'
    own bootloaders (GRUB for Ubuntu, Windows Boot Manager) don't scan
    the ESP for arbitrary .efi files; only an explicit NVRAM entry (what
    efibootmgr writes) makes a new file reachable at all. Confirmed
    empirically 2026-08-24: a coexist-install that only copied the UKI
    produced no new entry in the firmware boot menu at all.

    Called with the freshly-copied systemd-boot binary's path (see
    merge_appmageos_into_esp()), not the raw UKI directly, whenever one
    was copied -- a bare NVRAM entry pointing straight at the UKI boots
    with zero visible UI (confirmed live 2026-08-24: firmware just
    silently loads it instantly), which isn't what "coexist with
    another OS" means in practice. Going through systemd-boot instead
    gives a real, visible, GRUB-menu-equivalent OS picker.

    --create appends a new entry (never touches any existing OS's own
    entries or BootOrder position for them -- efibootmgr inserts the new
    entry and prepends it to BootOrder, leaving every other existing
    entry's own boot files and NVRAM data completely untouched). Loader
    path uses backslashes and is relative to the ESP root, per the UEFI
    spec -- efibootmgr requires this exact form, forward slashes are
    silently accepted by some firmware but not guaranteed portable.

    Use efibootmgr's standard abbreviated HD() path. It is a valid UEFI
    device path, not a truncated/corrupt full path; it successfully booted
    an Insyde-firmware laptop. Do not force a controller-specific full path on
    every machine based on one virtual-firmware experiment.
    """
    esp_partition_number = partition_number_from_device(esp_partition_device)
    esp_partuuid = _partition_partuuid(esp_partition_device)
    # An entry for this exact ESP partition and loader already exists (a
    # coexist install over an earlier one, or the boot-time reconcile got
    # there first): reuse it. efibootmgr --create never checks for one and
    # would add a duplicate.
    listing = _efibootmgr_listing()
    existing = matching_boot_entries(listing, label, esp_partuuid,
                                     esp_partition_number, loader_path)
    active = [number for number in existing if boot_entry_is_active(listing, number)]
    if existing and not active:
        # The firmware skips an entry it marked inactive, also when it is first in BootOrder.
        subprocess.run(["efibootmgr", "--quiet", "--bootnum", existing[0], "--active"], check=False, timeout=30)
        active = [existing[0]] if boot_entry_is_active(_efibootmgr_listing(), existing[0]) else []
    if not active:
        subprocess.run(
            ["efibootmgr", "--create",
             "--disk", str(disk_path),
             "--part", str(esp_partition_number),
             "--label", label,
             "--loader", loader_path],
            check=True, timeout=30,
        )
        listing = _efibootmgr_listing()
        existing = matching_boot_entries(listing, label, esp_partuuid,
                                         esp_partition_number, loader_path)
        active = [number for number in existing if boot_entry_is_active(listing, number)]
        if existing and not active:
            raise RuntimeError("The firmware keeps the AppMageOS boot entry inactive.")
    # `efibootmgr --create` is *documented* to prepend the new entry to
    # BootOrder, but on real firmware it does not always stick -- on
    # a test machine with Insyde firmware a clean install left the new
    # "AppMageOS" entry LAST, behind several generic firmware entries, so
    # the machine booted the removable-media fallback instead of us. Force
    # it first explicitly: read the entry number back and rewrite
    # BootOrder with ours at the front. Idempotent -- re-running just
    # reasserts the same order.
    _move_boot_entry_first(label, active[0] if active else None)
    # The NVRAM Timeout defaults to 0 on every OVMF/real-firmware image
    # confirmed so far -- with it at 0, firmware never shows its own
    # boot picker at all, it just silently loads BootOrder[0] instantly
    # every time. A correctly-registered entry alone is not the same as
    # a visible menu: without this, coexisting with another OS is
    # invisible in practice even though the entry genuinely works.
    # 10s matches common real-world dual-boot defaults (long enough to
    # notice and act on, short enough not to stall an unattended boot).
    # A --create call above already runs once per coexist-install and
    # is idempotent to repeat; setting Timeout is separately idempotent
    # too, so it's set unconditionally here rather than only on the
    # very first install.
    subprocess.run(["efibootmgr", "--timeout", "10"], check=True, timeout=30)


def _efibootmgr_listing():
    """`efibootmgr -v` text, or "" when it cannot be read."""
    result = subprocess.run(["efibootmgr", "-v"], capture_output=True, text=True, timeout=15, check=False)
    return result.stdout if result.returncode == 0 and isinstance(result.stdout, str) else ""


def _partition_partuuid(device):
    result = subprocess.run(["lsblk", "--noheadings", "--nodeps", "--output", "PARTUUID", str(device)],
                            capture_output=True, text=True, timeout=15, check=False)
    out = result.stdout if isinstance(result.stdout, str) else ""
    return out.strip().lower() if result.returncode == 0 else ""


def matching_boot_entries(listing, label, partuuid, part_number, loader_path):
    """Boot numbers (upper-case hex, listing order) of the entries called
    `label` whose device path is this ESP partition and loader. Accepts
    both ways efibootmgr prints the file node: "/File(\\EFI\\...)" before
    version 18 and "/\\EFI\\..." from 18 on (the form an Insyde laptop's efibootmgr prints).
    The same rule as appmage-efi-boot-reconcile's matching_entries."""
    if not listing or not partuuid:
        return []
    loader = str(loader_path).lower()
    disk_node = f"hd({part_number},gpt,{str(partuuid).lower()},"
    found = []
    for line in listing.splitlines():
        match = re.match(r"^Boot([0-9A-Fa-f]{4})\*?\s+" + re.escape(label) + r"\s+(.*)$", line)
        if not match:
            continue
        path = match.group(2).strip().lower()
        if disk_node not in path:
            continue
        if f"/file({loader})" in path or path.endswith(")/" + loader):
            found.append(match.group(1).upper())
    return found


def boot_entry_is_active(listing, number):
    """Whether the firmware may start entry `number`: efibootmgr prints a "*" right after its number."""
    return re.search(rf"^Boot{number}\*", listing, re.MULTILINE | re.IGNORECASE) is not None


def _move_boot_entry_first(label, number=None):
    """Rewrite BootOrder so NVRAM entry `number` (else the last-listed entry
    with this label) is first. No-op if it's already first or can't be
    found."""
    result = subprocess.run(["efibootmgr"], capture_output=True, text=True, timeout=15, check=False)
    if result.returncode != 0:
        return
    ours = []
    order = []
    for line in result.stdout.splitlines():
        match = re.match(r"^Boot([0-9A-Fa-f]{4})\*?\s+" + re.escape(label) + r"(\s|$)", line)
        if match:
            ours.append(match.group(1).upper())
        order_match = re.match(r"^BootOrder:\s*(.*)$", line)
        if order_match:
            order = [n.strip().upper() for n in order_match.group(1).split(",") if n.strip()]
    if not ours or not order:
        return
    target = number.upper() if number and number.upper() in ours else ours[-1]
    if order[0] == target:
        return
    new_order = [target] + [n for n in order if n != target]
    subprocess.run(["efibootmgr", "-o", ",".join(new_order)], check=False, timeout=15)


def prune_removable_media_boot_entries(source_disk_devices):
    """After an install, drop any transient 'UEFI: <USB stick>' /
    removable-media NVRAM entry that points at the install source -- left
    in place it lets a still-inserted installer stick re-boot the
    installer. Matched conservatively: the entry text mentions
    USB/removable AND references one of the source disks' partitions.
    Never touches the freshly registered AppMageOS entry or any other
    installed OS's entry."""
    result = subprocess.run(["efibootmgr", "-v"], capture_output=True, text=True, timeout=15, check=False)
    if result.returncode != 0:
        return
    source_names = {os.path.basename(str(d)) for d in source_disk_devices if d}
    for line in result.stdout.splitlines():
        match = re.match(r"^Boot([0-9A-Fa-f]{4})\*?\s+(.*)$", line)
        if not match:
            continue
        num, rest = match.group(1), match.group(2)
        low = rest.lower()
        if "appmageos" in low:
            continue
        looks_removable = ("usb" in low) or low.startswith("uefi:") or ("removable" in low)
        touches_source = any(name and name in rest for name in source_names)
        if looks_removable and touches_source:
            subprocess.run(["efibootmgr", "--bootnum", num, "--delete-bootnum"], check=False, timeout=15)


def ensure_loader_editor_off(loader_conf):
    """An installed system's systemd-boot never lets the menu edit the kernel
    command line (disk-encryption-and-home-storage.md §5.3: with Secure Boot off an edited cmdline,
    rd.break or init=, would otherwise reach the system; PCR 12 binding makes
    the drive ask for its recovery key then, and this closes the door). The
    live medium keeps its editor for debugging."""
    loader_conf = pathlib.Path(loader_conf)
    conf = loader_conf.read_text() if loader_conf.is_file() else ""
    lines = [line for line in conf.splitlines() if not re.match(r"^\s*editor(\s|$)", line)]
    lines.append("editor no")
    loader_conf.write_text("\n".join(lines) + "\n")


def register_installed_disk_boot_entry(disk_path):
    """Whole-disk (erase) install case: the cloned target already carries
    a complete systemd-boot + UKI setup on its own ESP (it's a byte copy
    of the live medium's). All that's missing is a real, first-in-
    BootOrder NVRAM entry -- without one the machine depends on the
    firmware falling through to \\EFI\\BOOT\\BOOTX64.EFI, which is not
    guaranteed and left a test machine unbootable. Finds the ESP on
    the freshly written disk, dedupes any stale AppMageOS entry, registers
    a fresh one pointing at the copied systemd-boot binary, and makes sure
    loader.conf has a real timeout + `default @saved`."""
    listing = subprocess.run(
        ["lsblk", "--json", "--output", "PATH,TYPE,PARTTYPE", str(disk_path)],
        capture_output=True, text=True, check=True, timeout=15,
    )
    esp_device = next(
        (dev["path"] for dev in _flatten_blockdevices(json.loads(listing.stdout).get("blockdevices"))
         if dev.get("type") == "part" and str(dev.get("parttype") or "").lower() == _ESP_PARTTYPE),
        None,
    )
    if not esp_device:
        raise RuntimeError("No ESP found on the freshly installed disk -- cannot register a boot entry.")

    esp_mount = pathlib.Path(tempfile.mkdtemp(prefix="appmage-erase-esp-"))
    try:
        subprocess.run(["mount", str(esp_device), str(esp_mount)], check=True, timeout=30)
        loader_path = "\\EFI\\systemd\\systemd-bootx64.efi"
        if not (esp_mount / "EFI" / "systemd" / "systemd-bootx64.efi").is_file():
            # Fall back to the removable-media loader the image always ships.
            loader_path = "\\EFI\\BOOT\\BOOTX64.EFI"
        loader_dir = esp_mount / "loader"
        loader_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        loader_conf = loader_dir / "loader.conf"
        conf = loader_conf.read_text() if loader_conf.is_file() else ""
        additions = ""
        if "timeout" not in conf:
            additions += "timeout 5\n"
        if "default" not in conf:
            additions += "default @saved\n"
        if additions:
            with loader_conf.open("a") as handle:
                handle.write(additions)
        ensure_loader_editor_off(loader_conf)
        write_out_boot_files(esp_mount)
    finally:
        subprocess.run(["umount", "-l", str(esp_mount)], capture_output=True, timeout=15, check=False)
        try:
            esp_mount.rmdir()
        except OSError:
            pass

    remove_appmageos_boot_entries()
    register_efi_boot_entry(disk_path, esp_device, loader_path, label="AppMageOS")


def remove_appmageos_boot_entries():
    """Deletes every existing NVRAM entry labeled exactly "AppMageOS"
    before a reinstall re-registers a fresh one -- without this, each
    reinstall would leave the previous run's now-orphaned entry behind
    (register_efi_boot_entry() only ever appends, it never replaces),
    accumulating duplicate "AppMageOS" boot menu items across repeated
    reinstalls. Best-effort: a firmware that already dropped the entry
    on its own (the exact failure this reinstall may be recovering from)
    just means there's nothing to remove here, not an error.
    """
    result = subprocess.run(["efibootmgr"], capture_output=True, text=True, timeout=15, check=False)
    if result.returncode != 0:
        return
    for line in result.stdout.splitlines():
        match = re.match(_APPMAGEOS_BOOT_ENTRY_PATTERN, line)
        if match:
            subprocess.run(["efibootmgr", "--bootnum", match.group(1), "--delete-bootnum"], check=False, timeout=15)


def find_existing_appmageos_partitions(children):
    """Finds this disk's own previously-installed AppMageOS root/var/
    xbootldr partitions by GPT partition name -- the names this installer
    itself assigns at create time (see execute_coexist_install/
    execute_erase_install's own sgdisk -c calls), not a filesystem-content
    guess. Returns None unless the full expected set of three is present
    -- a partial/foreign match (e.g. just something happening to be named
    "var") is deliberately not treated as "AppMageOS already here"; safer
    to require all three named partitions to agree before offering to
    overwrite them.

    root matches EITHER the pre-A/B literal "root-x86-64" name (an
    already-installed machine from before the A/B root slots) or the new
    version-carrying "AppMageOS_<version>" name (current_appmageos_root_
    label()) -- both are real, valid, previously-self-assigned root
    partitions, just from different points in this installer's own
    history; a reinstall onto either must still be recognized as one.
    root-b (present only on installs made after the A/B root slots) is
    reported when found but, unlike the other three, is NOT required --
    an older install correctly has none yet.

    An erase install makes no xbootldr (its UKI stays on its own ESP).
    Its disk is recognised by erase_layout_boot_esp() instead, and the
    result then carries "esp" (the boot partition) and no "xbootldr".
    """
    by_label = {}
    root_label = None
    for child in children or []:
        if child.get("type") != "part":
            continue
        label = str(child.get("partlabel") or "")
        ptype = str(child.get("parttype") or "").lower()
        if label in ("var", "xbootldr"):
            by_label[label] = child.get("path")
        elif ptype == _ROOT_VERITY_PARTTYPE:
            # Two verity partitions can exist: the active one
            # (version- or "root-x86-64-verity"-named) and the reserved
            # slot-B one ("_empty").
            if label == "_empty":
                by_label["root-b-verity"] = child.get("path")
            else:
                by_label["root-verity"] = child.get("path")
        elif label == "_empty" and ptype == _ROOT_PARTTYPE:
            by_label["_empty"] = child.get("path")
        elif _ROOT_LABEL_PATTERN.match(label):
            root_label = label
            by_label["root-x86-64"] = child.get("path")
    if "_empty" in by_label:
        by_label["root-b"] = by_label.pop("_empty")
    if root_label and all(key in by_label for key in ("root-x86-64", "var", "xbootldr")):
        return by_label
    esp = erase_layout_boot_esp(children, by_label) if root_label else None
    if esp:
        by_label["esp"] = esp
        return by_label
    return None


# The partition types an erase install's own GPT holds (erase_layout()), and nothing else.
_ERASE_LAYOUT_PARTTYPES = frozenset((_ESP_PARTTYPE, _ROOT_PARTTYPE, _ROOT_VERITY_PARTTYPE, _VAR_PARTTYPE))


def erase_layout_boot_esp(children, found):
    """The ESP of a disk an erase install laid out, or None (installer spec, "Reinstall over
    an erase install"). An erase install owns the whole disk and makes no XBOOTLDR: its UKI
    stays on its own ESP, a copy of the medium's (execute_erase_install), which is also where
    the update engine writes UKIs when a disk has no XBOOTLDR (system_update.py _boot_dir).
    Recognised only when every partition on the disk is one an erase install creates (one
    ESP, root and verity slots, one var) and the named root and var carry their own GPT
    types, so the ESP holds nothing but ours and a foreign disk that happens to use the same
    names is never taken for AppMageOS."""
    parts = [child for child in children or [] if child.get("type") == "part"]
    types = [str(child.get("parttype") or "").lower() for child in parts]
    if not parts or any(ptype not in _ERASE_LAYOUT_PARTTYPES for ptype in types):
        return None
    if types.count(_ESP_PARTTYPE) != 1 or types.count(_VAR_PARTTYPE) != 1:
        return None
    by_path = {child.get("path"): str(child.get("parttype") or "").lower() for child in parts}
    if by_path.get(found.get("root-x86-64")) != _ROOT_PARTTYPE or by_path.get(found.get("var")) != _VAR_PARTTYPE:
        return None
    return next(child.get("path") for child in parts if str(child.get("parttype") or "").lower() == _ESP_PARTTYPE)


def expected_root_partuuid():
    """The PARTUUID the running image's UKI cmdline pins `root=` to, if
    any. Dev images use `root=PARTUUID=<fixed>` (no roothash to select a
    slot by); release images use a signed `roothash=` and this returns
    None. A coexist / reinstall creates a FRESH root partition, so on a
    dev image it must be given exactly this GUID or the UKI it copies in
    won't find root and the installed system drops to emergency mode
    (found via the coexist e2e)."""
    try:
        cmdline = pathlib.Path("/proc/cmdline").read_text()
    except OSError:
        return None
    match = re.search(r"(?:^|\s)root=PARTUUID=([0-9A-Fa-f-]{36})", cmdline)
    return match.group(1) if match else None


def _flatten_blockdevices(blockdevices):
    """Yield every entry in an `lsblk --json` result, whether it came back
    flat (a scoped `lsblk <disk>` on some versions -- see the erase-var
    lookup's own note) or nested under "children"."""
    for entry in blockdevices or []:
        yield entry
        yield from _flatten_blockdevices(entry.get("children"))


def partition_number_from_device(device_path):
    match = re.search(r"(\d+)$", str(device_path))
    if not match:
        raise RuntimeError(f"Could not determine partition number from {device_path}.")
    return int(match.group(1))


def sgdisk_partition_info(disk_path, number):
    result = subprocess.run(
        ["sgdisk", "-i", str(number), str(disk_path)],
        capture_output=True, text=True, check=True, timeout=15,
    )
    info = {}
    for line in result.stdout.splitlines():
        if line.startswith("First sector:"):
            info["first_sector"] = int(line.split(":", 1)[1].strip().split()[0])
        elif line.startswith("Last sector:"):
            info["last_sector"] = int(line.split(":", 1)[1].strip().split()[0])
        elif line.startswith("Attribute flags:"):
            info["attributes"] = int(line.split(":", 1)[1].strip(), 16)
        elif line.startswith("Partition unique GUID:"):
            # NOT "Partition GUID code:" -- that's the partition TYPE GUID
            # (e.g. "Microsoft basic data"), a completely different field.
            # This is the per-partition UNIQUE identifier that Windows'
            # own Boot Manager (BCD) keys its device references against --
            # see resize_gpt_partition()'s own comment for why losing this
            # breaks Windows while leaving its files completely untouched.
            info["unique_guid"] = line.split(":", 1)[1].strip().split()[0]
        elif line.startswith("Partition GUID code:"):
            info["parttype"] = line.split(":", 1)[1].strip().split()[0].lower()
        elif line.startswith("Partition name:"):
            match = re.search(r"'(.*)'", line)
            info["name"] = match.group(1) if match else ""
    if not {"first_sector", "last_sector", "parttype", "unique_guid", "attributes"}.issubset(info):
        raise RuntimeError(f"Could not read partition {number} on {disk_path} for shrinking.")
    return info


def resize_gpt_partition(disk_path, device_path, new_size_bytes):
    """Shrinks a GPT partition entry to match an already-shrunk
    filesystem, freeing the space after it (wherever it falls -- start of
    a trailing gap, or a gap before a following partition like Windows
    Recovery -- either way the disk's actual filesystem data below
    new_size_bytes was already safely relocated by the filesystem-level
    shrink above). sgdisk has no in-place "resize" primitive, so this
    deletes and recreates the entry at the same start sector with the
    same type/name, only the end sector moves -- safe because the
    filesystem shrink above already guarantees nothing lives past the
    new end sector before this runs."""
    number = partition_number_from_device(device_path)
    info = sgdisk_partition_info(disk_path, number)
    sector = logical_sector(disk_path)
    new_sectors = new_size_bytes // sector
    end_sector = info["first_sector"] + new_sectors - 1
    if new_size_bytes <= 0 or new_size_bytes % sector or end_sector > info["last_sector"]:
        raise RuntimeError("Invalid partition shrink size; refusing to change the partition table.")
    # A previous version of this ran `sgdisk -d` (delete) and the
    # recreating `sgdisk -n/-t/-c` as two SEPARATE subprocess calls --
    # non-atomic: anything going wrong between them (or during the second
    # write) left the partition permanently deleted with nothing to
    # restore it. Confirmed live 2026-09-06: hit exactly this on a real
    # disk whose GPT already had an unrelated, pre-existing backup-header
    # inconsistency (not caused by us -- ntfsresize doesn't touch
    # partition tables at all, it only reported the mismatch as a courtesy
    # while resizing the filesystem); that pre-existing condition made the
    # second write behave unpredictably, and the non-atomic split turned
    # a recoverable warning into an actually-missing partition. sgdisk
    # stages every -d/-n/-t/-c on its command line in memory and commits
    # them in ONE final write, so combining both into a single invocation
    # avoids a separately committed deletion. GPT writes are still not a
    # power-failure-atomic transaction; verify the resulting metadata below.
    # The whole table as it was, to put back if anything goes wrong. The copy stays when that fails too.
    folder = tempfile.mkdtemp(prefix="appmage-table-")
    backup = f"{folder}/table"
    subprocess.run(["sgdisk", f"--backup={backup}", str(disk_path)], check=True, capture_output=True, timeout=30)
    write_smaller_entry(disk_path, number, info, end_sector, backup)
    shutil.rmtree(folder, ignore_errors=True)
    reread_partition_table(disk_path)
    subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)


def write_smaller_entry(disk_path, number, info, end_sector, backup):
    """Replaces the entry in one write and reads it back. Whatever goes wrong, the table in BACKUP is put back."""
    try:
        subprocess.run(
            ["sgdisk", "-a1",   # the start stays where it is, also on a drive that isn't aligned
             f"-d{number}",
             f"-n{number}:{info['first_sector']}:{end_sector}",
             f"-t{number}:{info['parttype']}",
             f"-c{number}:{info.get('name', '')}",
             # Preserve the original unique partition GUID across the
             # delete+recreate. Without this, sgdisk assigns a fresh random
             # GUID to the recreated entry -- and Windows Boot Manager's BCD
             # store references its OS partition BY that unique GUID, not by
             # position or label, so a silently-changed GUID breaks Windows
             # boot entirely while leaving every file on the partition intact.
             # Confirmed via real-world reports + gdisk's own expert menu
             # having a dedicated "restore partition GUID" command for exactly
             # this reason.
             f"-u{number}:{info['unique_guid']}",
             f"-A{number}:=:0x{info['attributes']:016x}",
             str(disk_path)],
            check=True,
        )
        if sgdisk_partition_info(disk_path, number) != {**info, "last_sector": end_sector}:
            raise RuntimeError("Partition metadata changed unexpectedly during shrinking.")
    except Exception as error:
        try:
            subprocess.run(["sgdisk", f"--load-backup={backup}", str(disk_path)], check=True, capture_output=True)
        except Exception as second:
            raise RuntimeError(f"{error} The old partition table could not be put back ({second}); its copy is in {backup}.") from error
        raise RuntimeError(f"{error} The old partition table was put back before creating or writing AppMageOS partitions.") from error


def copy_wifi_credentials(target_root):
    """Carries a WiFi network configured during the live session over
    into the freshly created system, so it doesn't need re-entering
    after reboot. iwd (this OS's network backend -- see mkosi.conf)
    stores one plaintext-config file per known network at exactly
    /var/lib/iwd/<name>.{open,psk,8021x} on every boot, live or
    installed -- copying that directory verbatim into the new var
    partition is the correct persistence mechanism, not a new format.
    Best-effort and silent on absence: a live session may have no saved
    networks at all (Ethernet-only), which is not an error. Only called
    for install paths that build a brand-new var partition from scratch
    (coexist-install, erase-install) -- the portable-persist path already
    carries this over for free, since it rsyncs the live session's whole
    /var (including /var/lib/iwd) onto the backing partition unchanged.
    """
    source = IWD_CREDENTIALS_DIR
    if not source.is_dir():
        return
    target = pathlib.Path(target_root) / "lib/iwd"
    for entry in source.iterdir():
        if entry.is_file() and entry.suffix in (".psk", ".open", ".8021x"):
            # iwd.service: StateDirectory=iwd, StateDirectoryMode=0700. systemd does not
            # change the mode of a directory that already exists, so it is set here.
            appmage_modes.folder(target.parent, 0o755)
            appmage_modes.folder(target, 0o700)
            shutil.copy2(entry, target / entry.name)
            os.chmod(target / entry.name, 0o600)


EXECUTION_PROGRESS_PATH = pathlib.Path("/run/appmage/install-progress.json")


def write_execution_progress(step_index, step_total, label, percent=None, complete=False, success=None, error=None, result=None,
                             activity=None, moved_at=None):
    """A real, single blocking D-Bus call (ExecutePlan) has no built-in
    way to report progress back to the caller mid-flight -- this writes
    the current step to a tmpfs file that GetExecutionProgress() (a
    separate, fast, non-blocking D-Bus call) can be polled for from the
    UI while ExecutePlan is still running. Best-effort: a failure to
    write progress must never abort the actual install.

    complete/success/error/result: a *successful* coexist-install ends
    by disabling and stopping this very service as its own last action
    -- confirmed live, this kills the Python process before it can ever
    return up to _run_coexist_execution's wrapper to update
    self.execution_state, and systemd's Restart=on-failure immediately
    starts a brand-new process with that in-memory state reset to
    "not complete", which then answers every future poll with
    "not complete" forever. The terminal state has to be written here,
    to the same durable file, *before* the self-disable call --
    GetExecutionProgress() below reads it back regardless of which
    process instance is actually running by the time a poll arrives.
    """
    try:
        EXECUTION_PROGRESS_PATH.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        payload = {
            "stepIndex": step_index, "stepTotal": step_total, "label": label, "percent": percent,
            "complete": complete, "success": success, "error": error, "result": result,
        }
        if activity is not None:
            payload.update(activity=activity, movedAt=moved_at)
        tmp_path = EXECUTION_PROGRESS_PATH.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(payload))
        tmp_path.replace(EXECUTION_PROGRESS_PATH)
    except OSError:
        pass


def new_progress():
    """This run's progress (appmage_install_progress.py): "Preparing" until plan() names the phases
    and their bytes. `percent` in the file is the one overall number, for every install path."""
    progress = InstallProgress(lambda p: write_execution_progress(
        p["stepIndex"], p["stepTotal"], p["label"], percent=p["percent"], complete=p["complete"], success=p["success"],
        error=p["error"], result=p["result"], activity=p["activity"], moved_at=p["movedAt"]))
    progress.prepare("Preparing")
    return progress


def device_name(path):
    """The kernel's name of a disk, partition or mapper device, as /proc/diskstats lists it."""
    return os.path.basename(os.path.realpath(str(path)))


@contextlib.contextmanager
def measured(progress, phase, device, expected):
    """PHASE of PROGRESS for the blocking work in the body: it follows what DEVICE has really taken
    of EXPECTED bytes. The body ends with the bytes on the drive (flush_filesystem, or an unmount)."""
    progress.start(phase)
    meter = WriteMeter(device_name(device), expected)
    stop = threading.Event()

    def follow():
        while not stop.wait(0.5):
            fraction = meter.fraction()
            if fraction:
                progress.update(fraction, WRITING if fraction < 1 else FLUSHING)

    follower = threading.Thread(target=follow, name="install-progress", daemon=True)
    follower.start()
    try:
        yield
    finally:
        stop.set()
        follower.join(timeout=5)
    progress.done()


def carried_bytes(plan):
    return int((plan.get("_carry") or {}).get("bytes") or 0)


def boot_files_bytes(esp_partition):
    """What the boot step copies at most: the used part of the medium's ESP."""
    return vfat_used_bytes(esp_partition, 160 * MIB) if esp_partition else SMALL_WORK


# A shrink's work can't be known beforehand (it moves whatever lies past the new end): a fixed share.
SHRINK_WORK = 1024 * MIB


def system_copy_phases(source):
    """The root copy and its dm-verity tree, as the coexist and reinstall paths write them."""
    verity = source.get("verity")
    return [Phase("copy-root", "Copying system files", source["rootBytes"]),
            *([Phase("copy-verity", "Copying system files", verity["verityBytes"])] if verity else [])]


def storage_phases(protected, var_bytes=0):
    """The var file system: filled through encryption (systemd-repart), or just made."""
    return [Phase("protect", PROTECT_STEP_LABEL, var_bytes + SMALL_WORK) if protected
            else Phase("storage", "Setting up storage", SMALL_WORK)]


def closing_phases(plan, boot_bytes=0):
    """The end every disk install shares: account and carried files, boot files, the last flush."""
    return [Phase("setup", "Finishing setup", carried_bytes(plan) + SMALL_WORK),
            Phase("boot", "Configuring boot menu", boot_bytes + SMALL_WORK),
            Phase("flush", "Finishing installation", SMALL_WORK)]


def flush_filesystem(mountpoint):
    """Write everything of this file system to its drive, however slow the drive is, so the
    unmount after it has nothing left to wait for."""
    subprocess.run(["sync", "-f", str(mountpoint)], check=True, timeout=1800)


def flush_target(progress, disk_path):
    """Everything is on the drive itself before the install says it is done."""
    progress.start("flush", FLUSHING)
    subprocess.run(["sync", str(disk_path)], check=True, timeout=1800)   # fsync on the disk: its own cache too
    progress.done()


def clear_execution_progress():
    EXECUTION_PROGRESS_PATH.unlink(missing_ok=True)


def read_execution_progress():
    try:
        return json.loads(EXECUTION_PROGRESS_PATH.read_text())
    except (OSError, ValueError, json.JSONDecodeError):
        return None


# Filesystems that never read their free space: a block the source holds as
# zeros may be skipped (left as whatever the target held) without changing
# what the filesystem reads. Never true for an EROFS root, its dm-verity hash
# tree or ext4: verity hashes every data block, so a skipped zero block that
# still holds an old install's bytes fails verification; ext4 trusts zeroed
# inode tables and journal blocks. See image-size-and-partition-layout.md §5.1.
SPARSE_SAFE_FSTYPES = ("vfat", "btrfs")


def vfat_used_bytes(device_path, partition_bytes):
    """Bytes from the start of a FAT16/FAT32 filesystem up to the end of its
    last allocated cluster: boot sector, FATs, root directory and every used
    cluster. A FAT filesystem never reads a free cluster, so copying only this
    much is a complete copy. Returns partition_bytes when the superblock is
    not a FAT16/FAT32 one we can read (FAT12 or damage): copy it all."""
    try:
        with open(device_path, "rb") as handle:
            boot = handle.read(512)
            if len(boot) < 512 or boot[510:512] != b"\x55\xaa":
                return partition_bytes
            bytes_per_sector = int.from_bytes(boot[11:13], "little")
            sectors_per_cluster = boot[13]
            reserved = int.from_bytes(boot[14:16], "little")
            fat_count = boot[16]
            root_entries = int.from_bytes(boot[17:19], "little")
            total = int.from_bytes(boot[19:21], "little") or int.from_bytes(boot[32:36], "little")
            fat_sectors = int.from_bytes(boot[22:24], "little") or int.from_bytes(boot[36:40], "little")
            if (bytes_per_sector not in (512, 1024, 2048, 4096) or not sectors_per_cluster
                    or not reserved or not fat_count or not fat_sectors or not total):
                return partition_bytes
            root_dir_sectors = (root_entries * 32 + bytes_per_sector - 1) // bytes_per_sector
            first_data = reserved + fat_count * fat_sectors + root_dir_sectors
            clusters = (total - first_data) // sectors_per_cluster
            if clusters < 4085:
                return partition_bytes
            entry = 2 if clusters < 65525 else 4
            handle.seek(reserved * bytes_per_sector)
            fat = handle.read(fat_sectors * bytes_per_sector)
    except OSError:
        return partition_bytes
    mask = 0xFFFF if entry == 2 else 0x0FFFFFFF
    last = None
    for index in range(min(clusters + 1, len(fat) // entry - 1), 1, -1):
        if int.from_bytes(fat[index * entry:(index + 1) * entry], "little") & mask:
            last = index
            break
    used_sectors = first_data + ((last - 1) * sectors_per_cluster if last else 0)
    return min(partition_bytes, used_sectors * bytes_per_sector)


def partition_copy(source_device, source_bytes, fstype):
    """(bytes to copy, sparse) for one live-medium partition. The medium's
    root and verity partitions are already exactly the payload
    (Minimize=best: the 0.2.0 root partition is 1,382,285 EROFS blocks =
    5,661,839,360 bytes, its partition size), so they are copied whole and
    densely. Only the FAT ESP is trimmed to its used clusters."""
    if fstype == "vfat":
        return vfat_used_bytes(source_device, source_bytes), True
    return source_bytes, fstype in SPARSE_SAFE_FSTYPES


def discard_supported(device_path):
    """True when the device advertises discard (TRIM/UNMAP/DSM). Most USB
    sticks, SD readers behind USB bridges and every spinning disk report 0
    here, and blkdiscard is not tried on them."""
    try:
        out = subprocess.run(["lsblk", "-bdno", "DISC-MAX", device_path],
                             capture_output=True, text=True, timeout=10, check=False).stdout.strip()
        return int(out or 0) > 0
    except (ValueError, subprocess.TimeoutExpired, OSError):
        return False


def discard_new_partitions(device_paths):
    """Tell the drive that the old contents of partitions this installer has
    just created are garbage (blkdiscard), so an SSD/NVMe does not keep the
    previous system's blocks alive in the unused part of a 12 GiB slot.
    Never needed for correctness: nothing here relies on discarded blocks
    reading back as zeros (they need not). Skipped where unsupported, and a
    failure or timeout only logs. Only ever called with partitions created in
    this same run -- never a kept var."""
    for device in device_paths:
        if not device or not discard_supported(device):
            continue
        try:
            # foreign-fs: only partitions this run has just made (discard_new_partitions)
            result = subprocess.run(["blkdiscard", "-f", device], capture_output=True, text=True,
                                    timeout=300, check=False)
            if result.returncode:
                print(f"install: blkdiscard {device} failed: {(result.stderr or '').strip()}",
                      file=sys.stderr, flush=True)
        except subprocess.TimeoutExpired:
            print(f"install: blkdiscard {device} timed out; continuing", file=sys.stderr, flush=True)


# A copy whose drive takes nothing at all for this long has failed (a pulled or dying drive).
COPY_STALL_DEADLINE_S = 1800


def dd_with_progress(source_device, target_device, total_bytes, progress, phase, sparse=False):
    """`dd if=... of=... bs=8M conv=fsync iflag=count_bytes count=total_bytes`
    (plus conv=sparse when asked) as PHASE of PROGRESS. The phase follows the
    bytes the target partition has taken (/proc/diskstats), not the bytes dd
    has handed to the page cache, so it does not run ahead and then stand
    still while conv=fsync writes the rest out. dd's own count (`status=
    progress`) only tells copying from flushing, and is the measure, short of
    the flush, on a device whose writes the kernel doesn't count.

    Exactly total_bytes are read from the source -- the live partition's
    payload, never a target slot's size: a 12 GiB slot is neither read nor
    written past the payload.

    sparse (default off): skip writing all-zero 8 MiB blocks. The skipped
    region keeps whatever the target disk held before -- an old system's
    bytes on a reinstall or a reused disk. Only pass it for a filesystem in
    SPARSE_SAFE_FSTYPES (see partition_copy()). It used to be on for every
    copy, including the verity-sealed root, where a skipped block over stale
    bytes fails dm-verity.
    """
    progress.start(phase, WRITING)
    # Regression, confirmed live 2026-08-20: no count= meant dd always
    # read until EOF of the whole source device, ignoring total_bytes
    # entirely -- total_bytes only ever fed the percent-complete MATH,
    # never actually limited what got copied. For a partition-to-
    # partition coexist copy this was harmless (both ends are already
    # exactly the real size). For erase-install's whole-disk clone from
    # a source whose declared capacity exceeds disk_used_bytes()'s real
    # content estimate, this made percent cap out early (a smaller
    # total_bytes denominator) while dd kept silently copying the
    # source's full remaining declared capacity in the background --
    # visibly "stuck" at whatever percent it capped at, then jumping
    # straight to done once dd actually finished, and taking as long as
    # the ORIGINAL full-disk-clone bug this was meant to fix, since the
    # real copy was never actually shortened. iflag=count_bytes makes
    # count= mean real bytes (not bs=-sized blocks), so dd genuinely
    # stops at total_bytes instead of just being asked to.
    dd_args = ["dd", f"if={source_device}", f"of={target_device}", "bs=8M",
               "conv=fsync,sparse" if sparse else "conv=fsync", "status=progress"]
    if total_bytes > 0:
        dd_args += ["iflag=count_bytes", f"count={total_bytes}"]
    meter = WriteMeter(device_name(target_device), total_bytes)
    process = subprocess.Popen(dd_args, stderr=subprocess.PIPE, text=True)
    copied = [0]
    errors = []

    def read_count():
        for line in process.stderr:
            match = re.match(r"^(\d+)\s+bytes", line.strip())
            if match:
                copied[0] = int(match.group(1))
            elif line.strip():
                errors.append(line.strip())

    reader = threading.Thread(target=read_count, name="dd-count", daemon=True)
    reader.start()
    last, moved = None, time.monotonic()
    while True:
        try:
            returncode = process.wait(timeout=0.5)
            break
        except subprocess.TimeoutExpired:
            pass
        read = copied[0] / total_bytes if total_bytes > 0 else 0
        taken = meter.fraction()
        # Without write counts: dd's count, leaving the flush its own tenth.
        progress.update(taken if taken is not None else read * 0.9, FLUSHING if read >= 1 else WRITING)
        if (read, taken) != last:
            last, moved = (read, taken), time.monotonic()
        elif time.monotonic() - moved > COPY_STALL_DEADLINE_S:
            process.kill()
            raise subprocess.TimeoutExpired(dd_args, COPY_STALL_DEADLINE_S)
    reader.join(timeout=5)
    if returncode != 0:
        print(f"install: dd failed: {' '.join(errors)[-300:]}", file=sys.stderr, flush=True)
        raise subprocess.CalledProcessError(returncode, "dd")
    progress.done()


def live_boot_disk():
    """The whole block device the running live session actually booted
    from, i.e. source_disks()'s own root-filesystem lookup -- reused here
    rather than re-deriving it, since "what disk is the live install
    itself on" and "what disk must never be erase/coexist targeted" are
    exactly the same question asked from two different call sites."""
    sources = source_disks()
    return next(iter(sources), None)


def development_status():
    available = is_development()
    return {"available": available, "configured": is_installed()}


def development_config_path(relative_path):
    """Return a normal persistent path inside the writable development /etc."""
    return pathlib.Path("/etc") / relative_path


def disable_greetd_initial_session():
    """Persistently return a provisioned image to the greeter by removing initial_session."""
    source_path = pathlib.Path("/etc/greetd/config.toml")
    if not source_path.exists():
        return
    lines = source_path.read_text().splitlines()
    output = []
    skipping = False
    for line in lines:
        stripped = line.strip()
        if stripped == "[initial_session]":
            skipping = True
            continue
        if skipping and stripped.startswith("[") and stripped.endswith("]"):
            skipping = False
        if not skipping:
            output.append(line)
    new_content = "\n".join(output).rstrip() + "\n"
    
    tmp_etc = source_path.with_suffix(".tmp")
    tmp_etc.write_text(new_content)
    os.chmod(tmp_etc, 0o644)
    os.replace(tmp_etc, source_path)


def enable_development_desktop_session():
    """Ensure graphical-session.target wants the desktop shell for a dev account.

    appmage-desktop-shell.service ships with no [Install] section of its own
    -- normal/live accounts start it via wayfire.ini's own
    `shell = systemctl --user start appmage-desktop-shell.service` autostart
    line, not a Wants= symlink, so provisioning a dev account creates the
    symlink explicitly here instead. (The live-only installer used to also
    need disabling here via Conflicts=/its own Wants= symlink -- removed
    2026-08-18 along with appmage-live-installer.service: the installer is
    now a normal autostart app inside the desktop session, not a competing
    systemd unit, so there's nothing left to disable.)
    """
    wants = development_config_path("systemd/user/graphical-session.target.wants")
    wants.mkdir(mode=0o700, parents=True, exist_ok=True)
    # UMask=0077 on this service would otherwise leave these 0700 root-only,
    # which makes the user's own systemd --user instance (uid 961) unable to
    # even open the directory to discover Wants= symlinks at session start --
    # a silent "Permission denied, ignoring" with no auto-start and no error.
    for ancestor in (wants, wants.parent, wants.parent.parent):
        os.chmod(ancestor, 0o755)
    shell_link = wants / "appmage-desktop-shell.service"
    shell_link.unlink(missing_ok=True)
    shell_link.symlink_to("/usr/lib/systemd/user/appmage-desktop-shell.service")


# The live session's AppMage Account, carried into the first
# person's home (users.UserOperations.create writes it there, owned by them, 0600). The
# refresh token is a secret: it lives only in the in-memory plan ("_account", like "_password"),
# reaches appmage-userctl on stdin only, and is never logged, echoed in a reply or an error, or
# written to the provisioning directory. Its one file is the first person's carried-sign-in file
# inside their home (0600). That home is on the encrypted var when the drive is encrypted; on an
# unencrypted install (every portable USB, no TPM, opted out) it is in plain text on disk until the
# first login rotates it (coordinator decision 2026-12-17: kept for "fully connected"). The token
# itself is handed with a 24 h first-use window (the portal's carryUntil: unused for 24 h, the
# sign-in ends and the person signs in again), and the join consent it carries expires 24 h after
# it was given, at the portal and in Root1's approval.
ACCOUNT_TOKEN_PATTERN = re.compile(r"[A-Za-z0-9._~+/=-]{16,512}")
ACCOUNT_PORTAL_PATTERN = re.compile(r"https?://[^\s\x00-\x1f]{1,290}")


def carried_account(raw):
    """The profile's "appmageAccount", checked, or None: {"email", "name",
    "subscriptionId", "portalUrl"} plus "refreshToken" when the person chose
    "Keep me signed in". Without a token it only names the account, so the
    installed system can offer "Sign back in as ...". Never raises: a
    malformed entry is dropped (the install itself doesn't depend on it)."""
    try:
        entry = json.loads(str(raw)).get("appmageAccount")
    except (TypeError, ValueError, AttributeError):
        return None
    if not isinstance(entry, dict):
        return None

    def text(key, limit):
        return re.sub(r"[\x00-\x1f\x7f]", "", str(entry.get(key) or "")).strip()[:limit]

    account = {"email": text("email", 200), "name": text("name", 120), "subscriptionId": text("subscriptionId", 120)}
    portal = text("portalUrl", 300)
    account["portalUrl"] = portal if ACCOUNT_PORTAL_PATTERN.fullmatch(portal) else ""
    if not (account["email"] or account["name"]):
        return None
    token = entry.get("refreshToken")
    if isinstance(token, str) and ACCOUNT_TOKEN_PATTERN.fullmatch(token) and account["portalUrl"]:
        account["refreshToken"] = token
        # The person allowed "join the computer you install" when signing in:
        # the installed system joins at its first start (write_install_join_approval).
        if entry.get("joinAtInstall") is True:
            account["joinAtInstall"] = True
    return account


# Root1's one-time approval for that first join (machine_agent.INSTALL_JOIN_APPROVAL, read by the
# root D-Bus server only, and only for its RemoteAgentEnrollInstall verb): the administrator this
# install creates already approved joining the account on the installer's Review, so the first
# login's join needs no second password prompt. Root-owned, 0600, on the target's var; it names
# the first person's uid and the carried account (subscriptionId, portal), holds no secret, and
# Root1 accepts it for 24 hours and spends it on the first attempt.
INSTALL_JOIN_APPROVAL_RELATIVE = "lib/appmage/install-join-approval.json"


def write_install_join_approval(var_mount, account, uid):
    """For a carried sign-in with joinAtInstall: the approval Root1 checks
    on the first enrolment from that uid's session. Removed when there is
    none (an earlier attempt on the same var). Never raises: without it the
    first login asks an administrator instead (Settings), never a failed install."""
    target = pathlib.Path(var_mount) / INSTALL_JOIN_APPROVAL_RELATIVE
    try:
        if not (isinstance(account, dict) and account.get("joinAtInstall") is True and account.get("refreshToken")
                and account.get("subscriptionId") and account.get("portalUrl")):
            target.unlink(missing_ok=True)
            return False
        appmage_modes.folder(target.parent, 0o755)
        fd, temporary = tempfile.mkstemp(prefix=".install-join-approval.", dir=target.parent)
        try:
            with os.fdopen(fd, "w") as handle:
                json.dump({"schemaVersion": 2, "uid": int(uid), "createdAt": int(time.time()),
                           "subscriptionId": str(account["subscriptionId"]), "portalUrl": str(account["portalUrl"]).rstrip("/")}, handle)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.chown(temporary, 0, 0)
            os.chmod(temporary, 0o600)
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return True
    except (OSError, ValueError, TypeError) as error:
        disk_protection.log_failure("writing the first join's approval", error)
        return False


# Installer step "What comes with you": the folders saved while trying AppMageOS and the portable
# settings, written into the first person's home with the AppMage Account file
# (users.carry_over_skeleton). The source is always the live home of the user that made the plan,
# never a path from the caller. CARRY_FILES_MAX_BYTES mirrors the installer page's own limit
# (InstallerService CARRY_FILES_MAX_BYTES); the plan also needs the files to fit half the new home.
CARRY_FOLDERS = ("Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos")
CARRY_FILES_MAX_BYTES = 8 * 1024 ** 3
CARRY_HOME_SHARE = 0.5
CARRIED_SETTINGS_MAX_BYTES = 256 * 1024
CARRY_WALK_MAX_ENTRIES = 500_000


def live_home_source(uid):
    """The live home of UID as this service sees it. /home is a bind of /var/home and this
    service has ProtectHome=yes, so the home is read under /var/home: homed's directory storage
    keeps it in <user>.homedir (mounted at /home/<user> only in other namespaces); a classic home
    is /var/home/<user>. None when there is none."""
    try:
        entry = pwd.getpwuid(int(uid))
    except (KeyError, TypeError, ValueError):
        return None
    home = pathlib.PurePosixPath(entry.pw_dir or "")
    if home.parent != pathlib.PurePosixPath("/home") or not home.name or home.name.startswith("."):
        return None
    for candidate in (pathlib.Path("/var/home") / f"{home.name}.homedir", pathlib.Path("/var/home") / home.name):
        if candidate.is_dir() and not candidate.is_symlink():
            return candidate
    return None


def tree_bytes(path):
    """Bytes of the regular files under PATH (symlinks not followed), or None past CARRY_WALK_MAX_ENTRIES."""
    total, entries = 0, 0
    for directory, dirnames, filenames in os.walk(path, followlinks=False):
        for name in filenames:
            entries += 1
            if entries > CARRY_WALK_MAX_ENTRIES:
                return None
            try:
                info = os.lstat(os.path.join(directory, name))
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
        entries += len(dirnames)
    return total


def carried_files(raw, uid, *, home=None):
    """The profile's "carryFiles" (folder names) and "portableSettings" (group -> key -> value),
    checked, or {} when nothing is carried: {"home", "folders", "bytes", "settings"}. Raises
    InstallerError CARRY_TOO_LARGE when the files are over CARRY_FILES_MAX_BYTES; a malformed
    entry is dropped (the install itself doesn't depend on it)."""
    try:
        profile = json.loads(str(raw))
    except (TypeError, ValueError):
        return {}
    if not isinstance(profile, dict):
        return {}
    carry = {}
    wanted = profile.get("carryFiles")
    folders = [name for name in CARRY_FOLDERS if isinstance(wanted, dict) and name in (wanted.get("folders") or [])]
    source = (pathlib.Path(home) if home else live_home_source(uid)) if folders else None
    if folders and source is not None:
        present = [name for name in folders if (source / name).is_dir() and not (source / name).is_symlink()]
        total = 0
        for name in present:
            size = tree_bytes(source / name)
            if size is None:
                raise InstallerError("CARRY_TOO_LARGE", "The files saved while trying are too many to take over.")
            total += size
        if total > CARRY_FILES_MAX_BYTES:
            raise InstallerError("CARRY_TOO_LARGE", f"The files saved while trying are {total} bytes, over the limit.")
        if present:
            carry.update({"home": str(source), "folders": present, "bytes": total})
    settings = profile.get("portableSettings")
    if isinstance(settings, dict) and settings:
        clean = {str(group)[:80]: values for group, values in settings.items()
                 if isinstance(values, dict) and re.fullmatch(r"[a-z][a-z0-9-]{0,63}", str(group))}
        if clean and len(json.dumps(clean).encode()) <= CARRIED_SETTINGS_MAX_BYTES:
            carry["settings"] = clean
    return carry


def keymap_command(profile):
    """The system keyboard: the XKB layout and variant the installer chose, through localed. localed
    also sets the closest console keymap; `set-keymap gb` failed (there is no console keymap
    "gb"), which left the login screen and new users on us. Must match appmage-firstboot."""
    return appmage_keyboard.system_keyboard_arguments(profile["keyboard"], profile.get("keyboardVariant") or "")


def locale_assignments(profile):
    """localectl set-locale arguments: LANG, and the formats categories when they differ."""
    language = profile["language"]
    formats = profile.get("formats") or language
    assignments = [f"LANG={language}"]
    if formats != language:
        assignments += [f"{category}={formats}" for category in FORMAT_CATEGORIES]
    return assignments


def validated_profile(raw, require_password=False, min_password=MIN_PASSWORD_LENGTH):
    try:
        profile = json.loads(str(raw))
        public = {
            "fullName": str(profile["fullName"]).strip(),
            "username": str(profile["username"]).strip().lower(),
            "computerName": str(profile["computerName"]).strip().lower(),
            "language": str(profile["language"]).strip(),
            "keyboard": str(profile["keyboard"]).strip(),
            # Optional: the layout's XKB variant, "" for the layout's own.
            "keyboardVariant": str(profile.get("keyboardVariant") or "").strip(),
            "timezone": str(profile["timezone"]).strip(),
            # Optional: formats follow the language when the client sends none.
            "formats": str(profile.get("formats") or profile["language"]).strip(),
        }
        password = str(profile.get("password", ""))
    except (KeyError, TypeError, ValueError, json.JSONDecodeError):
        raise ProfileError("PROFILE_INCOMPLETE", "The account setup is incomplete.")
    if not public["fullName"] or len(public["fullName"]) > 100:
        raise ProfileError("NAME_INVALID", "Enter a valid name.")
    if not USERNAME_PATTERN.fullmatch(public["username"]):
        raise ProfileError("USERNAME_INVALID", "Enter a valid username.")
    if public["username"] == "appmage":
        raise ProfileError("USERNAME_RESERVED", "The appmage name is reserved for Try mode. Choose another username.")
    if not HOSTNAME_PATTERN.fullmatch(public["computerName"]):
        raise ProfileError("COMPUTER_NAME_INVALID", "Enter a valid computer name.")
    if (not LOCALE_PATTERN.fullmatch(public["language"]) or not LOCALE_PATTERN.fullmatch(public["formats"])
            or not KEYMAP_PATTERN.fullmatch(public["keyboard"])
            or (public["keyboardVariant"] and not KEYMAP_PATTERN.fullmatch(public["keyboardVariant"]))):
        raise ProfileError("LOCALE_INVALID", "The language, keyboard, or time zone is invalid.")
    zone = (pathlib.Path("/usr/share/zoneinfo") / public["timezone"]).resolve()
    if pathlib.Path("/usr/share/zoneinfo") not in zone.parents or not zone.is_file():
        raise ProfileError("TIMEZONE_INVALID", "Select a valid time zone.")
    if require_password:
        if not password:
            raise ProfileError("PASSWORD_MISSING", "Enter a password.")
        if len(password) < min_password:
            raise ProfileError("PASSWORD_TOO_SHORT", f"Password must be at least {min_password} characters.")
    return public, password


# Everything under /var that a freshly-booted live session accumulates but
# a persisted install neither needs nor benefits from carrying across --
# each is regenerated on the persisted system's own first boot. Confirmed
# live 2026-09-08: the rsync in commit_var_to_disk() had grown to ~62s
# (portable-setup e2e), and the bulk of it was volatile state like these.
_VAR_FLUSH_EXCLUDES = (
    "run", "lock", "cache", ".cache", "tmp",
    # ClamAV signature DBs (100-200MB) -- re-seeded from /usr every boot.
    "lib/clamav",
    # pacman sync DBs (~80MB) -- refreshed by pacman -Sy, never authoritative.
    "lib/pacman/sync",
    # the live session's own journal -- the persisted system starts a fresh
    # one; keep only the persistent /var/log tree structure, not its volume.
    "log/journal",
    # crash dumps from the live session, and other regenerated caches.
    "lib/systemd/coredump",
    "lib/systemd/random-seed",
    "lib/flatpak/repo/tmp",
    "lib/machines",
    # Incus runtime state -- in particular disks/default.img, a 20 GiB
    # sparse loopback storage-pool backing file it preallocates on first
    # boot (confirmed live 2026-09-08: it alone was ~60s of this rsync).
    # A fresh live->persist has no containers; Incus re-initialises its
    # pool on the persisted system's own first boot.
    "lib/incus",
    "lib/lxcfs",
)


def var_flush_command(target_dir, keep=()):
    """commit_var_to_disk()'s rsync (its options are explained there)."""
    command = ["rsync", "-aAXS", "--delete", "--one-file-system", "--info=stats2"]
    command += [f"--exclude={pattern}" for pattern in _VAR_FLUSH_EXCLUDES]
    command += [f"--exclude=/{str(path).strip('/')}" for path in keep]
    return command + ["/var/", f"{target_dir}/"]


def commit_var_to_disk(prepare=None, keep=()):
    """Flush active /var state directly to the backing btrfs partition, and
    return that partition's mountpoint so the caller can establish real
    subvolumes there (see apply_portable_profile -- ensure_var_subvolumes()
    can never run against live /var itself, which is tmpfs, not btrfs;
    `btrfs subvolume create` fails on tmpfs with "Inappropriate ioctl for
    device", confirmed live 2026-08-22).

    `prepare`, if given, is called with the mounted backing dir AFTER the
    grow but BEFORE the rsync -- portable setup passes ensure_var_subvolumes
    here so the subvolumes are created empty and rsync fills them, instead
    of rsync creating plain dirs that then have to be promoted (copied
    again) afterwards.

    `keep`: paths relative to /var that exist only on the backing (the first
    person's encrypted home, its signed record and key pair, the first-boot
    checkpoint, all made there before the flush). They are excluded, so the
    flush neither overwrites them with the live copy nor deletes them
    (--delete never removes an excluded path).

    A flush rsync could not complete is PORTABLE_STORAGE_FAILED: the caller
    must not mark the drive installed over a partial /var."""
    target_dir = LIVE_VAR_BACKING if LIVE_VAR_BACKING.is_dir() else pathlib.Path("/var")
    if os.path.ismount(target_dir):
        subprocess.run(["btrfs", "filesystem", "resize", "max", str(target_dir)], check=False, timeout=30)
    if prepare is not None:
        prepare(target_dir)
    # -S (--sparse): a freshly-booted live session leaves a large,
    # almost-entirely-hole preallocated container/VM storage-pool image in
    # /var (Incus/machined) -- confirmed live 2026-09-08: ~21 GB of it,
    # which rsync without -S reads and rewrites as real zeros, and was the
    # entire reason this step took ~60s. With -S the holes stay holes.
    # -H (hardlink map) walks the whole tree up front and buys nothing
    # here -- /var has no meaningful hardlink farms. Drop it; keep ACLs +
    # xattrs (SELinux labels, capabilities). --info=stats2 lands one
    # summary line in the journal so a slow flush can be diagnosed later
    # without re-instrumenting.
    res = subprocess.run(var_flush_command(target_dir, keep), capture_output=True, text=True, timeout=3600)
    for line in (res.stdout or "").splitlines():
        if "Number of" in line or "Total transferred" in line or "Total file size" in line:
            print(f"portable-setup: rsync {line.strip()}", file=sys.stderr, flush=True)
    # 24: some source files vanished during the copy (a live /var keeps changing); everything
    # else that did exist was copied.
    if res.returncode not in (0, 24):
        detail = (res.stderr or "").strip()[-600:]
        raise InstallerError("PORTABLE_STORAGE_FAILED", f"flushing /var to the drive failed (rsync exit {res.returncode}): {detail}")
    flush_filesystem(target_dir)   # a slow stick needs minutes, and an unfinished flush is a failure
    return target_dir


# Persistent-storage topology (see project/docs/architecture/specs/
# persistent-storage-backup-sync-security-foundation.md): these paths must
# be real Btrfs subvolumes, not plain directories, for NOCOW/backup/
# snapshot boundaries to actually mean anything independently of their
# siblings. Confirmed live 2026-08-21, real QEMU testing, real
# systemd-tmpfiles (v261): systemd-tmpfiles' `v` line type does NOT
# reliably create real subvolumes on this filesystem at boot time -- an
# isolated test (`v /var/zztest2 ...`, zero nesting, directly under the
# /var mountpoint) still produced a plain directory, confirmed via
# `btrfs subvolume show` failing on it. The pre-existing subvolumes this
# image already ships with (lib/appmage, home, log, cache,
# lib/extensions) are not created by tmpfiles.d at all -- nothing in this
# repo declares them with `v`, and their real origin wasn't identified.
# Given that, and per this OS's hard invariant that storage topology is
# decided at build/install time and never rediscovered/repaired at boot,
# this runs here -- the one place a fresh var filesystem's topology is
# genuinely being established for the first time, not a boot-time
# workaround. Idempotent: skips any path that's already a real subvolume.
# Confirmed live, 2026-08-22: nothing anywhere in this repo ever called
# `btrfs subvolume create` before ensure_var_subvolumes() existed --
# repo-wide grep, zero hits. A pristine, freshly-booted live medium's own
# backing var partition (/dev/vda3 in a --installer QEMU boot, checked
# directly, zero live-session activity, zero install) has ZERO real
# subvolumes -- not even lib/appmage/home/log/cache/lib/extensions,
# which earlier testing had assumed were baked in or created by some
# other mechanism. There is no other mechanism. This list -- and this
# function -- is the only thing that ever makes any of these real
# subvolumes, on every path, not just the newly-added ones. Order
# matters: parents before children.
VAR_SUBVOLUME_PATHS = (
    "lib/appmage",
    "home",
    "log",
    "cache",
    "lib/extensions",
    "lib/appmage/app-content",
    "lib/appmage/cache",
    "lib/appmage/cache/mesa",
    "lib/appmage/containers/volumes-nocow",
    "lib/incus/disks",
    "lib/waydroid/images",
    "lib/appmage/policy",
    "lib/appmage/security",
    "lib/appmage/storage",
    "lib/flatpak",
)

# The mode of every folder that ensure_var_subvolumes() makes: this service runs with UMask=0077, so without it a folder
# is root's alone. Root-only /var/lib/incus kept everybody from the socket that starts Incus, and with it every virtual
# machine. The same modes are in tmpfiles.d, which repairs computers that were installed before
# (tests/test_installer_storage_layout.py compares them).
VAR_FOLDER_MODES = {
    "lib": 0o755,
    "lib/appmage": 0o755,
    "home": 0o755,
    "log": 0o755,
    "cache": 0o755,
    "lib/extensions": 0o755,
    "lib/appmage/app-content": 0o700,
    "lib/appmage/cache": 0o755,
    "lib/appmage/cache/mesa": 0o1777,
    "lib/appmage/containers": 0o711,
    "lib/appmage/containers/volumes-nocow": 0o755,
    "lib/incus": 0o711,
    "lib/incus/disks": 0o711,
    "lib/waydroid": 0o755,
    "lib/waydroid/images": 0o755,
    "lib/appmage/policy": 0o700,
    "lib/appmage/security": 0o755,
    "lib/appmage/storage": 0o755,
    "lib/flatpak": 0o755,
}


# Subvolumes that must be No_COW (+C) from their first write. /var/cache is
# persistent from 0.3: browser/WebKit, icon and font caches are
# rewritten constantly in small pieces, which fragments under CoW and costs
# checksum/metadata writes on a slow USB stick. +C only takes effect for
# files created after it is set, so it goes on the empty subvolume here,
# before the portable-persist rsync or first boot fills it.
# appmage-portable-write-policy.sh recreates a CoW cache (a 0.2 install)
# once, and prepare-persistent-storage does the same at creation.
VAR_NOCOW_SUBVOLUME_PATHS = frozenset({"cache"})


def _set_nocow(path):
    subprocess.run(["chattr", "+C", str(path)], check=False, timeout=10)


def _is_btrfs_subvolume(path):
    return subprocess.run(
        ["btrfs", "subvolume", "show", str(path)],
        capture_output=True, timeout=10, check=False,
    ).returncode == 0


def _promote_to_subvolume(target):
    """target exists as a plain directory (not a subvolume) and needs to
    become one -- confirmed live this is the common case, not a rare
    edge: tmpfiles.d's `v` line type does not reliably create real Btrfs
    subvolumes on this systemd/kernel combination, so any path it (or
    plain `mkdir`) reached first is exactly this state, every time.
    Preserves existing content by moving it into the new subvolume
    rather than discarding it."""
    before = target.stat()
    has_content = any(target.iterdir())
    staging = target.with_name(target.name + ".pre-subvolume")
    if has_content:
        target.rename(staging)
    else:
        target.rmdir()
    subprocess.run(["btrfs", "subvolume", "create", str(target)], check=True, timeout=30)
    # The new subvolume is made under this service's umask: the folder keeps the owner and mode it had.
    os.chown(target, before.st_uid, before.st_gid)
    os.chmod(target, stat.S_IMODE(before.st_mode))
    if not has_content:
        return
    # A plain os.rename()/Path.rename() across the old-directory/new-
    # subvolume boundary fails with EXDEV ("Invalid cross-device link")
    # -- confirmed live: a new Btrfs subvolume counts as crossing devices
    # for rename(2) purposes even though it's the same filesystem.
    # shutil.move() falls back to copy+delete on EXDEV via shutil.copy2,
    # which does NOT preserve ownership (only mode/mtime) -- confirmed
    # live 2026-08-22: every promoted subvolume's nested content silently
    # became root-owned (this daemon's own uid) instead of keeping its
    # real owner, corrupting e.g. a real user's already-created rootless
    # Podman graphroot (/var/lib/appmage/containers/<user>) into
    # root:root, 0700, completely inaccessible to that user. `cp -a
    # --reflink=always` preserves ownership/perms/xattrs/symlinks fully
    # and is a cheap CoW reflink on Btrfs (not a real data copy), so use
    # that instead of shutil for this move.
    for entry in staging.iterdir():
        subprocess.run(
            ["cp", "-a", "--reflink=always", str(entry), str(target / entry.name)],
            check=True, timeout=120,
        )
    shutil.rmtree(staging)


FIRSTBOOT_PROVISION_SCHEMA = 4


def _write_private(path, data):
    """Create PATH root-only (0600) from the start (O_EXCL: never an existing
    file reused, no window where others can read it) and fsync it."""
    path = pathlib.Path(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data if isinstance(data, bytes) else data.encode())
        handle.flush()
        os.fsync(handle.fileno())


def _fsync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_firstboot_provision(provision_dir, profile, install_home):
    """Publish firstboot-provision.json atomically (temporary file, fsync,
    rename). It holds no secret: the profile and the install-time home
    checkpoint install_home={"state": "creating"|"created", "staged": {...}}
    (machine-groups-and-sync.md §22.5). "creating" is published before the
    home is made and "created" after it was verified. A failure removes the
    temporary file. The provisioning directory is not a backup source."""
    if not isinstance(install_home, dict) or install_home.get("state") not in ("creating", "created"):
        raise ValueError("install_home must be a creating/created checkpoint")
    provision_dir = pathlib.Path(provision_dir)
    # Open, as appmage-mark-installed makes it: sessions and the login screen read installed.json,
    # firstboot-status.json and plan-failed.json here. What is root's alone has mode 0600 itself.
    appmage_modes.folder(provision_dir, 0o755)
    generation = uuid.uuid4().hex
    tmp_provision = provision_dir / f".firstboot-provision.{generation}.tmp"
    try:
        _write_private(tmp_provision, json.dumps({
            "schemaVersion": FIRSTBOOT_PROVISION_SCHEMA,
            "generation": generation,
            "createdAt": int(time.time()),
            "profile": profile,
            "homeStorage": "subvolume",
            "installHome": install_home,
        }) + "\n")
        _fsync_dir(provision_dir)
        os.replace(tmp_provision, provision_dir / "firstboot-provision.json")
        _fsync_dir(provision_dir)
    except BaseException:
        tmp_provision.unlink(missing_ok=True)
        raise


LOG = logging.getLogger("appmage-installerd")
USERCTL = "/usr/lib/appmage/appmage-userctl"
ENSURE_HOMED_KEY = "/usr/lib/appmage/ensure-homed-signing-key"
FIRST_UID = 1000
# Must match appmage_dbus_server.users.INSTALLER_HOMED_SUFFIX and
# /usr/share/dbus-1/system.d/org.appmage.installer-homed.conf.
INSTALLER_HOMED_SUFFIX = "appmageinstall"
FIRST_HOME_ATTEMPTS = 2
# Every directory upstream homed searches for local.private / *.public
# (homed-manager.c KEY_PATHS_NULSTR) except the target's own key directory,
# which is bound over /var/lib/systemd/home.
HOST_HOMED_KEY_DIRS = ("/etc/systemd/home", "/usr/local/lib/systemd/home", "/usr/lib/systemd/home")


class FirstHomeCleanupError(RuntimeError):
    """Cleanup after a failed attempt could not be confirmed: never retried."""


def installer_homed_command(var_mount, unit):
    """A transient second systemd-homed for the target. Its mount namespace
    maps the target /var's home, homed record + key directory and blob cache
    onto the usual paths, so homed signs with the installed system's own key
    and imagePath is /home/<user>.home there. The live system's homed runtime
    and userdb sockets are a private tmpfs, and every other directory homed
    searches for keys is inaccessible: the live session never sees the
    target person, and no host key can sign. SYSTEMD_HOME_DEBUG_SUFFIX is
    upstream's switch for running a second homed (homectl.c, homed-manager.c)."""
    var = pathlib.Path(var_mount)
    return [
        "systemd-run", f"--unit={unit}", "--service-type=dbus",
        f"--property=BusName=org.freedesktop.home1.{INSTALLER_HOMED_SUFFIX}",
        "--collect", "--quiet",
        f"--setenv=SYSTEMD_HOME_DEBUG_SUFFIX={INSTALLER_HOMED_SUFFIX}",
        f"--property=BindPaths={var}/home:/home",
        f"--property=BindPaths={var}/lib/systemd/home:/var/lib/systemd/home",
        f"--property=BindPaths={var}/cache/systemd/home:/var/cache/systemd/home",
        "--property=TemporaryFileSystem=/run/systemd/home /run/systemd/userdb",
        "--property=InaccessiblePaths=" + " ".join(f"-{d}" for d in HOST_HOMED_KEY_DIRS),
        "/usr/lib/systemd/systemd-homed",
    ]


@contextlib.contextmanager
def var_in_host_namespace(var_mount):
    """The target /var mounted again, in PID 1's mount namespace, at a fresh
    root-only (0700) directory under /run/appmage; yields that path. The
    installer homed is a transient unit, so PID 1 sets up its BindPaths= from
    PID 1's mount namespace, where a mount this daemon made inside its own
    sandbox (ProtectSystem=strict gives it a private, slave mount namespace)
    does not exist: homed failed "Failed to set up mount namespacing: /home: No
    such file or directory" (end-to-end test VM, 2026-12-17). Same device, same
    subvolume, nodev/nosuid; unmounted in PID 1's namespace on exit.

    The mountpoint can list more than one mount: in this daemon's namespace the
    portable drive's /run/appmage/live-var-backing shows twice (the mount
    copied when the sandbox was set up, and the same mount propagated over it),
    which once failed every portable setup with "data partition could not be
    found" (end-to-end test, 2026-12-17). The last line is the mount on top, the one
    the path shows."""
    found = subprocess.run(["findmnt", "-n", "-v", "-o", "SOURCE,FSTYPE,FSROOT", "--mountpoint", str(var_mount)],
                           capture_output=True, text=True, check=False, timeout=30)
    lines = [line for line in (found.stdout or "").splitlines() if line.strip()]
    fields = lines[-1].split() if lines else []
    if found.returncode != 0 or len(fields) != 3 or not fields[0].startswith("/dev/"):
        raise InstallerError("INSTALL_FAILED", "The new system's data partition could not be found.")
    source, fstype, fsroot = fields
    options = "nodev,nosuid" + (f",subvol={fsroot}" if fstype == "btrfs" and fsroot not in ("", "/") else "")
    directory = pathlib.Path(tempfile.mkdtemp(prefix="installer-home-var.", dir="/run/appmage"))
    os.chmod(directory, 0o700)
    host = ["nsenter", "--target=1", "--mount", "--"]
    try:
        mounted = subprocess.run(host + ["mount", "-t", fstype, "-o", options, source, str(directory)],
                                 capture_output=True, check=False, timeout=60)
        if mounted.returncode != 0:
            LOG.error("mounting the target /var for the installer homed failed: %s",
                      (mounted.stderr or b"").decode(errors="replace").strip()[-300:])
            raise InstallerError("INSTALL_FAILED", "The new system's data partition could not be prepared.")
        try:
            yield directory
        finally:
            subprocess.run(host + ["umount", str(directory)], capture_output=True, check=False, timeout=60)
    finally:
        with contextlib.suppress(OSError):
            directory.rmdir()


def staged_first_identity(profile):
    """The first person's homed identity: a btrfs subvolume home in the
    shared var space, no fixed size and no per-home encryption
    (disk-encryption-and-home-storage.md §4/§5.5)."""
    username = profile["username"]
    return {"userName": username, "uid": FIRST_UID, "realName": profile.get("fullName") or "",
            "storage": "subvolume", "imagePath": f"/home/{username}.homedir"}


def _openssl(args, *, input_bytes=None):
    return subprocess.run(["openssl", *args], input=input_bytes, capture_output=True, check=False, timeout=30)


def target_key_pair_matches(key_dir):
    """local.private and local.public both exist and the public key is the
    private key's."""
    private, public = pathlib.Path(key_dir) / "local.private", pathlib.Path(key_dir) / "local.public"
    if not (private.is_file() and public.is_file()):
        return False
    derived = _openssl(["pkey", "-in", str(private), "-pubout"])
    return derived.returncode == 0 and derived.stdout.strip() == public.read_bytes().strip()


def verify_target_home(var_mount, staged):
    """The home on the target is complete and is the staged identity, signed
    by the target's own key pair: the home directory exists, the key pair
    matches, the record holds exactly the staged regular fields, names
    local.public as its only signing key, and its signature verifies against
    that key. A directory and identity file alone never count."""
    var = pathlib.Path(var_mount)
    home = var / "home" / f"{staged['userName']}.homedir"
    if not home.is_dir():
        return False
    record = target_record(var, staged["userName"])
    return record is not None and all(record.get(k) == v for k, v in staged.items())


def target_record(var_mount, username):
    """USERNAME's homed record on the target /var, or None: the identity file
    must parse, name USERNAME, name local.public as its only signing key, and
    its signature must verify against the target's own matching key pair."""
    key_dir = pathlib.Path(var_mount) / "lib/systemd/home"
    if not target_key_pair_matches(key_dir):
        return None
    try:
        record = json.loads((key_dir / f"{username}.identity").read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict) or record.get("userName") != username:
        return None
    signatures = record.get("signature")
    public_pem = (key_dir / "local.public").read_text()
    if not isinstance(signatures, list) or len(signatures) != 1 or not isinstance(signatures[0], dict):
        return None
    if str(signatures[0].get("key", "")).strip() != public_pem.strip():
        return None
    try:
        signature = base64.b64decode(str(signatures[0].get("data", "")), validate=True)
    except ValueError:
        return None
    with tempfile.TemporaryDirectory(prefix="appmage-verify-") as scratch:
        sig_file, text_file = pathlib.Path(scratch) / "sig", pathlib.Path(scratch) / "text"
        sig_file.write_bytes(signature)
        text_file.write_bytes(homed_record.canonical(record))
        checked = _openssl(["pkeyutl", "-verify", "-pubin", "-inkey", str(key_dir / "local.public"),
                            "-rawin", "-in", str(text_file), "-sigfile", str(sig_file)])
    return record if checked.returncode == 0 else None


def _stale_paths(var, username):
    return set((var / "home").glob(f".{username}.home*.stale-*")) | \
        set((var / "home").glob(f".{username}.homedir.stale-*")) | \
        set((var / "lib/systemd/home").glob(f".{username}.identity.stale-*"))


def _unit_state(unit):
    return (subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True,
                           check=False, timeout=30).stdout or "").strip()


def _unit_gone(unit):
    """inactive, or no longer loaded at all (a --collect unit after the stop
    we just saw succeed)."""
    if _unit_state(unit) == "inactive":
        return True
    loaded = subprocess.run(["systemctl", "show", "-p", "LoadState", "--value", unit],
                            capture_output=True, text=True, check=False, timeout=30)
    return loaded.returncode == 0 and (loaded.stdout or "").strip() == "not-found"


def _stop_unit(unit):
    """Stop the attempt's homed by unit name and confirm it is gone; raise
    FirstHomeCleanupError otherwise (never retried).

    Accepted end states: inactive, or not loaded after our successful stop.
    "failed" means the main process exited abnormally; it counts as stopped
    only when `systemctl reset-failed` succeeds and the unit is then inactive
    or not loaded: that proves systemd released the unit and its cgroup. Any
    other state (activating, deactivating, active, a failed state that can't
    be reset) can't prove the instance and its mounts are gone."""
    try:
        stopped = subprocess.run(["systemctl", "stop", unit], capture_output=True, check=False, timeout=120)
        if stopped.returncode != 0:
            # A --collect unit that failed to start is unloaded at once, and stopping an
            # unloaded unit fails: that unit is gone, not stuck. (A loaded unit whose stop
            # failed is still an error, whatever its state.)
            loaded = subprocess.run(["systemctl", "show", "-p", "LoadState", "--value", unit],
                                    capture_output=True, text=True, check=False, timeout=30)
            if loaded.returncode == 0 and (loaded.stdout or "").strip() == "not-found":
                return
            raise FirstHomeCleanupError("the installer homed could not be stopped")
        if _unit_gone(unit):
            return
        if _unit_state(unit) == "failed":
            reset = subprocess.run(["systemctl", "reset-failed", unit], capture_output=True, check=False, timeout=30)
            if reset.returncode == 0 and _unit_gone(unit):
                return
    except subprocess.TimeoutExpired:
        raise FirstHomeCleanupError("the installer homed did not stop in time") from None
    raise FirstHomeCleanupError("the installer homed could not be confirmed stopped")


PARTIAL_ACCOUNT_PASSWORD_MESSAGE = (
    "This computer already has a partly set-up account; enter the password you chose earlier, or start over."
)


LIBCRYPT = "libcrypt.so.2"


def _crypt_matches(password, hashed):
    """crypt(3) of PASSWORD with the stored hash as its setting equals the hash:
    the check homed makes against a record's hashedPassword (test_password_one).
    The password goes to libcrypt in memory only."""
    lib = ctypes.CDLL(LIBCRYPT)
    lib.crypt_ra.restype = ctypes.c_void_p
    lib.crypt_ra.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_int)]
    data, size = ctypes.c_void_p(), ctypes.c_int(0)
    try:
        result = lib.crypt_ra(password.encode(), hashed.encode(), ctypes.byref(data), ctypes.byref(size))
        computed = ctypes.string_at(result) if result else b"*"
    finally:
        if data.value:
            ctypes.CDLL(None).free(data)
    return not computed.startswith(b"*") and hmac.compare_digest(computed, hashed.encode())


def record_accepts_password(record, password, *, crypt_matches=None):
    """homed's own first check of a typed password: it matches one of the
    record's privileged.hashedPassword entries (user_record_test_password)."""
    hashes = ((record or {}).get("privileged") or {}).get("hashedPassword") or []
    check = crypt_matches or _crypt_matches
    return any(isinstance(hashed, str) and hashed.startswith("$") and check(password, hashed) for hashed in hashes)


def target_account_names(var_mount):
    """The homed accounts recorded on a target /var (their .identity files)."""
    key_dir = pathlib.Path(var_mount) / "lib/systemd/home"
    if not key_dir.is_dir():
        return []
    return sorted(path.name[:-len(".identity")] for path in key_dir.glob("*.identity")
                  if not path.name.startswith("."))


KEPT_ACCOUNT_PASSWORD_MESSAGE = "The password does not open the account on the kept drive."


def kept_first_person(var_mount, username, password, *, check_password=True):
    """Reinstall keeping files: the person's account on the kept /var
    stays as it is, with its password and home. Returns its identity, or None
    when the kept /var holds no account at all (then a new one is made,
    provision_first_person). The account must be USERNAME's and signed by the
    target's own key pair (target_record). The password is checked the way
    homed checks it, against the record's hashed passwords; on an encrypted
    var the recovery key that opened it is the proof instead
    (check_password=False). Nothing on the target is written. A wrong password
    is ACCOUNT_PASSWORD_WRONG; it is never logged or put in an error."""
    var = pathlib.Path(var_mount)
    names = target_account_names(var)
    if not names:
        return None
    if username not in names:
        raise InstallerError("KEPT_ACCOUNT_NOT_FOUND", f"The kept drive has no account named {username}.")
    record = target_record(var, username)
    if record is None:
        raise InstallerError("KEPT_ACCOUNT_DAMAGED", f"The record of {username} on the kept drive does not verify.")
    if check_password:
        try:
            accepted = record_accepts_password(record, password)
        except (RuntimeError, OSError, AttributeError):
            raise InstallerError("KEPT_ACCOUNT_UNCHECKED", "The account on the kept drive could not be checked.") from None
        if not accepted:
            raise InstallerError("ACCOUNT_PASSWORD_WRONG", KEPT_ACCOUNT_PASSWORD_MESSAGE)
    LOG.info("keeping the account %s on the kept drive", username)
    return {key: record.get(key) for key in ("userName", "uid", "realName", "storage", "imagePath")}


def device_is_luks(device):
    """blkid's probe of DEVICE says crypto_LUKS (a protected install's var)."""
    try:
        probed = subprocess.run(["blkid", "-p", "-s", "TYPE", "-o", "value", str(device)],
                                capture_output=True, text=True, check=False, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as error:
        disk_protection.log_failure("blkid", error)
        return False
    return probed.returncode == 0 and probed.stdout.strip() == "crypto_LUKS"


KEPT_VAR_MAPPER_PREFIX = "appmage-kept-var-"


def open_luks(device, key, *, read_only, name=None):
    """Open DEVICE with the recovery KEY (stdin only, exact bytes) as
    /dev/mapper/<name>. Codes: RECOVERY_KEY_WRONG (cryptsetup exit 2: no slot
    opens), KEPT_ACCOUNT_UNCHECKED (anything else). Returns the mapper path."""
    name = name or f"{KEPT_VAR_MAPPER_PREFIX}{uuid.uuid4().hex[:8]}"
    args = ["cryptsetup", "open", "--type", "luks2", "--key-file=-", "--tries=1"]
    if read_only:
        args.append("--readonly")
    try:
        opened = subprocess.run([*args, str(device), name], input=key.encode(), capture_output=True,
                                check=False, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as error:
        disk_protection.log_failure("open kept var", error)
        raise InstallerError("KEPT_ACCOUNT_UNCHECKED", "The kept drive could not be opened.") from None
    if opened.returncode == 2:
        raise InstallerError("RECOVERY_KEY_WRONG", "That recovery key doesn't open this drive.")
    if opened.returncode != 0:
        disk_protection.log_failure("open kept var", returncode=opened.returncode, stderr=opened.stderr)
        raise InstallerError("KEPT_ACCOUNT_UNCHECKED", "The kept drive could not be opened.")
    return pathlib.Path("/dev/mapper") / name


def close_luks(mapper):
    try:
        closed = subprocess.run(["cryptsetup", "close", pathlib.Path(mapper).name], capture_output=True,
                                check=False, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as error:
        disk_protection.log_failure("close kept var", error)
        return False
    if closed.returncode != 0:
        disk_protection.log_failure("close kept var", returncode=closed.returncode, stderr=closed.stderr)
    return closed.returncode == 0


def kept_recovery_key(key):
    """The typed recovery key, normalized (people copy keys from paper), or
    RECOVERY_KEY_REQUIRED / RECOVERY_KEY_INVALID."""
    if not key:
        raise InstallerError("RECOVERY_KEY_REQUIRED", "This drive is encrypted. Enter its recovery key to keep your files.")
    normalized = recovery_key.normalize(key)
    if not normalized:
        raise InstallerError("RECOVERY_KEY_INVALID", "That isn't a recovery key.")
    return normalized


def check_kept_account(var_device, username, password, *, key=None):
    """kept_first_person on the kept var partition VAR_DEVICE, mounted read-only
    on a private directory and always unmounted: before a reinstall that keeps
    files is planned, and again before its first write. An encrypted var
    (a protected install) is opened read-only with its recovery KEY; the key
    alone is enough. Returns (identity or None, encrypted)."""
    encrypted = device_is_luks(var_device)
    mapper = None
    if encrypted:
        mapper = open_luks(var_device, kept_recovery_key(key), read_only=True)
    mount = pathlib.Path(subprocess.run(
        ["mktemp", "-d", "/run/appmage/reinstall-check.XXXXXX"],
        capture_output=True, text=True, check=True, timeout=10,
    ).stdout.strip())
    try:
        mounted = subprocess.run(["mount", "-t", "btrfs", "-o", "ro", str(mapper or var_device), str(mount)],
                                 capture_output=True, check=False, timeout=60)
        if mounted.returncode != 0:
            raise InstallerError("KEPT_ACCOUNT_UNCHECKED", "The kept var partition could not be mounted to check the account.")
        try:
            return kept_first_person(mount, username, password, check_password=not encrypted), encrypted
        finally:
            subprocess.run(["umount", str(mount)], capture_output=True, check=False, timeout=60)
    finally:
        try:
            mount.rmdir()
        except OSError:
            pass
        if mapper is not None:
            close_luks(mapper)


def _remove_created(path):
    """A path this attempt created: a file, or the home directory (a btrfs
    subvolume homed made, removed as one; a plain directory otherwise)."""
    if path.is_dir() and not path.is_symlink():
        if _is_btrfs_subvolume(path):
            deleted = subprocess.run(["btrfs", "subvolume", "delete", str(path)], capture_output=True,
                                     check=False, timeout=120)
            if deleted.returncode == 0:
                return
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def _clean_attempt(var, username, created_files, stale_before):
    """Remove exactly what this attempt created, after its homed was
    confirmed stopped. Stale paths that existed before stay untouched. Any
    failure is raised: a cleanup we can't confirm is never retried over."""
    try:
        for path in created_files:
            if path.exists() or path.is_symlink():
                _remove_created(path)
        for path in _stale_paths(var, username) - stale_before:
            _remove_created(path)
    except (OSError, subprocess.TimeoutExpired):
        raise FirstHomeCleanupError("the attempt's files could not be removed") from None


def _target_is_quiet(var, username):
    """No stale leftovers of the account: the precondition before creating and
    the postcondition before success or a resume is accepted."""
    return not _stale_paths(var, username)


def create_first_home_on_target(var_mount, profile, password, account=None, carry=None):
    """Create the first person (uid 1000, a homed btrfs subvolume home in the
    shared var space, no fixed size: disk-encryption-and-home-storage.md §5.5) on the mounted target
    /var while they are present.

    - A durable, secret-free checkpoint (installHome "creating") is published
      before anything is created, and "created" only after verify_target_home.
      A rerun on the same /var with that checkpoint resumes by verification
      (and the record's own password check) and never creates again.
    - The target key pair is completed first (ensure-homed-signing-key), so
      homed signs with the installed system's own pair.
    - The password reaches appmage-userctl over stdin only.
    - Each attempt runs its own installer homed and must confirm its stop. A
      failed attempt removes exactly what it created; after
      FIRST_HOME_ATTEMPTS the install fails visibly. A cleanup that can't be
      confirmed fails at once.
    - An account or stale leftover already on the target is refused and left
      untouched, never replaced."""
    var = pathlib.Path(var_mount)
    username = profile["username"]
    staged = staged_first_identity(profile)
    key_dir = var / "lib/systemd/home"
    home, identity = var / "home" / f"{username}.homedir", key_dir / f"{username}.identity"
    provision_dir = var / "lib/appmage/provisioning"
    provision_file = provision_dir / "firstboot-provision.json"

    checkpoint, other_version = None, False
    if provision_file.exists():
        try:
            record = json.loads(provision_file.read_text())
            if type(record.get("schemaVersion")) is int and record["schemaVersion"] == FIRSTBOOT_PROVISION_SCHEMA:
                checkpoint = record.get("installHome")
            else:
                other_version = True
        except (OSError, ValueError, AttributeError):
            checkpoint = None
    if home.exists() or identity.exists():
        if other_version:
            raise InstallerError("ACCOUNT_OTHER_VERSION", "This disk holds an account set up by another installer version; start over.")
        if _stale_paths(var, username):
            raise InstallerError("ACCOUNT_LEFTOVERS", f"This disk holds leftovers of an earlier account named {username}.")
        if (isinstance(checkpoint, dict) and checkpoint.get("state") in ("creating", "created")
                and checkpoint.get("staged") == staged and verify_target_home(var, staged)):
            # The record is authentic; the person must also hold its password.
            try:
                accepted = record_accepts_password(target_record(var, username), password)
            except (RuntimeError, OSError, AttributeError) as error:
                disk_protection.log_failure("checking the partly set-up account's password", error)
                raise InstallerError("KEPT_ACCOUNT_UNCHECKED", "The partly set-up account on this disk could not be checked.") from None
            if not accepted:
                raise InstallerError("ACCOUNT_PASSWORD_MISMATCH", PARTIAL_ACCOUNT_PASSWORD_MESSAGE)
            LOG.info("first person %s already created on the target by this installation; resuming", username)
            write_firstboot_provision(provision_dir, profile, {"state": "created", "staged": staged})
            return staged
        raise InstallerError("ACCOUNT_EXISTS", f"An account named {username} already exists on this disk.")
    if _stale_paths(var, username):
        raise InstallerError("ACCOUNT_LEFTOVERS", f"This disk holds leftovers of an earlier account named {username}.")
    # A new password gets the minimum; resuming above only verifies an existing one.
    if len(password) < MIN_PASSWORD_LENGTH:
        raise ProfileError("PASSWORD_TOO_SHORT", f"Password must be at least {MIN_PASSWORD_LENGTH} characters.")

    for directory, mode in ((var / "home", 0o755), (key_dir, 0o700), (var / "cache/systemd/home", 0o755)):
        for above in (directory.parent.parent, directory.parent):
            if above.is_relative_to(var) and not above.exists():
                appmage_modes.folder(above, 0o755)
        appmage_modes.folder(directory, mode)
    write_firstboot_provision(provision_dir, profile, {"state": "creating", "staged": staged})

    payload = json.dumps({
        "password": password, "realName": staged["realName"], "shell": "/bin/bash",
        "isAdmin": True, "uid": FIRST_UID, "storage": "subvolume", "staged": staged,
        # The live session's AppMage Account (carried_account): written into the home while
        # homed creates it, never anywhere else (users.UserOperations.create).
        **({"appmageAccount": account} if account else {}),
        # Files saved while trying and portable settings (carried_files): copied into the home
        # while homed creates it, like the account file.
        **({"carry": carry} if carry else {}),
    })
    env = {**os.environ, "SYSTEMD_HOME_DEBUG_SUFFIX": INSTALLER_HOMED_SUFFIX, "APPMAGE_HOME_TARGET_VAR": str(var)}
    tracked = (home, identity, key_dir / "local.private", key_dir / "local.public")
    for attempt in range(1, FIRST_HOME_ATTEMPTS + 1):
        unit = f"appmage-installer-homed-{uuid.uuid4().hex[:12]}"
        existed = {path: path.exists() for path in tracked}
        stale_before = _stale_paths(var, username)
        failure, verified, started = "not-started", False, False
        try:
            keys = subprocess.run([ENSURE_HOMED_KEY, str(key_dir)], capture_output=True, check=False, timeout=60)
            if keys.returncode != 0 or not target_key_pair_matches(key_dir):
                failure = "target-key-incomplete"
            else:
                # Possibly started from the moment systemd-run is invoked:
                # a timeout or exception here still gets a confirmed stop.
                with var_in_host_namespace(var) as host_var:
                    started = True
                    try:
                        launched = subprocess.run(installer_homed_command(host_var, unit), capture_output=True, text=True,
                                                  check=False, timeout=60)
                        if launched.returncode != 0:
                            failure = "homed-not-started"
                        else:
                            result = subprocess.run([USERCTL, "create", username], input=payload, env=env,
                                                    capture_output=True, text=True, check=False, timeout=900)
                            failure = f"userctl-exit-{result.returncode}"
                    finally:
                        # Stopped before the host-namespace /var goes, so homed never loses its files.
                        started = False
                        _stop_unit(unit)
        except subprocess.TimeoutExpired:
            failure = "timeout"
        except OSError as error:
            # §5.9: the class and errno, never the payload.
            failure = f"{type(error).__name__}-errno-{error.errno}"
        finally:
            if started:
                _stop_unit(unit)
        if failure == "userctl-exit-0":
            if not _target_is_quiet(var, username):
                failure = "leftovers-after-create"
            else:
                verified = verify_target_home(var, staged)
                failure = "verified" if verified else "verification-failed"
        if verified:
            write_firstboot_provision(provision_dir, profile, {"state": "created", "staged": staged})
            LOG.info("first person %s created and verified on the target (attempt %s)", username, attempt)
            return staged
        LOG.error("creating the first person on the target failed (attempt %s): %s", attempt, failure)
        _clean_attempt(var, username, [p for p, was in existed.items() if not was], stale_before)
        if attempt < FIRST_HOME_ATTEMPTS:
            time.sleep(2)
    provision_file.unlink(missing_ok=True)
    raise InstallerError("ACCOUNT_CREATE_FAILED", "Your account could not be created on the disk. Nothing was left half made; try the installation again.")


# The recovery key can be saved to a USB drive (never to the live medium, whose home is
# memory, and never to the drive being installed). The file is written here, by the daemon that
# holds the key with the plan, so the key never travels to the session or a mount it can read.
KEY_DRIVE_FILESYSTEMS = frozenset({"vfat", "exfat", "ntfs", "ntfs3", "ext4", "ext3", "ext2", "btrfs", "f2fs", "xfs"})
KEY_FILE_MAX_LINES = 24
KEY_FILE_MAX_LINE = 300


def recovery_key_drives(disks, protected, target_path=None):
    """Partitions (or a partitionless drive) with a writable file system on removable or USB
    drives, other than the drives the live system runs from (PROTECTED) and the install target:
    [{"device", "name", "sizeBytes", "mountpoint"}]."""
    found = []
    for disk in disks:
        if disk["path"] in protected or disk["path"] == target_path or "read-only" in (disk.get("ineligibleReasons") or []):
            continue
        if not (disk.get("removable") or disk.get("transport") == "usb"):
            continue
        for entry in [{**disk, "fstype": None}] + block_descendants(disk.get("children")):
            fstype = str(entry.get("fstype") or "").lower()
            device = str(entry.get("path") or "")
            if fstype not in KEY_DRIVE_FILESYSTEMS or entry.get("ro") or not device.startswith("/dev/"):
                continue
            mounts = [m for m in (entry.get("mountpoints") or []) if m]
            name = str(entry.get("label") or entry.get("partlabel") or disk.get("model") or device).strip()[:80]
            found.append({"device": device, "name": name, "sizeBytes": int(entry.get("size") or disk.get("size") or 0),
                          "mountpoint": mounts[0] if mounts else None})
    return found


def recovery_kit_text(key, before, after):
    """The saved file: the person's own translated lines, the key, more lines. Control characters
    are dropped and every line is bounded; the key is the only thing the daemon adds."""
    def clean(lines):
        if not isinstance(lines, list):
            return []
        return [re.sub(r"[\x00-\x1f\x7f]", "", str(line))[:KEY_FILE_MAX_LINE] for line in lines[:KEY_FILE_MAX_LINES]]
    return "\n".join([*clean(before), "", key, "", *clean(after)]).rstrip("\n") + "\n"


def write_recovery_kit(drive, stem, text):
    """Write TEXT as <stem>.txt (then -2, -3 ... never over an existing file) on DRIVE, read it
    back, and release the drive when this call mounted it. Returns the file name. Codes:
    KEY_DRIVE_UNWRITABLE (can't mount or write), KEY_DRIVE_VERIFY_FAILED (read back differs, the
    file is removed). Nothing about the content is logged."""
    data = text.encode()
    mounted_here = None
    directory = drive.get("mountpoint")
    if not directory:
        mounted_here = pathlib.Path(subprocess.run(
            ["mktemp", "-d", "/run/appmage/key-drive.XXXXXX"], capture_output=True, text=True, check=True, timeout=10,
        ).stdout.strip())
        mounted = subprocess.run(["mount", "-o", "nodev,nosuid,noexec", drive["device"], str(mounted_here)],
                                 capture_output=True, check=False, timeout=60)
        if mounted.returncode != 0:
            mounted_here.rmdir()
            raise InstallerError("KEY_DRIVE_UNWRITABLE", "The drive could not be opened.")
        directory = str(mounted_here)
    released = True
    try:
        path = None
        for attempt in range(1, 100):
            candidate = pathlib.Path(directory) / (f"{stem}.txt" if attempt == 1 else f"{stem}-{attempt}.txt")
            try:
                fd = appmage_modes.create(candidate, 0o644)  # the person opens it on another computer
            except FileExistsError:
                continue
            except OSError:
                raise InstallerError("KEY_DRIVE_UNWRITABLE", "The file could not be created on the drive.") from None
            path = candidate
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
            except OSError:
                path.unlink(missing_ok=True)
                raise InstallerError("KEY_DRIVE_UNWRITABLE", "The file could not be written to the drive.") from None
            break
        if path is None:
            raise InstallerError("KEY_DRIVE_UNWRITABLE", "No free file name on the drive.")
        try:
            _fsync_dir(directory)
        except OSError:
            pass
        try:
            same = path.read_bytes() == data
        except OSError:
            same = False
        if not same:
            path.unlink(missing_ok=True)
            raise InstallerError("KEY_DRIVE_VERIFY_FAILED", "The saved file did not read back the same.")
        name = path.name
    finally:
        if mounted_here is not None:
            unmounted = subprocess.run(["umount", str(mounted_here)], capture_output=True, check=False, timeout=60)
            if unmounted.returncode == 0:
                try:
                    mounted_here.rmdir()
                except OSError:
                    pass
            else:
                released = False
    return name, released


def typed_recovery_key(profile_json):
    """profile "recoveryKey" as typed (reinstall-keep on an encrypted drive), or None. Never
    logged; kept_recovery_key() normalizes and checks it."""
    try:
        value = json.loads(str(profile_json)).get("recoveryKey")
    except (TypeError, ValueError, AttributeError):
        return None
    return value if isinstance(value, str) and value.strip() else None


def plan_reply(plan, key):
    """A plan as the installer UI gets it. This computer's recovery key
    (disk-encryption-and-home-storage.md §5.2) is made with the plan when the var is to be
    encrypted, so the person can see it on Review before anything is written
    (the service stops itself after a successful install; a key made during
    the install could never be shown). It is only in this reply and in
    memory until the install stores the root-only copy on the encrypted
    volume: never in the plan's logs, progress file or argv. No key, no
    field."""
    return json.dumps({**plan, **({"recoveryKey": key} if key else {})})


def provision_first_person(var_mount, profile, password, account=None, carry=None):
    """The one place every disk install (erase, coexist, reinstall) hands the
    first person to the installed system: their home is created on the
    target now, while they are present (§22.5). There is no other path:
    a failure fails the install."""
    staged = create_first_home_on_target(var_mount, profile, password, account, carry_that_fits(var_mount, carry))
    write_install_join_approval(var_mount, account, FIRST_UID)
    return staged


# What a carry must leave free on the target's var after it is copied (disk-encryption-and-home-storage.md §5.5: the home
# shares var, so the target's real free space, not a home size, bounds it).
CARRY_FREE_RESERVE_BYTES = 2 * 1024 ** 3


def carry_that_fits(var_mount, carry):
    """CARRY when its files fit the target var's real free space with
    CARRY_FREE_RESERVE_BYTES to spare; otherwise only its settings (the files
    are left out, never a failed install). The 8 GB "Your files" limit was
    checked when the plan was made (carried_files)."""
    if not carry or not carry.get("folders"):
        return carry
    try:
        free = shutil.disk_usage(var_mount).free
    except OSError as error:
        disk_protection.log_failure("reading the target's free space", error)
        free = 0
    if int(carry.get("bytes") or 0) + CARRY_FREE_RESERVE_BYTES <= free:
        return carry
    LOG.warning("the files saved while trying do not fit the target's free space; they are left out")
    kept = {key: value for key, value in carry.items() if key not in ("folders", "bytes", "home")}
    return kept or None


def ensure_var_subvolumes(var_mount_dir):
    """Make every path in VAR_SUBVOLUME_PATHS a real Btrfs subvolume under
    the given mounted var filesystem -- creating it fresh, or promoting
    it in place (preserving content) if it already exists as a plain
    directory. Must run before systemd-tmpfiles ever touches this
    filesystem for real (its own `v`/`h` lines for these same paths are
    safe no-ops once the real subvolume already exists -- they just apply
    mode/NOCOW to it)."""
    var_mount_dir = pathlib.Path(var_mount_dir)
    for relative in VAR_SUBVOLUME_PATHS:
        target = var_mount_dir / relative
        if target.exists():
            if _is_btrfs_subvolume(target):
                continue
            # Promotion reflinks the old content in (cp --reflink=always),
            # which Btrfs refuses into a No_COW file, so +C goes on after.
            _promote_to_subvolume(target)
            if relative in VAR_NOCOW_SUBVOLUME_PATHS:
                # Every directory, not just the top: a file inherits +C from the directory it
                # is created in, and the promoted content already has its own (CoW)
                # directories, such as cache/appmage/users/<uid> (2026-12-17 portable install).
                for directory, _dirs, _files in os.walk(target):
                    _set_nocow(directory)
            continue
        for above in reversed(pathlib.PurePath(relative).parents[:-1]):
            if not (var_mount_dir / above).exists():
                appmage_modes.folder(var_mount_dir / above, VAR_FOLDER_MODES[str(above)])
        subprocess.run(["btrfs", "subvolume", "create", str(target)], check=True, timeout=30)
        os.chmod(target, VAR_FOLDER_MODES[relative])
        if relative in VAR_NOCOW_SUBVOLUME_PATHS:
            _set_nocow(target)
    # /var/tmp is a tmpfs mount point on every boot (appmage-portable-write-policy.sh), and
    # no copy brings the directory: the live medium's own /var/tmp is that tmpfs, and the
    # portable flush excludes it. Without it the mount, and that unit, failed on the first
    # boot of a coexist install (end-to-end test, 2026-12-17).
    tmp = var_mount_dir / "tmp"
    if not tmp.exists():
        appmage_modes.folder(tmp, 0o1777)


class _StepTimer:
    """Prints `portable-setup: <step> took Ns` to stderr (-> the journal)
    for each `with timer.step("..."):` block. Portable setup used to be a
    couple of seconds and regressed as live-session state grew (the
    commit_var_to_disk rsync); this makes it obvious which step is
    slow, in the field and in the e2e test."""
    def __init__(self, tag):
        self.tag = tag
        self.total = 0.0

    def step(self, name):
        return self._Ctx(self, name)

    class _Ctx:
        def __init__(self, owner, name):
            self.owner, self.name = owner, name

        def __enter__(self):
            self.t0 = time.monotonic()
            return self

        def __exit__(self, *exc):
            dt = time.monotonic() - self.t0
            self.owner.total += dt
            print(f"{self.owner.tag}: {self.name} took {dt:.1f}s", file=sys.stderr, flush=True)
            return False


# 64 GB is the next common stick size above portable_required_bytes() (about 42.4 GB).
PORTABLE_DRIVE_TOO_SMALL_MESSAGE = "This USB drive is too small to install on. Use one of at least 64 GB."
LIVE_REPART_DEFINITIONS = "/usr/lib/appmage/live-repart.d"


def portable_repart_partitions():
    """Partition types portable setup asks systemd-repart to handle. The
    release image no longer ships update slot B (a flash would write it as
    6 GiB of zeros): when the medium has none, repart creates two 10 GiB
    update slots, B and C, each with its verity slot
    (live-repart.d/16..19-*.conf), next to growing var. The flashed root A is
    minimized and can never grow, so the update engine alternates between the
    two largest slots and A runs only until the first update. A medium that
    already has slot B (dev images) only grows var; matching its existing B
    to a 10 GiB definition would fail."""
    if live_disk_partitions().get("rootB"):
        return "var"
    return "root,root-verity,var"


def prepare_portable_partitions():
    """Grow var (to at least 15 GiB) and create slots B and C when missing, in place:
    no existing partition moves or is rewritten, and the new ones are empty.
    Fails with a plain message when the drive is too small, instead of
    leaving a 100 MiB var that cannot hold anyone's files."""
    result = subprocess.run(
        ["systemd-repart", "--dry-run=no", f"--definitions={LIVE_REPART_DEFINITIONS}",
         f"--include-partitions={portable_repart_partitions()}"],
        capture_output=True, text=True, check=False, timeout=300,
    )
    if result.returncode:
        detail = (result.stderr or result.stdout or "").strip()
        print(f"portable-setup: systemd-repart failed: {detail}", file=sys.stderr, flush=True)
        if "Can't fit" in detail or "free space" in detail:
            raise InstallerError("PORTABLE_DRIVE_TOO_SMALL", PORTABLE_DRIVE_TOO_SMALL_MESSAGE)
        raise InstallerError("PORTABLE_STORAGE_FAILED", "Could not prepare this USB drive's storage.")


def grow_portable_var():
    """Grow the drive's var file system to its (just grown) partition and
    return its mountpoint. systemd-repart grows the partition only; the btrfs
    inside keeps its flashed size (~100 MiB) until it is resized, and the
    homes share this file system's space. Idempotent: `resize max` on a
    file system that already fills its partition changes nothing."""
    if not os.path.ismount(LIVE_VAR_BACKING):
        raise InstallerError("PORTABLE_STORAGE_FAILED", f"{LIVE_VAR_BACKING} is not mounted")
    result = subprocess.run(["btrfs", "filesystem", "resize", "max", str(LIVE_VAR_BACKING)],
                            capture_output=True, text=True, check=False, timeout=120)
    if result.returncode:
        detail = (result.stderr or result.stdout or "").strip()[:300]
        raise InstallerError("PORTABLE_STORAGE_FAILED", f"growing the var file system failed: {detail}")
    return LIVE_VAR_BACKING


def mount_source(path):
    """The block device behind a mountpoint (for measured()); the path itself when unknown."""
    try:
        found = subprocess.run(["findmnt", "-n", "-v", "-o", "SOURCE", "--mountpoint", str(path)],
                               capture_output=True, text=True, check=False, timeout=10)
        return (found.stdout or "").strip() or str(path)
    except (OSError, subprocess.TimeoutExpired):
        return str(path)


def var_flush_bytes(username):
    """What commit_var_to_disk() is about to copy, from a dry run of the same rsync; 0 when unknown
    (the phase then counts as small work)."""
    try:
        listing = subprocess.run(var_flush_command(LIVE_VAR_BACKING, portable_flush_keep(username)) + ["--dry-run"],
                                 capture_output=True, text=True, check=False, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return 0
    found = re.search(r"Total transferred file size: ([\d,.]+)", listing.stdout or "")
    return int(re.sub(r"\D", "", found.group(1))) if found else 0


def portable_flush_keep(username):
    """What only the drive's var holds once the first person was created there (commit_var_to_disk
    keep=): the home, homed's record directory with the drive's own signing key pair
    (the live session's homed keys must not replace it, or the record no longer verifies), and the
    first-boot checkpoint."""
    return (f"home/{username}.homedir", "lib/systemd/home",
            "lib/appmage/provisioning/firstboot-provision.json")


def persist_live_settings(profile):
    """The settings the drive keeps from this live session, written to the live /var
    (and /etc, which lives in it) right before it is flushed to the drive: system
    settings, the live account locked, the portable-USB marker, no autologin."""
    subprocess.run(["hostnamectl", "set-hostname", profile["computerName"]], check=False, timeout=15)
    subprocess.run(["timedatectl", "set-timezone", profile["timezone"]], check=False, timeout=15)
    subprocess.run(["localectl", "set-locale", *locale_assignments(profile)], check=False, timeout=15)
    subprocess.run(keymap_command(profile), check=False, timeout=15)
    pathlib.Path("/var/lib/appmage/live-var-baseline.tar").unlink(missing_ok=True)

    # Persist the policy decision and enforce it through the normal account
    # database rather than pinning a historical copy of the entire shadow file.
    account_policy = pathlib.Path("/var/lib/appmage/provisioning/live-account-disabled")
    appmage_modes.folder(account_policy.parent, 0o755)
    account_policy.write_text("appmage\n")
    os.chmod(account_policy, 0o600)
    subprocess.run(["usermod", "--lock", "appmage"], check=False, timeout=15)
    subprocess.run(["loginctl", "disable-linger", "appmage"], check=False, timeout=15)
    pathlib.Path("/var/lib/systemd/linger/appmage").unlink(missing_ok=True)

    # Portable-USB marker. appmage-portable-write-policy.sh treats
    # it as one "slow device" signal (next to the USB/MMC/rotational sysfs
    # checks it makes every boot) and then caps dirty page cache for the var
    # device and selects BFQ. A real disk install never reaches this
    # function (ExecutePlan's disk-install path is separate). Also read by
    # appmage-authzd for RBAC-mode signalling.
    portable_marker = pathlib.Path("/var/lib/appmage/provisioning/portable-usb-mode")
    portable_marker.write_text("")
    os.chmod(portable_marker, 0o644)

    disable_greetd_initial_session()


def apply_portable_profile(plan, password):
    """Turn the current live medium into persistent portable media.

    The first person is created the way every disk install creates them
    (provision_first_person: the installer's own homed, a subvolume home,
    verified, resumable), on the drive's var file system right after it is
    grown -- never in the live session's RAM-backed /var. The drive is never
    encrypted (protected-install design). Order:

    1. grow the var partition (repart) and its file system (resize max);
    2. the person's home on the drive's var (nothing in the live session is
       changed before this; a failure leaves it as it was);
    3. live settings, then flush the live /var to the drive, keeping what
       step 2 made there;
    4. only after a complete flush, installed.json on the drive (and the
       live /var): a failure before that leaves a drive that still starts
       the live session.

    Every step is safe to repeat from the same drive: repart and resize are
    idempotent, and a home already made by this installation is resumed by
    verification (create_first_home_on_target)."""
    if not is_live():
        raise InstallerError("PORTABLE_UNAVAILABLE", "Portable setup is only available from live media.")
    profile = plan["profile"]
    timer = _StepTimer("portable-setup")
    progress = new_progress()
    flush_bytes = var_flush_bytes(profile["username"])
    progress.plan([Phase("storage", "Preparing storage", SMALL_WORK),
                   Phase("account", "Creating your account", carried_bytes(plan) + SMALL_WORK),
                   Phase("session", "Saving your session to the drive", flush_bytes + SMALL_WORK),
                   Phase("setup", "Finishing setup", SMALL_WORK)])
    with timer.step("grow var partition"):
        progress.start("storage")
        prepare_portable_partitions()
        var_backing = grow_portable_var()
    with timer.step("create user account (homectl)"):
        # home and the other subvolumes exist before the home image is made in them.
        ensure_var_subvolumes(var_backing)
        # A plain subvolume home in the drive's shared space: a portable USB is never
        # encrypted (protected-install design).
        with measured(progress, "account", mount_source(var_backing), carried_bytes(plan) + SMALL_WORK):
            provision_first_person(var_backing, profile, password, plan.get("_account"), plan.get("_carry"))
            flush_filesystem(var_backing)
    persist_live_settings(profile)
    with timer.step("establish var subvolumes + flush /var to disk"):
        # Subvolumes are created empty (prepare=) so the rsync just fills
        # them -- avoids rsync writing plain dirs that then get promoted
        # (i.e. copied a second time). See commit_var_to_disk()'s docstring.
        with measured(progress, "session", mount_source(var_backing), flush_bytes + SMALL_WORK):
            var_backing = commit_var_to_disk(prepare=ensure_var_subvolumes, keep=portable_flush_keep(profile["username"]))
    with timer.step("reconcile var subvolumes"):
        progress.start("setup")
        # Cheap now -- everything is already a subvolume, this just
        # catches any path rsync happened to (re)create as a plain dir.
        ensure_var_subvolumes(var_backing)
        # The drive starts as an installed system only from here on: its
        # /var is complete and the first person's home is verified on it.
        marked = subprocess.run([MARK_INSTALLED, str(var_backing)], env={**os.environ, "APPMAGE_INSTALL_SOURCE": "portable"},
                                capture_output=True, text=True, check=False, timeout=15)
        if marked.returncode:
            raise InstallerError("PORTABLE_STORAGE_FAILED", f"marking the drive installed failed: {(marked.stderr or '').strip()[:300]}")
        subprocess.run([MARK_INSTALLED], env={**os.environ, "APPMAGE_INSTALL_SOURCE": "portable"},
                       capture_output=True, check=False, timeout=15)
        progress.update(0.5, FLUSHING)
        flush_filesystem(var_backing)
        progress.done()
    print(f"portable-setup: total {timer.total:.1f}s", file=sys.stderr, flush=True)
    result = {"success": True, "rebootRequired": True, "username": profile["username"]}
    progress.finish(result)
    retire_installer_service()
    return result


def first_setup(credential):
    """Set this computer up in place before anyone sees a desktop (installation-and-cloud-init.md §14).

    CREDENTIAL is a file with the same profile CreatePortablePlan takes, password included. Whoever
    started this virtual machine handed it over as a systemd credential, so it exists in memory only.
    The work is apply_portable_profile, the setup every USB drive gets: repeatable from the start until
    the drive is marked installed, and after that this never runs again. How far it is and how it ended
    stand in the progress file. Returns the exit status; the restart belongs to the caller."""
    clear_execution_progress()
    try:
        try:
            raw = pathlib.Path(credential).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as error:
            raise InstallerError("PROFILE_INCOMPLETE", "The setup values cannot be read.") from error
        profile, password = validated_profile(raw, require_password=True)
        eligibility = portable_media_status()
        if not eligibility["available"]:
            code = "PORTABLE_DRIVE_TOO_SMALL" if eligibility["reason"] == "drive-too-small" else "PORTABLE_UNAVAILABLE"
            raise InstallerError(code, f"Setup in place is unavailable: {eligibility['reason']}.")
        apply_portable_profile({"profile": profile}, password)
    except Exception as error:  # every end has to be in the progress file: the window outside waits for it
        execution_failed(error)
        return 1
    return 0


INSTALLER_RETIRE_DELAY_SEC = 120


def retire_installer_service():
    """After an install: no further boot starts this service, but it keeps answering for a
    while so the installer window reads the final "complete" progress. Stopping it at once
    raced the window's 0.8 s progress poll and showed "Lost contact with the installer" for an
    install that had succeeded (a manual test, 2026-12-17). A transient timer stops it
    later; a reboot (the usual next step) ends it sooner.

    Never raises: the install is done by now. On a slow computer "disable" reloaded the service manager for
    longer than its 15 seconds, and the finished install was shown as failed (2026-12-25). No reload is needed."""
    for command in (["systemctl", "--no-reload", "disable", "appmage-installerd.service"],
                    ["systemd-run", "--quiet", "--collect", "--unit=appmage-installerd-retire",
                     f"--on-active={INSTALLER_RETIRE_DELAY_SEC}", "--timer-property=AccuracySec=1s",
                     "systemctl", "stop", "appmage-installerd.service"]):
        try:
            subprocess.run(command, check=False, timeout=60)
        except (OSError, subprocess.SubprocessError) as error:
            logging.getLogger("appmage-installerd").error("after the installation: %s", error)


# ── The encrypted var of a protected install (disk-encryption-and-home-storage.md §5.2) ──

PROTECT_STEP_LABEL = "Protecting your data"
# §9: repart (its copy and the TPM enrollment) has an install-step deadline of 30 minutes.
REPART_DEADLINE_S = 30 * 60
INSTALL_VAR_MAPPER = "appmage-install-var"


def plan_is_protected(plan):
    return bool((plan.get("encryption") or {}).get("enabled")) and bool(plan.get("_recoveryKey"))


def var_partitions_on(disk_path):
    """Partitions of DISK_PATH with the var GPT type, by device path."""
    listing = command_json(["lsblk", "--json", "--output", "PATH,TYPE,PARTTYPE,PARTLABEL", str(disk_path)])
    return [entry.get("path") for entry in _flatten_blockdevices(listing.get("blockdevices"))
            if entry.get("type") == "part" and str(entry.get("parttype") or "").lower() == _VAR_PARTTYPE]


@contextlib.contextmanager
def read_only_source_var(device):
    """The medium's pristine var partition (the same source the unprotected
    path dd's), mounted read-only under /run/appmage, never the live tmpfs
    /var. When it is already mounted (the live var backing) it is bound and
    remounted read-only, since the kernel refuses a second mount with another
    read-only state."""
    with disk_protection.scratch_dir("source-var.") as mount:
        already = existing_mountpoint(device)
        if already:
            subprocess.run(["mount", "--bind", already, str(mount)], check=True, timeout=30)
            remount = subprocess.run(["mount", "-o", "remount,bind,ro", str(mount)], capture_output=True, check=False, timeout=30)
            if remount.returncode != 0:
                subprocess.run(["umount", str(mount)], capture_output=True, check=False, timeout=30)
                raise disk_protection.DiskProtectionError("source-var", "read-only bind failed")
        else:
            subprocess.run(["mount", "-t", "btrfs", "-o", "ro", str(device), str(mount)], check=True, timeout=60)
        try:
            yield mount
        finally:
            subprocess.run(["umount", str(mount)], capture_output=True, check=False, timeout=60)


# systemd-repart (257-262, make_copy_files_denylist) always resolves the API
# file system names proc, sys, dev, tmp, run and var/tmp under --copy-source with
# CHASE_PREFIX_ROOT and tolerates only "missing". A var tree's own "run -> ../run"
# resolves back to itself inside that root, so repart stopped with "Failed to stat
# source file '<source>/run': Too many levels of symbolic links" (end-to-end test VM,
# 2026-12-17). The copy therefore reads the medium's var through a read-only
# overlay whose top layer hides those names when they are symlinks. The installed
# system's systemd-tmpfiles (var.conf: L /var/run - - - - ../run) makes /var/run
# again at its first boot.
REPART_LOOPING_NAMES = ("run", "proc", "sys", "dev", "tmp")


@contextlib.contextmanager
def repart_copy_view(source):
    """SOURCE as repart may read it: itself when none of REPART_LOOPING_NAMES is a
    symlink at its top, else a read-only overlay with those symlinks whited out."""
    source = pathlib.Path(source)
    hidden = [name for name in REPART_LOOPING_NAMES if (source / name).is_symlink()]
    if not hidden:
        yield source
        return
    with disk_protection.scratch_dir("repart-view.") as scratch:
        mask, view = scratch / "mask", scratch / "view"
        for folder in (mask, view):
            appmage_modes.folder(folder, 0o755)   # repart gives the new /var the mask's mode
        for name in hidden:
            os.mknod(mask / name, stat.S_IFCHR | 0o000, os.makedev(0, 0))   # an overlayfs whiteout
        subprocess.run(["mount", "-t", "overlay", "overlay", "-o", f"ro,lowerdir={mask}:{source}", str(view)],
                       check=True, timeout=30)
        try:
            yield view
        finally:
            subprocess.run(["umount", str(view)], capture_output=True, check=False, timeout=60)


def run_repart_with_progress(command, disk_path, expected_bytes, progress):
    """systemd-repart as the "protect" phase: the bytes written to the target
    drive (/proc/diskstats) against what the copy holds. Output goes to a
    scratch file under /run/appmage, read only for the (redacted) failure
    log; the key is in a file, never argv, so it can't be in there."""
    meter = WriteMeter(device_name(disk_path), expected_bytes)
    progress.start("protect")
    with tempfile.TemporaryFile(dir=disk_protection.SCRATCH_ROOT) as output:
        process = subprocess.Popen(command, stdout=output, stderr=output)
        deadline = time.monotonic() + REPART_DEADLINE_S
        try:
            while process.poll() is None:
                if time.monotonic() > deadline:
                    process.kill()
                    process.wait(timeout=30)
                    raise disk_protection.DiskProtectionError("repart", "deadline")
                fraction = meter.fraction()
                if fraction:
                    progress.update(fraction, WRITING if fraction < 1 else FLUSHING)
                time.sleep(0.5)
        except BaseException:
            if process.poll() is None:
                process.kill()
            raise
        if process.returncode != 0:
            output.seek(0)
            disk_protection.log_failure("systemd-repart", returncode=process.returncode,
                                        stderr=output.read().decode(errors="replace")[-2000:])
            raise disk_protection.DiskProtectionError("repart", f"exit {process.returncode}")
    progress.done()


def create_protected_var(disk_path, key, *, source_device, partuuid, size_bytes, language, progress):
    """§5.2 steps 2-3: systemd-repart creates the var partition in the range
    sgdisk left free, as LUKS2 with the recovery KEY as its key-file slot and
    a TPM2 slot (signed PCR 11 policy + PCR 12; never PCR 7), formatted btrfs and
    filled from the medium's var read-only. Then the recovery slot gets its
    systemd-recovery token and the prompt language its token. Returns the
    new var partition. Any failure is ENCRYPTION_SETUP_FAILED, never a silent
    unencrypted retry (First-Run rule)."""
    try:
        if var_partitions_on(disk_path):
            raise disk_protection.DiskProtectionError("repart", "a var partition already exists on the target")
        public_key = disk_protection.pcr_public_key()
        if not public_key:
            raise disk_protection.DiskProtectionError("repart", "no disk-unlock PCR public key in this image")
        with disk_protection.scratch_dir("install-repart.") as definitions, \
                read_only_source_var(source_device) as source_var, \
                repart_copy_view(source_var) as source, \
                disk_protection.secret_file(key.encode()) as key_file:
            (definitions / "50-var.conf").write_text(disk_protection.repart_definition(
                partuuid, size_bytes, generated=recovery_key.is_generated(key)))
            expected = shutil.disk_usage(str(source_var)).used
            run_repart_with_progress(disk_protection.repart_command(definitions, source, key_file, disk_path, public_key),
                                     disk_path, expected, progress)
        reread_partition_table(disk_path)
        subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
        created = var_partitions_on(disk_path)
        if len(created) != 1:
            raise disk_protection.DiskProtectionError("repart", f"{len(created)} var partitions after repart")
        disk_protection.finish_tokens(created[0], language)
        return created[0]
    except InstallerError:
        raise
    except disk_protection.DiskProtectionError as error:
        LOG.error("encryption setup failed at %s", error.step)
        raise InstallerError("ENCRYPTION_SETUP_FAILED", f"encryption setup failed at {error.step}") from None
    except (OSError, subprocess.SubprocessError, ValueError) as error:
        disk_protection.log_failure("encryption setup", error)
        raise InstallerError("ENCRYPTION_SETUP_FAILED", f"encryption setup failed: {type(error).__name__}") from None


@contextlib.contextmanager
def protected_var_mounted(var_device, key, prefix):
    """The new (or kept) encrypted var opened with the recovery KEY (stdin
    only) and mounted under /run/appmage; unmounted and closed on exit."""
    try:
        mapper = open_luks(var_device, key, read_only=False, name=f"{INSTALL_VAR_MAPPER}-{uuid.uuid4().hex[:6]}")
    except InstallerError as error:
        LOG.error("opening the encrypted var failed (%s)", error.code)
        raise InstallerError("ENCRYPTION_SETUP_FAILED", "the encrypted var could not be opened") from None
    try:
        with disk_protection.scratch_dir(prefix) as mount:
            subprocess.run(["mount", "-t", "btrfs", "-o", "compress=zstd", str(mapper), str(mount)], check=True, timeout=60)
            try:
                yield mount
            finally:
                subprocess.run(["umount", str(mount)], capture_output=True, check=False, timeout=120)
    finally:
        close_luks(mapper)


def enable_simple_quotas(var_mount):
    """§5.7: simple quotas from the start, so home folder limits count
    accurately and homed stays on squota (it only turns full qgroups on when
    quotas are off). Limits are optional, so a failure only logs."""
    try:
        result = subprocess.run(["btrfs", "quota", "enable", "--simple", str(var_mount)],
                                capture_output=True, text=True, check=False, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as error:
        disk_protection.log_failure("btrfs quota enable --simple", error)
        return False
    if result.returncode != 0:
        disk_protection.log_failure("btrfs quota enable --simple", returncode=result.returncode, stderr=result.stderr)
    return result.returncode == 0


def record_disk_protection(var_mount, plan, disk_path):
    """The new var's disk-protection record (§5.2 step 4, §5.8): on a protected
    install the root-only recovery-key copy and state.json "encrypted"; on
    an unprotected one state.json with why it isn't. Simple quotas on both."""
    enable_simple_quotas(var_mount)
    if plan_is_protected(plan):
        disk_protection.store_recovery_key(var_mount, plan["_recoveryKey"])
        disk_protection.write_state(var_mount, disk_protection.installed_state(
            True, secure_boot=disk_protection.secure_boot_enabled()))
    else:
        reason = (plan.get("encryption") or {}).get("reason") or "no-tpm"
        disk_protection.write_state(var_mount, disk_protection.installed_state(False, reason))
        # A boot partition kept from an encrypted install must not keep its record: the initrd would
        # refuse this install.
        listing = subprocess.run(["lsblk", "--noheadings", "--output", "PARTUUID", str(disk_path)],
                                 capture_output=True, text=True, check=True, timeout=30).stdout
        disk_protection.forget_encrypted_installs(listing.split())


def zap_failed_protected_disk(disk_path):
    """An erase install whose encryption could not be set up is left erased,
    so nothing half-protected boots (§6). Best effort; the failure stands."""
    try:
        subprocess.run(["sgdisk", "--zap-all", str(disk_path)], capture_output=True, check=False, timeout=60)
        subprocess.run(["blockdev", "--rereadpt", str(disk_path)], capture_output=True, check=False, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as error:
        disk_protection.log_failure("zap after failed encryption", error)


def _pem_body(text):
    return "".join(line.strip() for line in str(text).splitlines() if line.strip() and not line.startswith("-----"))


def kept_tpm_key_current(var_device, public_key_path):
    """The kept var's TPM2 slot is bound to this medium's PCR public key (an
    unchanged signing key, §5.2 "Reinstall, keep my files"). Unknown counts
    as not current, so the slot is enrolled again."""
    try:
        metadata = disk_protection.luks_metadata(var_device)
        live = _pem_body(pathlib.Path(public_key_path).read_text())
    except (disk_protection.DiskProtectionError, OSError):
        return False
    for token in (metadata.get("tokens") or {}).values():
        if token.get("type") != "systemd-tpm2":
            continue
        stored = str(token.get("tpm2_pubkey") or "")
        try:
            decoded = base64.b64decode(stored).decode()
        except (ValueError, UnicodeDecodeError):
            decoded = ""
        if live and (_pem_body(decoded) == live or stored == live):
            return True
    return False


def refresh_kept_tpm_slot(var_device, key, state=None):
    """Re-enroll the kept var's TPM2 slot when this medium is signed with
    another PCR key (key rotation, §7); otherwise the slots stay untouched.
    Never on a drive reported lost (STATE, the kept state.json): it stays
    recovery-key-only until an administrator turns automatic unlock back on
    in Settings, the same rule as the boot re-seal (§5.6)."""
    if (state or {}).get("lost"):
        LOG.info("kept drive was reported lost: automatic unlock stays off")
        return False
    public_key = disk_protection.pcr_public_key()
    if not public_key or kept_tpm_key_current(var_device, public_key):
        return False
    try:
        with disk_protection.secret_file(key.encode()) as key_file:
            disk_protection.run_reseal_commands(var_device, key_file, public_key)
    except disk_protection.DiskProtectionError:
        LOG.error("re-enroll kept TPM2 slot failed")
        raise InstallerError("ENCRYPTION_SETUP_FAILED", "the kept drive's automatic unlock could not be set up again") from None
    return True


def establish_new_var(tmp_mount, plan, password, disk_path):
    """What a fresh var on a shared drive gets before its first start: the subvolumes
    (ensure_var_subvolumes, before anything else writes into it), the installed marker, Wi-Fi,
    the first person and the disk-protection record."""
    ensure_var_subvolumes(tmp_mount)
    subprocess.run(
        ["/usr/lib/appmage/appmage-mark-installed", str(tmp_mount)],
        env={**os.environ, "APPMAGE_INSTALL_SOURCE": "coexist"},
        check=True, timeout=15,
    )
    copy_wifi_credentials(tmp_mount)
    provision_first_person(tmp_mount, plan["profile"], password, plan.get("_account"), plan.get("_carry"))
    record_disk_protection(tmp_mount, plan, disk_path)
    flush_filesystem(tmp_mount)


@contextlib.contextmanager
def new_var_mounted(var_device):
    """An unencrypted var made on VAR_DEVICE and mounted under /run/appmage."""
    # foreign-fs: AppMageOS's own data partition, made by this run
    subprocess.run(["mkfs.btrfs", "-f", "-L", "var", var_device], check=True, timeout=120)
    tmp_mount = pathlib.Path(subprocess.run(
        ["mktemp", "-d", "/run/appmage/coexist-var-mount.XXXXXX"],
        capture_output=True, text=True, check=True, timeout=10,
    ).stdout.strip())
    try:
        subprocess.run(["mount", "-t", "btrfs", var_device, str(tmp_mount)], check=True, timeout=30)
        yield tmp_mount
    finally:
        subprocess.run(["umount", str(tmp_mount)], check=False, timeout=30)
        tmp_mount.rmdir()


def execute_coexist_install(plan, password):
    """Optionally shrinks an existing partition first (filesystem-level
    shrink, verified-clean via --check/fsck, then the GPT entry itself),
    then creates new partitions inside the target disk's existing GPT
    (never touching the other OS's own partitions), writes the extracted
    root image into the new root partition, formats+mounts a fresh var
    partition, marks it installed, writes firstboot provisioning, and
    merges AppMageOS's own boot entries into the existing shared ESP.
    Re-validates disk identity, the shrink target, and free space against
    a fresh inventory() call rather than trusting the plan's snapshot,
    exactly like the erase-install path already does.
    """
    progress = new_progress()
    disks = inventory()
    current = next((disk for disk in disks if disk["stableId"] == plan["target"]["stableId"]), None)
    if not current or current["path"] != plan["target"]["path"] or current["path"] in source_disks():
        raise InstallerError("TARGET_CHANGED", "The target identity changed after planning.")
    esp_path = find_existing_esp(current["children"])
    if not esp_path or esp_path != plan["esp"]["partition"]:
        raise InstallerError("TARGET_CHANGED", "The EFI System Partition changed after planning.")
    source = live_coexist_source()
    root_change = next(c for c in plan["changes"] if c.get("type") == "root")
    root_b_change = next(c for c in plan["changes"] if c.get("type") == "root-b")
    root_b_verity_change = next((c for c in plan["changes"] if c.get("type") == "root-b-verity"), None)
    root_verity_change = next((c for c in plan["changes"] if c.get("type") == "root-verity"), None)
    var_change = next(c for c in plan["changes"] if c.get("type") == "var")
    xbootldr_change = next(c for c in plan["changes"] if c.get("type") == "xbootldr")
    shrink_change = next((c for c in plan["changes"] if c.get("action") == "shrink"), None)
    root_bytes, var_bytes = root_change["sizeBytes"], var_change["sizeBytes"]
    root_b_bytes = root_b_change["sizeBytes"]
    root_b_verity_bytes = root_b_verity_change["sizeBytes"] if root_b_verity_change else 0
    xbootldr_bytes = xbootldr_change["sizeBytes"]
    if root_bytes < source["rootBytes"]:
        raise RuntimeError("The live root partition no longer fits the planned root partition size.")

    disk_path = current["path"]
    protected = plan_is_protected(plan)
    boot_bytes = boot_files_bytes(source["espPartition"])
    progress.plan([
        # What a shrink has to move isn't known beforehand, so it has a fixed share.
        Phase("check", "Checking the other system", SMALL_WORK),
        *([Phase("shrink", "Shrinking existing partition", SHRINK_WORK)] if shrink_change else []),
        Phase("partition", "Creating partitions", SMALL_WORK),
        *system_copy_phases(source),
        *storage_phases(protected, (live_disk_partitions()["var"].get("size") or 0) if protected else 0),
        *closing_phases(plan, boot_bytes)])
    # The plan counted free space to the end of the disk: a backup GPT short of it is
    # moved there before anything else is written (relocate_backup_gpt).
    relocate = any(c.get("action") == "relocate-backup-gpt" for c in plan["changes"])
    gpt_backup = current.get("gptBackup")
    if gpt_backup == "beyond-end" or (gpt_backup == "misplaced" and not relocate):
        raise InstallerError("TARGET_CHANGED", "The disk's partition table changed after planning.")
    # Before the first write: a refusal leaves the disk as it was.
    progress.start("check")
    refuse_unsafe_drive(current, disks, partitions_of(current), esp_path=esp_path,
                        confirmed=plan.get("otherSystemShutDown") is True, gone=plan.get("hibernatedSystemGone") is True)
    if shrink_change:
        same = next((part for part in partitions_of(current) if part["path"] == shrink_change["partition"]), {})
        if not shrink_change.get("partuuid") or same.get("partuuid") != shrink_change["partuuid"]:
            raise InstallerError("TARGET_CHANGED", "Another partition is where the one selected for shrinking was.")
    refuse_space_in_pieces(disk_path, plan["changes"], protected)
    if shrink_change:
        other_systems.refuse_unsafe_shrink(shrink_change["partition"], shrink_change["fstype"], shrink_change["toBytes"])
    if gpt_backup == "misplaced":
        relocate_backup_gpt(disk_path)
        current = next((disk for disk in inventory() if disk["stableId"] == plan["target"]["stableId"]), None)
        if not current or current["path"] != disk_path:
            raise InstallerError("TARGET_CHANGED", "The target identity changed after planning.")
    if shrink_change:
        shrink_device = shrink_change["partition"]
        child = next((c for c in current["children"] if c.get("path") == shrink_device and c.get("type") == "part"), None)
        if not child:
            raise InstallerError("TARGET_CHANGED", "The partition selected for shrinking is no longer present.")
        if child.get("mountpoints") and any(child.get("mountpoints")):
            raise InstallerError("SHRINK_PARTITION_IN_USE", "The partition selected for shrinking is currently mounted.")
        current_bytes = int(child.get("size") or 0)
        if shrink_change["toBytes"] >= current_bytes:
            raise InstallerError("TARGET_CHANGED", "The partition selected for shrinking has changed size since planning.")
        # Pre-flight GPT health check: confirmed live 2026-09-06 that a
        # disk with an already-inconsistent backup GPT header (unrelated
        # to anything this installer does -- a pre-existing condition)
        # made a subsequent partition-table write behave unpredictably.
        # resize_gpt_partition() is now a single atomic sgdisk write (see
        # its own docstring), so this can no longer strand a partition
        # half-deleted the way it once did -- but there's still no reason
        # to attempt writing into a table already known to be unhealthy
        # when it's this cheap to check and fail with a clear, actionable
        # message first instead.
        verify = subprocess.run(["sgdisk", "--verify", disk_path], capture_output=True, text=True, timeout=30, check=False)
        if verify.returncode != 0:
            raise InstallerError(
                "PARTITION_TABLE_DAMAGED",
                "This disk's partition table has existing inconsistencies and refuses a safe resize. "
                "Run 'sgdisk --verify " + disk_path + "' from a terminal (or a partition-table repair tool "
                "like TestDisk) to diagnose and fix it, then try again."
            )
        progress.start("shrink")
        shrink_partition_filesystem(shrink_device, shrink_change["fstype"], shrink_change["toBytes"])
        resize_gpt_partition(disk_path, shrink_device, shrink_change["toBytes"])
        # Re-read the disk after the GPT edit above -- estimatedFreeBytes
        # for everything that follows must reflect the shrink that just
        # happened, not the pre-shrink snapshot.
        current = next(disk for disk in inventory() if disk["stableId"] == plan["target"]["stableId"])

    available = current["estimatedFreeBytes"] - COEXIST_FREE_SPACE_MARGIN_BYTES
    # The A-verity slot comes from the plan (SYSTEM_SLOT_VERITY_BYTES); a plan
    # made before the installer owned slot sizes sized it from the live hash
    # tree plus up to 2 MiB of slack, kept here as the fallback.
    _live_verity_bytes = source.get("verity", {}).get("verityBytes", 0)
    if root_verity_change:
        _verity_bytes = root_verity_change["sizeBytes"]
        if _verity_bytes < _live_verity_bytes:
            raise RuntimeError("The live verity data no longer fits the planned verity partition size.")
    else:
        _verity_bytes = _ceil_mib(_live_verity_bytes + 1024 * 1024) * 1024 * 1024 if _live_verity_bytes else 0
    if root_bytes + root_b_bytes + root_b_verity_bytes + var_bytes + xbootldr_bytes + _verity_bytes > available:
        raise InstallerError("TARGET_CHANGED", "The available free space on this disk has changed since planning.")

    existing_numbers = [
        int(re.search(r"(\d+)$", child["path"]).group(1))
        for child in current["children"] if child.get("type") == "part" and re.search(r"(\d+)$", child.get("path") or "")
    ]
    verity = source.get("verity")
    n = max(existing_numbers, default=0) + 1
    root_number = n; n += 1
    verity_number = None
    if verity:
        verity_number = n; n += 1
    root_b_number = n; n += 1
    root_b_verity_number = None
    if root_b_verity_change:
        root_b_verity_number = n; n += 1
    # A protected install's var is created by systemd-repart after
    # the fixed partitions (create_protected_var), so sgdisk leaves its range free.
    var_number = None
    if not protected:
        var_number = n; n += 1
    xbootldr_number = n
    root_device = partition_device_path(disk_path, root_number)
    var_device = partition_device_path(disk_path, var_number) if var_number else None
    xbootldr_device = partition_device_path(disk_path, xbootldr_number)
    verity_device = partition_device_path(disk_path, verity_number) if verity else None

    root_mib = (root_bytes + 1024 * 1024 - 1) // (1024 * 1024)
    root_b_mib = (root_b_bytes + 1024 * 1024 - 1) // (1024 * 1024)
    root_b_verity_mib = (root_b_verity_bytes + 1024 * 1024 - 1) // (1024 * 1024)
    var_mib = (var_bytes + 1024 * 1024 - 1) // (1024 * 1024)
    xbootldr_mib = (xbootldr_bytes + 1024 * 1024 - 1) // (1024 * 1024)
    progress.start("partition")
    sgdisk_args = [
        f"-n{root_number}:0:+{root_mib}M", f"-t{root_number}:{_ROOT_PARTTYPE}", f"-c{root_number}:{current_appmageos_root_label()}",
    ]
    if verity:
        # The release root is a verity-sealed erofs: this hash partition
        # + the UKI's roothash= are what make it mount.
        verity_mib = _ceil_mib(_verity_bytes)
        sgdisk_args += [
            f"-n{verity_number}:0:+{verity_mib}M", f"-t{verity_number}:{_ROOT_VERITY_PARTTYPE}", f"-c{verity_number}:root-x86-64-verity",
        ]
    sgdisk_args += [
        # Root-B, reserved+empty (no format, no data written
        # at all below -- see SYSTEM_SLOT_BYTES/root_b_change's own
        # comments). "_empty" is systemd-sysupdate's own literal marker
        # for "free to write an update into," same Type as root itself.
        f"-n{root_b_number}:0:+{root_b_mib}M", f"-t{root_b_number}:{_ROOT_PARTTYPE}", f"-c{root_b_number}:_empty",
    ]
    if root_b_verity_number:
        # Verity hash slot for root-B. Reserved+empty; the delta
        # UpdateEngine populates and re-PARTUUIDs it on the first update.
        sgdisk_args += [
            f"-n{root_b_verity_number}:0:+{root_b_verity_mib}M",
            f"-t{root_b_verity_number}:{_ROOT_VERITY_PARTTYPE}",
            f"-c{root_b_verity_number}:_empty",
        ]
    if var_number:
        sgdisk_args += [f"-n{var_number}:0:+{var_mib}M", f"-t{var_number}:{_VAR_PARTTYPE}", f"-c{var_number}:var"]
    sgdisk_args += [
        # See _XBOOTLDR_PARTTYPE's own comment -- our UKI(s) live here
        # instead of on the existing/shared ESP.
        f"-n{xbootldr_number}:0:+{xbootldr_mib}M", f"-t{xbootldr_number}:{_XBOOTLDR_PARTTYPE}", f"-c{xbootldr_number}:xbootldr",
    ]
    subprocess.run(["sgdisk"] + sgdisk_args + [disk_path], check=True, timeout=30)
    reread_partition_table(disk_path)
    subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    if verity:
        # systemd-veritysetup-generator finds the pair purely by these
        # PARTUUIDs (the two halves of the UKI's signed roothash).
        subprocess.run(["sgdisk", f"-u{root_number}:{verity['dataUuid']}",
                        f"-u{verity_number}:{verity['hashUuid']}", disk_path], check=True, timeout=15)
        reread_partition_table(disk_path)
        subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    else:
        _pin = expected_root_partuuid()
        if _pin:
            # Dev image: the UKI cmdline pins root=PARTUUID=<fixed>. The
            # freshly created root partition must carry exactly that GUID.
            subprocess.run(["sgdisk", f"-u{root_number}:{_pin}", disk_path], check=True, timeout=15)
            reread_partition_table(disk_path)
            subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    discard_new_partitions([root_device, verity_device, partition_device_path(disk_path, root_b_number),
                            partition_device_path(disk_path, root_b_verity_number) if root_b_verity_number else None,
                            var_device, xbootldr_device])
    subprocess.run(["mkfs.vfat", "-F32", "-n", "XBOOTLDR", xbootldr_device], check=True, timeout=60)

    # Direct partition-to-partition copy from the live medium's own root
    # (and, on a verity image, hash) partition -- no intermediate file,
    # the live medium already is a copy of AppMageOS.
    dd_with_progress(source["rootPartition"], root_device, source["rootBytes"], progress, "copy-root")
    if verity:
        dd_with_progress(verity["verityPartition"], verity_device, verity["verityBytes"], progress, "copy-verity")
    grow_root_filesystem(root_device, source.get("rootFstype"))

    if protected:
        # The medium's var, copied into a new LUKS2 container of the planned size.
        var_device = create_protected_var(
            disk_path, plan["_recoveryKey"], source_device=live_disk_partitions()["var"]["path"], partuuid=None,
            size_bytes=var_bytes, language=plan["profile"].get("language"),
            progress=progress)
        with measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK), \
                protected_var_mounted(var_device, plan["_recoveryKey"], "coexist-var-mount.") as tmp_mount:
            establish_new_var(tmp_mount, plan, password, disk_path)
    else:
        progress.start("storage")
        with new_var_mounted(var_device) as tmp_mount, measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK):
            establish_new_var(tmp_mount, plan, password, disk_path)

    with measured(progress, "boot", disk_path, boot_bytes + SMALL_WORK):
        merged = merge_appmageos_into_esp(source["espPartition"], esp_path, xbootldr_device)
    if merged["systemdBootLoaderPath"]:
        # Registers the shared systemd-boot menu itself (which lists
        # AppMageOS's UKI automatically, plus whatever other OS
        # merge_appmageos_into_esp() found and wrote a chainload entry
        # for) -- this is the actual visible boot picker, equivalent to
        # what GRUB shows on a real Ubuntu dual-boot machine. A raw
        # entry pointing directly at the UKI (the fallback below) never
        # shows any UI at all.
        register_efi_boot_entry(disk_path, esp_path, merged["systemdBootLoaderPath"], label="AppMageOS")
    else:
        # The UKI(s) live on xbootldr_device now (see merge_appmageos_into_esp's
        # own docstring), not esp_path -- this raw-NVRAM-entry fallback only
        # ever runs if the live medium itself somehow lacks systemd-boot,
        # which none of our own shipped images do in practice.
        for uki_name in merged["ukiNames"]:
            register_efi_boot_entry(disk_path, xbootldr_device, f"\\EFI\\Linux\\{uki_name}", label="AppMageOS")

    flush_target(progress, disk_path)
    result = {"success": True, "target": disk_path, "rootPartition": root_device, "varPartition": var_device, "rebootRequired": True}
    # Written durably to disk BEFORE the self-disable call below, which
    # kills this very process -- see write_execution_progress()'s
    # docstring for why this can't wait until after the subprocess call
    # returns control to the caller.
    progress.finish(result)
    retire_installer_service()
    return result


# ── Choosing partitions yourself (installer-manual-partitioning.md) ─────────
# What the boot step adds to a kept EFI partition: systemd-boot, the Secure Boot
# enrollment files and one menu entry per other system. No kernel goes there.
MANUAL_ESP_NEED_BYTES = 8 * MIB
MANUAL_NEW_ESP_BYTES = 512 * MIB
# On a shared EFI partition this folder says that systemd-boot and its menu are AppMageOS's own.
OWN_ESP_FOLDER = pathlib.PurePosixPath("loader") / "keys" / secureboot_keys.ENROLL_NAME
SYS_BLOCK = pathlib.Path("/sys/class/block")
_RAID_FSTYPES = ("linux_raid_member", "isw_raid_member", "ddf_raid_member", "nvidia_raid_member", "promise_fasttrack_raid_member")


def logical_sector(device_path):
    """The drive's sector size. Every offset of the table write depends on it, so it is never guessed."""
    name = pathlib.Path(os.path.realpath(device_path)).name
    try:
        size = int((SYS_BLOCK / name / "queue" / "logical_block_size").read_text())
    except (OSError, ValueError):
        size = 0
    if size < 512 or size > 65536 or size & (size - 1):
        raise InstallerError("TARGET_NOT_ELIGIBLE", f"The sector size of {device_path} is unknown.")
    return size


def refuse_other_kernel_view(disk_path, table):
    """TARGET_CHANGED when a partition the kernel shows for the drive is not in TABLE with the same
    place: another drive took the name, the kernel holds an old table, or the sector size is wrong.
    The kernel may show none (after an interrupted write)."""
    entries = {entry.number: (entry.first * table.sector, (entry.last - entry.first + 1) * table.sector) for entry in table.entries}
    disk = SYS_BLOCK / pathlib.Path(os.path.realpath(disk_path)).name
    try:
        shown = [[int((node / name).read_text()) for name in ("partition", "start", "size")]
                 for node in disk.iterdir() if (node / "partition").is_file()]
    except (OSError, ValueError):
        raise InstallerError("TARGET_CHANGED", f"The partitions of {disk_path} can't be read.") from None
    for number, start, size in shown:
        if entries.get(number) != (start * 512, size * 512):   # sysfs always counts 512 bytes
            raise InstallerError("TARGET_CHANGED", f"The kernel shows another partition {number} on {disk_path}.")


def manual_drive_refusal(disk):
    """Why the partitions of DISK can't be chosen by hand, as an error code, or None. The table of a
    drive that something uses can't be replaced under it."""
    reasons = disk.get("ineligibleReasons") or []
    if "running-system-source" in reasons or disk["path"] in source_disks():
        return "INSTALLER_RUNNING_FROM_TARGET"
    if "read-only" in reasons:
        return "DRIVE_READ_ONLY"
    if "missing-stable-identity" in reasons:
        return "TARGET_NOT_ELIGIBLE"
    everything = [{"fstype": disk.get("fstype")}, *block_descendants(disk.get("children"))]
    if any(str(e.get("type") or "").startswith(("raid", "md")) or str(e.get("fstype") or "").lower() in _RAID_FSTYPES for e in everything):
        return "DRIVE_IN_RAID"
    if any(str(e.get("parttype") or "").lower() in other_systems.DYNAMIC_PARTTYPES for e in everything):
        return "DRIVE_DYNAMIC"
    mounts = [str(point) for entry in everything for point in entry.get("mountpoints") or [] if point]
    if "[SWAP]" in mounts:
        return "DRIVE_SWAP_IN_USE"
    if mounts:
        return "DRIVE_MOUNTED"
    if any(str(e.get("type") or "") in ("crypt", "lvm", "dm") for e in everything):
        return "DRIVE_VOLUME_OPEN"
    return None


def partitions_of(disk):
    return [child for child in disk.get("children") or [] if child.get("type") == "part" and child.get("path")]


def partitions_of_other_drives_too(disks):
    """Every partition of every drive but the one the installer runs from."""
    own = source_disks()
    return [part for disk in disks if disk["path"] not in own for part in partitions_of(disk)]


def hibernation_note():
    """other_systems.hibernation_note() with this computer's drives; AppMageOS's own encrypted storage hides nothing."""
    own = set()

    def connected():
        tree = command_json(["lsblk", "--json", "--tree", "--output", "PATH,TYPE,FSTYPE,UUID,PARTUUID,PARTTYPE,PARTLABEL"])["blockdevices"]
        for drive in tree:
            own.update(value for value in (find_existing_appmageos_partitions(drive.get("children")) or {}).values() if value)
        return tree
    return other_systems.hibernation_note(connected, own)


def refuse_unsafe_drive(disk, disks, kept, *, esp_path=None, confirmed=False, gone=False):
    """The one check of "alongside" and "choose partitions yourself", for the plan and again right before
    the first write: may AppMageOS be added to DISK while the partitions KEPT stay on it? ESP_PATH is
    the EFI partition it will share; CONFIRMED: the person said that an encrypted system was shut down fully; GONE: that
    the hibernated system of the firmware's note is gone. Returns whether the EFI partition has the mark of an earlier
    power cut and nothing else."""
    refusal = manual_drive_refusal(disk)
    if refusal:
        raise InstallerError(refusal, f"{disk['path']} can't be changed now.")
    everywhere, note = partitions_of_other_drives_too(disks), hibernation_note()
    other_systems.refuse_unsafe_neighbours(kept, everywhere, mounted_untouched, note=note,
                                           confirmed_shut_down=confirmed, confirmed_gone=gone)
    if not esp_path:
        return False
    existing = find_existing_appmageos_partitions(disk["children"])
    others = [part for part in kept if part["path"] not in {esp_path, *(existing or {}).values()} and part.get("fstype")]
    own, staying = {esp_path, *(existing or {}).values()}, {part["path"] for part in kept}
    neighbours = [part for part in partitions_of(disk) if part["path"] in staying - own]
    return other_systems.refuse_unsafe_efi(esp_path, mounted_untouched, need_bytes=MANUAL_ESP_NEED_BYTES, own_folder=OWN_ESP_FOLDER,
                                           ours=existing is not None, alone=existing is not None and not others,
                                           others_closed=lambda: other_systems.all_seen_closed(neighbours, everywhere, note))


def refuse_alongside(disk, disks, *, confirmed=False, gone=False):
    """Every reason not to install next to the other systems on DISK, before it is about sizes. One source for the plan
    and for the window's card (CheckAlongside), so the window never offers what the plan refuses. Returns the EFI
    partition and whether it has the mark of an earlier power cut (refuse_unsafe_drive())."""
    if disk["path"] in source_disks():
        raise InstallerError("INSTALLER_RUNNING_FROM_TARGET", f"The running system's root is on {disk['path']}.")
    esp_path = find_existing_esp(disk["children"])
    if not esp_path:
        raise InstallerError("NO_EFI_PARTITION", "No EFI System Partition was found on this disk -- coexistence installs require an existing UEFI setup.")
    # estimatedFreeBytes counts to the end of the disk. A backup GPT short of
    # the end is moved there first (relocate-backup-gpt); a table describing a
    # larger disk than this one is not written into.
    if disk.get("gptBackup") == "beyond-end":
        raise InstallerError("PARTITION_TABLE_DAMAGED", "This disk's partition table describes a larger disk.")
    return esp_path, refuse_unsafe_drive(disk, disks, partitions_of(disk), esp_path=esp_path, confirmed=confirmed, gone=gone)


def alongside_answer(stable_id):
    """What CheckAlongside answers for a drive: {"refused": code} or {"refused": None, "space": alongside_space()}.
    Only reads; runs as a program of its own."""
    disks = inventory()
    disk = next((disk for disk in disks if disk["stableId"] == stable_id), None)
    if not disk:
        return {"refused": "TARGET_NOT_ELIGIBLE"}
    try:
        refuse_alongside(disk, disks, confirmed=True, gone=True)
        try:
            source = live_coexist_source()
        except RuntimeError as error:
            raise InstallerError(error_code(error, "SOURCE_NOT_READY"), str(error)) from error
        return {"refused": None, "space": alongside_space(disk, source)}
    except InstallerError as error:
        LOG.info("installing next to the other system on %s is refused: %s (%s)", disk["path"], error.code, error)
        return {"refused": error.code}


def alongside_table(disk_path):
    try:
        return manual_partitions.read_table(disk_path, logical_sector(disk_path))
    except manual_partitions.PartitionError as error:
        raise InstallerError(error.code, str(error)) from None


def gaps_between(table, shrink=None):
    """The free space before, between and behind the partitions in whole MiB, in order, once SHRINK is done."""
    unit = MIB // table.sector
    ends = {entry.number: (entry.first, entry.last) for entry in table.entries}
    if shrink:
        number = partition_number_from_device(shrink["partition"])
        if number not in ends:
            raise InstallerError("TARGET_CHANGED", "The partition selected for shrinking is no longer present.")
        ends[number] = (ends[number][0], ends[number][0] + shrink["toBytes"] // table.sector - 1)
    gaps, free = [], unit
    for first, last in [*sorted(ends.values()), (table.sectors - table.array_sectors - 1, None)]:
        gaps.append(first // unit - -(-free // unit))
        free = max(free, (last or first) + 1)
    return gaps


def without_a_place(gaps, changes, protected):
    """The first new partition that no gap holds, as (role, MiB), or None. sgdisk puts each one at the start of the
    largest gap there is at that moment."""
    gaps = list(gaps)
    sizes = {change["type"]: _ceil_mib(change["sizeBytes"]) for change in changes if change.get("action") == "create"}
    order = ["root", "root-verity", "root-b", "root-b-verity", *(["xbootldr", "var"] if protected else ["var", "xbootldr"])]
    for role in order:
        if role not in sizes:
            continue
        largest = max(range(len(gaps)), key=gaps.__getitem__)
        if gaps[largest] < sizes[role]:
            return role, sizes[role]
        gaps[largest] -= sizes[role]
    return None


def refuse_space_in_pieces(disk_path, changes, protected):
    """Before the first write, and before another system is made smaller for nothing: every new partition has
    its place."""
    shrink = next((change for change in changes if change.get("action") == "shrink"), None)
    missing = without_a_place(gaps_between(alongside_table(disk_path), shrink), changes, protected)
    if missing:
        raise InstallerError("SPACE_IN_PIECES", f"No gap on {disk_path} holds {missing[0]} ({missing[1]} MiB).")


def alongside_partitions(requested_bytes, source):
    """The new partitions of an installation next to another system that gets REQUESTED_BYTES; var takes what the
    others leave."""
    # Every slot at the one installer constant (image-size-and-
    # partition-layout.md §5); verity slots only on a verity release.
    live_verity_bytes = source.get("verity", {}).get("verityBytes", 0)
    if source["rootBytes"] > SYSTEM_SLOT_BYTES or live_verity_bytes > SYSTEM_SLOT_VERITY_BYTES:
        raise InstallerError("SOURCE_NOT_READY", "The system image is larger than an install slot.")
    verity_bytes = SYSTEM_SLOT_VERITY_BYTES if live_verity_bytes else 0
    var_bytes = requested_bytes - 2 * (SYSTEM_SLOT_BYTES + verity_bytes) - COEXIST_XBOOTLDR_BYTES
    if var_bytes < COEXIST_MIN_VAR_BYTES:
        raise InstallerError("SPACE_TOO_SMALL", "Not enough space selected for AppMageOS.")
    return [
        *([{"action": "create", "type": "root-verity", "sizeBytes": verity_bytes}] if verity_bytes else []),
        {"action": "create", "type": "root", "sizeBytes": SYSTEM_SLOT_BYTES, "format": "erofs"},
        # No "format" -- root-b starts genuinely empty (no filesystem,
        # no content at all), matching the repart profiles' own
        # root-B slot. Nothing to copy, nothing to format: creating
        # its GPT entry is the entire cost, see execute_coexist_install.
        {"action": "create", "type": "root-b", "sizeBytes": SYSTEM_SLOT_BYTES},
        *([{"action": "create", "type": "root-b-verity", "sizeBytes": verity_bytes}] if verity_bytes else []),
        {"action": "create", "type": "var", "sizeBytes": var_bytes, "format": "btrfs"},
        # See _XBOOTLDR_PARTTYPE's own comment: the existing OS's ESP is
        # never assumed big enough to also hold our UKI(s), so this is
        # unconditional rather than a conditional "only if ESP is too
        # small" check -- keeps this predictable, and a nominally
        # big-enough ESP still fills up after a few kernel updates.
        {"action": "create", "type": "xbootldr", "sizeBytes": COEXIST_XBOOTLDR_BYTES, "format": "vfat"},
    ]


def alongside_space(disk, source):
    """The sizes the window may offer for an installation next to the other system on DISK, each one tried with the
    placing rule of the plan, encrypted and not. {"partition": the one that may be made smaller or null, "roomBytes":
    all free space with it, "stepBytes", "choices": [{"bytes", "toBytes": the partition's new size, null: unchanged}]}.
    A partition is made smaller only when a size needs it, and then as little as that size allows."""
    table = alongside_table(disk["path"])
    systems = {system.get("partition") for system in disk["detectedOperatingSystems"]}
    other = max((part for part in partitions_of(disk) if part["path"] in systems
                 and str(part.get("fstype") or "").lower() in SHRINKABLE_FSTYPES), key=lambda part: int(part.get("size") or 0), default=None)
    size, most = int(other.get("size") or 0) if other else 0, 0
    if size > SHRINK_MIN_REMAINING_BYTES:
        files = other_systems.used_bytes(other["path"], other["fstype"].lower())
        most = max(0, size - max(SHRINK_MIN_REMAINING_BYTES, files + SHRINK_FREE_FOR_OTHER_BYTES)) // MIB * MIB
    free = disk["estimatedFreeBytes"] - COEXIST_FREE_SPACE_MARGIN_BYTES
    behind = 0
    if most:
        starts = [entry.number for entry in sorted(table.entries, key=lambda entry: entry.first)]
        number = partition_number_from_device(other["path"])
        if number not in starts:
            raise InstallerError("TARGET_CHANGED", "The other system's partition is no longer present.")
        behind = gaps_between(table)[starts.index(number) + 1]

    def new_size(freed):
        return (size - freed) // MIB * MIB if freed else None

    def gaps_with(freed):
        return gaps_between(table, {"partition": other["path"], "toBytes": new_size(freed)} if freed else None)

    def groups(parts):
        """What any group of PARTS takes, in MiB."""
        sums = {0}
        for part in parts:
            sums |= {one + _ceil_mib(part["sizeBytes"]) for one in sums}
        return sums

    def fits(requested, freed):
        parts = alongside_partitions(requested, source)
        return requested <= free + freed and not any(without_a_place(gaps_with(freed), parts, protected) for protected in (False, True))

    def choice(requested):
        """REQUESTED with the smallest shrink that gives every partition its place, or None."""
        needed = max(0, requested - free)
        # A gap just large enough for some of the partitions; one for all of them always does.
        amounts = {max(needed, (group - behind + GAP_SPARE_MIB) * MIB) for group in groups(alongside_partitions(requested, source))}
        for freed in sorted({needed, most, *amounts}):
            if freed <= most and fits(requested, freed):
                return {"bytes": requested, "toBytes": new_size(freed)}
        return None

    def largest(freed):
        """The most that can be used with FREED bytes of the other system: var fills what is left of some gap."""
        fixed = [part for part in alongside_partitions(smallest, source) if part["type"] != "var"]
        taken = sum(part["sizeBytes"] for part in fixed)
        sizes = {min(taken + (gap - group - GAP_SPARE_MIB) * MIB, (free + freed) // MIB * MIB) for gap in gaps_with(freed) for group in groups(fixed)}
        # The smallest size itself too: a gap may hold it with less than GAP_SPARE_MIB left.
        return next((one for one in sorted(sizes | {smallest}, reverse=True) if one >= smallest and fits(one, freed)), None)

    # The first whole GiB that has room for everything.
    smallest = 2 * (SYSTEM_SLOT_BYTES + SYSTEM_SLOT_VERITY_BYTES) + COEXIST_XBOOTLDR_BYTES + COEXIST_MIN_VAR_BYTES
    smallest = -(-smallest // 1024**3) * 1024**3
    unchanged, top = largest(0), largest(most)
    end = max(unchanged or 0, top or 0)
    step = max(1, -(-(end - smallest) // (ALONGSIDE_CHOICES * 1024**3))) * 1024**3
    found = {one["bytes"]: one for one in map(choice, {*range(smallest, end + 1, step), *filter(None, (unchanged, top))}) if one}
    choices = [found[one] for one in sorted(found)]
    room = max(0, free + most)
    if not choices and room >= smallest:
        raise InstallerError("SPACE_IN_PIECES", f"The free space on {disk['path']} is in pieces that are too small.")
    smaller = any(one["toBytes"] for one in choices)
    return {"partition": other["path"] if smaller else None, "roomBytes": room, "stepBytes": step, "choices": choices}


def refuse_unsafe_manual(disk, disks, plan, confirmed, gone=False):
    """refuse_unsafe_drive for the partitions a by-hand PLAN keeps."""
    kept = [{"path": partition_device_path(disk["path"], row["number"]), "fstype": row["fstype"]}
            for row in plan["kept"] if row["kind"] == "partition"]
    return refuse_unsafe_drive(disk, disks, kept, confirmed=confirmed, gone=gone,
                               esp_path=partition_device_path(disk["path"], plan["esp"]) if plan["esp"] else None)


def refuse_hibernated_beside(disk, disks, existing, gone=False):
    """For a reinstall over the AppMageOS partitions EXISTING: only another system that is certainly
    hibernated stops it. One that can't be checked doesn't, or a broken AppMageOS next to an
    encrypted system could never be repaired."""
    own = set(existing.values())
    other_systems.refuse_hibernated([part for part in partitions_of(disk) if part["path"] not in own],
                                    [part for part in partitions_of_other_drives_too(disks) if part["path"] not in own],
                                    hibernation_note(), gone)


def refuse_foreign_start_program(disk, esp_path, existing):
    """For a reinstall: the EFI partition's start program is replaced, so it has to be AppMageOS's own, unless
    no other system is on the drive that could need it."""
    own = {esp_path, *existing.values()}
    if any(part["path"] not in own and part.get("fstype") for part in partitions_of(disk)):
        other_systems.refuse_foreign_start_program(esp_path, mounted_untouched)


def confirmed_shut_down(profile_json, name="otherSystemShutDown"):
    """The person's own tick that an encrypted system, which nobody can look into, was shut down fully; with
    "hibernatedSystemGone", that the system of a hibernation note is gone or its drive isn't connected."""
    try:
        return json.loads(str(profile_json)).get(name) is True
    except (AttributeError, ValueError):
        return False


def probe_file_system(disk_path, offset, size):
    """(fstype, label) of the part of DISK_PATH at OFFSET, read without a partition device: after an
    interrupted write the kernel may show none. (None, None) when nothing is recognised."""
    try:
        probed = subprocess.run(["blkid", "-p", "-O", str(offset), "-S", str(size), "-o", "export", str(disk_path)],
                                capture_output=True, text=True, check=False, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as error:
        disk_protection.log_failure("blkid", error)
        return None, None
    found = dict(line.split("=", 1) for line in probed.stdout.splitlines() if "=" in line)
    return found.get("TYPE"), found.get("LABEL")


@contextlib.contextmanager
def mounted_untouched(device, fstype):
    """DEVICE mounted for looking only (LOOK_ONLY_OPTIONS), or None."""
    options = LOOK_ONLY_OPTIONS.get(str(fstype or "").lower())
    command = ["ntfs-3g", "-o", "ro", str(device)] if fstype == "ntfs" else ["mount", "-o", options, str(device)] if options else None
    if not command:
        yield None
        return
    mount_dir = pathlib.Path(tempfile.mkdtemp(prefix="appmage-look-"))
    mounted = False
    try:
        try:
            mounted = subprocess.run([*command, str(mount_dir)], capture_output=True, timeout=20, check=False).returncode == 0
        except (OSError, subprocess.TimeoutExpired) as error:
            disk_protection.log_failure("mount for looking", error)
        yield mount_dir if mounted else None
    finally:
        if mounted:
            subprocess.run(["umount", "-l", str(mount_dir)], capture_output=True, timeout=20, check=False)
        with contextlib.suppress(OSError):
            mount_dir.rmdir()


def manual_drive_contents(disk, table):
    """What each partition of DISK holds, for manual_partitions.rows()."""
    systems = {found["partition"]: found["name"] for found in disk.get("detectedOperatingSystems") or []}
    nodes = {entry.get("path") for entry in disk.get("children") or []}
    contents = {}
    for entry in table.entries:
        device = partition_device_path(disk["path"], entry.number)
        fstype, label = probe_file_system(disk["path"], entry.first * table.sector, (entry.last - entry.first + 1) * table.sector)
        used = None
        if device in nodes:
            with mounted_untouched(device, fstype) as look:
                if look:
                    usage = os.statvfs(look)
                    used = (usage.f_blocks - usage.f_bfree) * usage.f_frsize
        contents[entry.number] = {"fstype": fstype, "label": label, "system": systems.get(device), "usedBytes": used}
    return contents


def manual_esp_report(disk, table, drive_rows):
    """Whether the drive's EFI partition can take AppMageOS's files without replacing any: its free
    space, and whether another system already starts with the program AppMageOS would put there."""
    efi = manual_partitions.efi_partition(table)
    if efi is None:
        return None
    number = efi.number
    ours = any(row.get("cannotKeep") == "appmageos" for row in drive_rows)
    with mounted_untouched(partition_device_path(disk["path"], number), "vfat") as look:
        if not look:
            return {"number": number, "freeBytes": None, "loaderTaken": False}
        usage = os.statvfs(look)
        taken = other_systems.efi_loader_taken(look, OWN_ESP_FOLDER, ours=bool(ours))
        return {"number": number, "freeBytes": usage.f_bavail * usage.f_frsize, "loaderTaken": taken}


def manual_needed(source):
    """The partitions AppMageOS makes, at the sizes every install path uses."""
    verity = (source.get("verity") or {}).get("verityBytes", 0)
    if source["rootBytes"] > SYSTEM_SLOT_BYTES or verity > SYSTEM_SLOT_VERITY_BYTES:
        raise InstallerError("SOURCE_NOT_READY", "The system image is larger than an install slot.")
    fixed = [("root", SYSTEM_SLOT_BYTES), ("root-b", SYSTEM_SLOT_BYTES), ("xbootldr", COEXIST_XBOOTLDR_BYTES)]
    if verity:
        fixed += [("root-verity", SYSTEM_SLOT_VERITY_BYTES), ("root-b-verity", SYSTEM_SLOT_VERITY_BYTES)]
    return manual_partitions.Needed(tuple(fixed), COEXIST_MIN_VAR_BYTES, MANUAL_NEW_ESP_BYTES, MANUAL_ESP_NEED_BYTES)


def manual_identities(source):
    """(unique ids, names) the start of AppMageOS finds its partitions by."""
    verity = source.get("verity")
    uuids = {"root": verity["dataUuid"], "root-verity": verity["hashUuid"]} if verity else {"root": expected_root_partuuid()}
    return {role: value for role, value in uuids.items() if value}, {"root": current_appmageos_root_label()}


def planned_partition(disk_path, part, sector):
    """The device of a partition of the plan (one this run made, or the kept EFI partition), checked
    right before a write: the kernel's partition must have the planned start and size, and the drive's
    own table the planned unique id there. Only a bit-for-bit copy of the drive has the same ids;
    the drive's stable id, checked at the start, tells those apart in most cases."""
    device = partition_device_path(disk_path, part["number"])
    node = SYS_BLOCK / pathlib.Path(device).name
    try:
        start, size = (int((node / name).read_text()) * 512 for name in ("start", "size"))
    except (OSError, ValueError):
        raise InstallerError("TARGET_CHANGED", f"{device} is not there.") from None
    if (start, size) != (part["first"] * sector, part["sizeBytes"]):
        raise InstallerError("TARGET_CHANGED", f"{device} is not the planned partition.")
    try:
        entries = manual_partitions.read_table(disk_path, sector).entries
    except (manual_partitions.PartitionError, OSError):
        entries = ()
    if (part["number"], part["first"], part["uuid"].lower()) not in [(entry.number, entry.first, entry.uuid) for entry in entries]:
        raise InstallerError("TARGET_CHANGED", f"{disk_path} is not the drive this installation was planned for.")
    return device


def make_protected_var(var_device, key, language, progress):
    """An empty encrypted var on a partition of the plan: the recovery KEY's slot, a TPM2 slot and the
    tokens create_protected_var() gives its own. Any failure is ENCRYPTION_SETUP_FAILED, never an
    unencrypted var instead."""
    progress.start("protect")
    try:
        public_key = disk_protection.pcr_public_key()
        if not public_key:
            raise disk_protection.DiskProtectionError("format", "no disk-unlock PCR public key in this image")
        with disk_protection.secret_file(key.encode()) as key_file:
            subprocess.run(disk_protection.format_command(var_device, key_file, generated=recovery_key.is_generated(key)),
                           check=True, capture_output=True, timeout=300)
            disk_protection.run_reseal_commands(var_device, key_file, public_key, first=True)
        disk_protection.finish_tokens(var_device, language)
        mapper = open_luks(var_device, key, read_only=False, name=f"{INSTALL_VAR_MAPPER}-{uuid.uuid4().hex[:6]}")
        try:
            # foreign-fs: AppMageOS's own data partition, made by this run
            subprocess.run(["mkfs.btrfs", "-f", "-L", "var", str(mapper)], check=True, capture_output=True, timeout=120)
        finally:
            close_luks(mapper)
    except (InstallerError, disk_protection.DiskProtectionError, OSError, subprocess.SubprocessError, ValueError) as error:
        disk_protection.log_failure("encryption setup", error)
        raise InstallerError("ENCRYPTION_SETUP_FAILED", f"encryption setup failed: {type(error).__name__}") from None


def execute_manual_install(plan, password):
    """Install into the partitions the person chose. The table is written once
    (manual_partitions.write_table); every later write goes to a partition this run made
    (planned_partition), and the kept EFI partition is changed last."""
    progress = new_progress()
    disks = inventory()
    current = next((disk for disk in disks if disk["stableId"] == plan["target"]["stableId"]), None)
    if not current or current["path"] != plan["target"]["path"]:
        raise InstallerError("TARGET_CHANGED", "The target identity changed after planning.")
    refuse_unsafe_manual(current, disks, plan, plan.get("otherSystemShutDown") is True, plan.get("hibernatedSystemGone") is True)
    source = live_coexist_source()
    verity = source.get("verity")
    disk_path, sector = current["path"], logical_sector(current["path"])
    parts = {part["role"]: part for part in plan["made"] if part["role"] != "format"}
    if source["rootBytes"] > parts["root"]["sizeBytes"] or (verity and verity["verityBytes"] > parts["root-verity"]["sizeBytes"]):
        raise InstallerError("SOURCE_NOT_READY", "The live system no longer fits the planned partitions.")
    protected = plan_is_protected(plan)
    boot_bytes = boot_files_bytes(source["espPartition"])
    progress.plan([Phase("partition", "Creating partitions", SMALL_WORK), *system_copy_phases(source),
                   *storage_phases(protected), *closing_phases(plan, boot_bytes)])

    def target(role):
        return planned_partition(disk_path, parts[role], sector)

    progress.start("partition")
    try:
        table = manual_partitions.read_table(disk_path, sector)
        refuse_other_kernel_view(disk_path, table)
        manual_partitions.write_table(disk_path, table, plan)
    except manual_partitions.PartitionError as error:
        raise InstallerError(error.code, str(error)) from None
    reread_partition_table(disk_path)
    subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    for part in plan["made"]:
        planned_partition(disk_path, part, sector)   # all of them, before the first is written
    for part in plan["made"]:
        try:
            manual_partitions.clear_signatures(planned_partition(disk_path, part, sector), part["sizeBytes"])
        except manual_partitions.PartitionError as error:   # the table is written: not "nothing was changed"
            raise InstallerError("INSTALLER_FAILED", str(error)) from None
    discard_new_partitions([planned_partition(disk_path, part, sector) for part in plan["made"]])
    for part in plan["made"]:
        if part["role"] == "format":
            # foreign-fs: a partition the person chose to format, checked by planned_partition
            command = ["mkfs.ext4", "-q", "-F", "-L", part["name"]] if part["format"] == "ext4" else ["mkfs.exfat", "-L", part["name"]]
            subprocess.run([*command, planned_partition(disk_path, part, sector)], check=True, capture_output=True, timeout=600)
    subprocess.run(["mkfs.vfat", "-F32", "-n", "XBOOTLDR", target("xbootldr")], check=True, timeout=60)
    if "esp" in parts:
        subprocess.run(["mkfs.vfat", "-F32", "-n", "ESP", target("esp")], check=True, timeout=60)

    dd_with_progress(source["rootPartition"], target("root"), source["rootBytes"], progress, "copy-root")
    if verity:
        dd_with_progress(verity["verityPartition"], target("root-verity"), verity["verityBytes"], progress, "copy-verity")
    grow_root_filesystem(target("root"), source.get("rootFstype"))

    var_device = target("var")
    if protected:
        make_protected_var(var_device, plan["_recoveryKey"], plan["profile"].get("language"), progress)
        var_mounted = protected_var_mounted(var_device, plan["_recoveryKey"], "coexist-var-mount.")
    else:
        progress.start("storage")
        var_mounted = new_var_mounted(var_device)
    with var_mounted as tmp_mount, measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK):
        establish_new_var(tmp_mount, plan, password, disk_path)

    esp_path = target("esp") if "esp" in parts else planned_partition(
        disk_path, next(row for row in plan["kept"] if row["number"] == plan["esp"]), sector)
    with measured(progress, "boot", disk_path, boot_bytes + SMALL_WORK):
        merged = merge_appmageos_into_esp(source["espPartition"], esp_path, target("xbootldr"), new_esp="esp" in parts)
    if merged["systemdBootLoaderPath"]:
        register_efi_boot_entry(disk_path, esp_path, merged["systemdBootLoaderPath"], label="AppMageOS")
    else:
        for uki_name in merged["ukiNames"]:
            register_efi_boot_entry(disk_path, target("xbootldr"), f"\\EFI\\Linux\\{uki_name}", label="AppMageOS")
    flush_target(progress, disk_path)
    result = {"success": True, "target": disk_path, "rootPartition": target("root"), "varPartition": var_device, "rebootRequired": True}
    progress.finish(result)
    retire_installer_service()
    return result


def execute_reinstall_install(plan, password):
    """Overwrites an AppMageOS install this same installer already put
    on this disk (see CreateReinstallPlan). Deletes the old root and
    xbootldr partitions (and var too, in "reset" mode) in one atomic
    sgdisk call, recreates them at the same sizes, re-copies the live
    root image, and re-registers the boot entry -- deleting any stale
    "AppMageOS" NVRAM entries first (remove_appmageos_boot_entries())
    so repeated reinstalls never accumulate duplicates. "retain" mode
    never touches the existing var partition at all: no delete, no
    mkfs, no subvolume re-establishment -- it's reused exactly as it
    was, which is the entire point of choosing "retain" over "reset".
    """
    progress = new_progress()
    disks = inventory()
    current = next((disk for disk in disks if disk["stableId"] == plan["target"]["stableId"]), None)
    if not current or current["path"] != plan["target"]["path"] or current["path"] in source_disks():
        raise InstallerError("TARGET_CHANGED", "The target identity changed after planning.")
    esp_path = find_existing_esp(current["children"])
    if not esp_path or esp_path != plan["esp"]["partition"]:
        raise InstallerError("TARGET_CHANGED", "The EFI System Partition changed after planning.")
    existing = find_existing_appmageos_partitions(current["children"])
    if not existing or existing != plan["existingAppMageOsPartitions"]:
        raise InstallerError("TARGET_CHANGED", "The existing AppMageOS partitions changed after planning.")
    refuse_hibernated_beside(current, disks, existing, plan.get("hibernatedSystemGone") is True)
    refuse_foreign_start_program(current, esp_path, existing)
    source = live_coexist_source()

    disk_path = current["path"]
    reinstall_mode = plan["reinstallMode"]
    # Keeping files keeps the person's account. Checked again here, before anything is
    # written: the kept account must still be the one the plan was made for, with that password.
    kept, kept_encrypted = (check_kept_account(existing["var"], plan["profile"]["username"], password, key=plan.get("_keptKey"))
                            if reinstall_mode == "retain" else (None, False))
    if bool(kept) != bool(plan.get("keepsAccount")) or bool(kept_encrypted) != bool(plan.get("keptDriveEncrypted")):
        raise InstallerError("TARGET_CHANGED", "The accounts on the kept drive changed after planning.")
    # A reset makes a new var; on a protected plan systemd-repart creates it (encrypted)
    # after the fixed partitions, so sgdisk leaves its range free.
    protected = reinstall_mode == "reset" and plan_is_protected(plan)
    root_change = next(c for c in plan["changes"] if c.get("type") == "root")
    xbootldr_change = next((c for c in plan["changes"] if c.get("type") == "xbootldr"), None)
    # An erase-installed disk (no XBOOTLDR) keeps its UKI on its own ESP, refreshed below.
    boot_on_esp = not existing.get("xbootldr")
    if boot_on_esp != (xbootldr_change is None):
        raise InstallerError("TARGET_CHANGED", "The boot partition changed after planning.")
    root_bytes = root_change["sizeBytes"]
    xbootldr_bytes = 0 if boot_on_esp else xbootldr_change["sizeBytes"]
    if root_bytes < source["rootBytes"]:
        raise RuntimeError("The live root partition no longer fits the planned root partition size.")

    delete_change = next(c for c in plan["changes"] if c.get("action") == "delete")
    delete_devices = delete_change["partitions"]
    delete_numbers = sorted((partition_number_from_device(d) for d in delete_devices), reverse=True)

    boot_bytes = boot_files_bytes(source["espPartition"])
    progress.plan([
        Phase("remove", "Removing previous AppMageOS partitions", SMALL_WORK),
        Phase("partition", "Creating partitions", SMALL_WORK),
        *system_copy_phases(source),
        *storage_phases(protected, (live_disk_partitions()["var"].get("size") or 0) if protected else 0),
        *closing_phases(plan, boot_bytes)])
    progress.start("remove")
    # Delete highest-number-first so sgdisk never renumbers a still-to-be-
    # deleted entry out from under the next -d.
    subprocess.run(
        ["sgdisk"] + [f"-d{number}" for number in delete_numbers] + [disk_path],
        check=True, timeout=30,
    )
    reread_partition_table(disk_path)
    subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)

    verity = source.get("verity")
    root_b_change = next((c for c in plan["changes"] if c.get("type") == "root-b"), None)
    root_b_verity_change = next((c for c in plan["changes"] if c.get("type") == "root-b-verity"), None)
    var_change = next((c for c in plan["changes"] if c.get("type") == "var" and c.get("action") == "create"), None)

    # Allocate FRESH sequential partition numbers after every remaining
    # partition -- reusing the old numbers with the extra verity partition
    # in play was fragile (verity/xbootldr collided, confirmed live
    # 2026-09-09). A retained var keeps its own number and place.
    _deleted = set(delete_numbers)
    _remaining_numbers = [
        int(re.search(r"(\d+)$", child["path"]).group(1))
        for child in (current.get("children") or [])
        if child.get("type") == "part" and re.search(r"(\d+)$", child.get("path") or "")
        and int(re.search(r"(\d+)$", child["path"]).group(1)) not in _deleted
    ]
    n = (max(_remaining_numbers) if _remaining_numbers else 0) + 1
    root_number = n; n += 1
    verity_number = verity_device = None
    if verity:
        verity_number = n; n += 1
    root_b_number = None
    if root_b_change:
        root_b_number = n; n += 1
    root_b_verity_number = None
    if root_b_verity_change:
        root_b_verity_number = n; n += 1
    var_number = None
    if var_change and not protected:
        var_number = n; n += 1
    xbootldr_number = None if boot_on_esp else n

    root_device = partition_device_path(disk_path, root_number)
    xbootldr_device = partition_device_path(disk_path, xbootldr_number) if xbootldr_number else None
    if verity_number:
        verity_device = partition_device_path(disk_path, verity_number)
    root_mib = (root_bytes + 1024 * 1024 - 1) // (1024 * 1024)
    xbootldr_mib = (xbootldr_bytes + 1024 * 1024 - 1) // (1024 * 1024)

    progress.start("partition")
    sgdisk_args = [
        f"-n{root_number}:0:+{root_mib}M", f"-t{root_number}:{_ROOT_PARTTYPE}", f"-c{root_number}:{current_appmageos_root_label()}",
    ]
    if verity_number:
        _v_change = next(c for c in plan["changes"] if c.get("type") == "root-verity")
        # The planner gives the final size (SYSTEM_SLOT_VERITY_BYTES, or the
        # live hash tree plus slack when the old slot sizes are kept).
        _v_mib = _ceil_mib(_v_change["sizeBytes"])
        sgdisk_args += [f"-n{verity_number}:0:+{_v_mib}M", f"-t{verity_number}:{_ROOT_VERITY_PARTTYPE}", f"-c{verity_number}:root-x86-64-verity"]
    if root_b_number:
        root_b_mib = (root_b_change["sizeBytes"] + 1024 * 1024 - 1) // (1024 * 1024)
        sgdisk_args += [f"-n{root_b_number}:0:+{root_b_mib}M", f"-t{root_b_number}:{_ROOT_PARTTYPE}", f"-c{root_b_number}:_empty"]
    if root_b_verity_number:
        _rbv_mib = (root_b_verity_change["sizeBytes"] + 1024 * 1024 - 1) // (1024 * 1024)
        sgdisk_args += [f"-n{root_b_verity_number}:0:+{_rbv_mib}M",
                        f"-t{root_b_verity_number}:{_ROOT_VERITY_PARTTYPE}",
                        f"-c{root_b_verity_number}:_empty"]
    if var_number:
        var_bytes = var_change["sizeBytes"]
        var_device = partition_device_path(disk_path, var_number)
        var_mib = (var_bytes + 1024 * 1024 - 1) // (1024 * 1024)
        sgdisk_args += [f"-n{var_number}:0:+{var_mib}M", f"-t{var_number}:{_VAR_PARTTYPE}", f"-c{var_number}:var"]
    elif protected:
        var_device = None  # created below by create_protected_var
    else:
        var_device = existing["var"]
    if xbootldr_number:
        sgdisk_args += [
            f"-n{xbootldr_number}:0:+{xbootldr_mib}M", f"-t{xbootldr_number}:{_XBOOTLDR_PARTTYPE}", f"-c{xbootldr_number}:xbootldr",
        ]
    subprocess.run(["sgdisk"] + sgdisk_args + [disk_path], check=True, timeout=30)
    reread_partition_table(disk_path)
    subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    if verity_number:
        # See execute_coexist_install(): the root + verity pair must carry
        # exactly the two halves of the UKI's signed roothash.
        subprocess.run(["sgdisk", f"-u{root_number}:{verity['dataUuid']}",
                        f"-u{verity_number}:{verity['hashUuid']}", disk_path], check=True, timeout=15)
        reread_partition_table(disk_path)
        subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    else:
        _pin = expected_root_partuuid()
        if _pin:
            # Dev image: the UKI cmdline pins root=PARTUUID=<fixed>.
            subprocess.run(["sgdisk", f"-u{root_number}:{_pin}", disk_path], check=True, timeout=15)
            reread_partition_table(disk_path)
            subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)
    # Only partitions created above: a retained var (var_number None) is
    # never discarded.
    discard_new_partitions([root_device, verity_device,
                            partition_device_path(disk_path, root_b_number) if root_b_number else None,
                            partition_device_path(disk_path, root_b_verity_number) if root_b_verity_number else None,
                            var_device if var_number else None, xbootldr_device])
    if xbootldr_device:
        subprocess.run(["mkfs.vfat", "-F32", "-n", "XBOOTLDR", xbootldr_device], check=True, timeout=60)

    dd_with_progress(source["rootPartition"], root_device, source["rootBytes"], progress, "copy-root")
    if verity_device:
        dd_with_progress(verity["verityPartition"], verity_device, verity["verityBytes"], progress, "copy-verity")
    grow_root_filesystem(root_device, source.get("rootFstype"))

    def establish(tmp_mount):
        if reinstall_mode == "reset":
            # A fresh var -- this is the one-time establishment point, same as
            # a fresh coexist/erase install. In "retain" mode the subvolumes
            # already exist from the previous install and must NOT be
            # re-established here.
            ensure_var_subvolumes(tmp_mount)
        subprocess.run(
            ["/usr/lib/appmage/appmage-mark-installed", str(tmp_mount)],
            env={**os.environ, "APPMAGE_INSTALL_SOURCE": "coexist"},
            check=True, timeout=15,
        )
        # Networks joined while trying come along; a kept drive keeps its own too.
        copy_wifi_credentials(tmp_mount)
        if kept:
            # The account stays as it is (its password, or on an encrypted drive the recovery key,
            # was checked before anything was written).
            if not kept_first_person(tmp_mount, plan["profile"]["username"], password, check_password=False):
                raise InstallerError("TARGET_CHANGED", "The kept account disappeared during the reinstall.")
        else:
            provision_first_person(tmp_mount, plan["profile"], password, plan.get("_account"), plan.get("_carry"))
        if reinstall_mode == "reset":
            record_disk_protection(tmp_mount, plan, disk_path)
        flush_filesystem(tmp_mount)

    if protected:
        # The planned size, as coexist does: "the rest of the disk" would also take free space
        # that isn't AppMageOS's (another OS's unallocated room on a shared disk).
        var_device = create_protected_var(
            disk_path, plan["_recoveryKey"], source_device=live_disk_partitions()["var"]["path"], partuuid=None,
            size_bytes=var_change["sizeBytes"], language=plan["profile"].get("language"),
            progress=progress)
        with measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK), \
                protected_var_mounted(var_device, plan["_recoveryKey"], "reinstall-var-mount.") as tmp_mount:
            establish(tmp_mount)
    elif kept_encrypted:
        # Keep my files on a protected install: the kept container is opened with the recovery key
        # the person typed; its TPM2 slot is enrolled again only when this medium is signed with
        # another PCR key (§5.2). Otherwise the slots stay untouched.
        progress.start("storage")
        with protected_var_mounted(var_device, plan["_keptKey"], "reinstall-var-mount.") as tmp_mount:
            refresh_kept_tpm_slot(var_device, plan["_keptKey"], disk_protection.read_state(tmp_mount))
            with measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK):
                establish(tmp_mount)
    else:
        progress.start("storage")
        if reinstall_mode == "reset":
            # foreign-fs: AppMageOS's own data partition, made by this run
            subprocess.run(["mkfs.btrfs", "-f", "-L", "var", var_device], check=True, timeout=120)
        tmp_mount = pathlib.Path(subprocess.run(
            ["mktemp", "-d", "/run/appmage/reinstall-var-mount.XXXXXX"],
            capture_output=True, text=True, check=True, timeout=10,
        ).stdout.strip())
        try:
            subprocess.run(["mount", "-t", "btrfs", var_device, str(tmp_mount)], check=True, timeout=30)
            with measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK):
                establish(tmp_mount)
        finally:
            subprocess.run(["umount", str(tmp_mount)], check=False, timeout=30)
            tmp_mount.rmdir()

    progress.start("boot")
    remove_appmageos_boot_entries()
    if boot_on_esp:
        # The whole disk is AppMageOS's (erase layout): the new UKI replaces the old ones on
        # its own ESP, and the boot entry is registered the way an erase install does.
        with measured(progress, "boot", disk_path, boot_bytes + SMALL_WORK):
            replace_appmageos_boot_images(source["espPartition"], esp_path)
        try:
            register_installed_disk_boot_entry(disk_path)
        except BootFilesNotWritten:
            raise
        except Exception as boot_error:  # noqa: BLE001 - non-fatal, as in execute_erase_install
            print(f"reinstall: boot-entry registration failed (continuing): {boot_error}",
                  file=sys.stderr, flush=True)
    else:
        with measured(progress, "boot", disk_path, boot_bytes + SMALL_WORK):
            merged = merge_appmageos_into_esp(source["espPartition"], esp_path, xbootldr_device)
        if merged["systemdBootLoaderPath"]:
            register_efi_boot_entry(disk_path, esp_path, merged["systemdBootLoaderPath"], label="AppMageOS")
        else:
            for uki_name in merged["ukiNames"]:
                register_efi_boot_entry(disk_path, xbootldr_device, f"\\EFI\\Linux\\{uki_name}", label="AppMageOS")

    flush_target(progress, disk_path)
    result = {"success": True, "target": disk_path, "rootPartition": root_device, "varPartition": var_device, "rebootRequired": True}
    progress.finish(result)
    retire_installer_service()
    return result


def execute_erase_install(plan):
    """Erases the target disk and lays out AppMageOS's own GPT on it:
    ESP, root A, [A-verity], root B, [B-verity], var -- the slots at the
    one installer constant (SYSTEM_SLOT_BYTES / SYSTEM_SLOT_VERITY_BYTES),
    var on the rest of the disk (image-size-and-partition-layout.md §5).

    This used to dd the whole boot medium onto the target and grow var with
    systemd-repart, which gave every install the image's own minimized root
    A: a slot that can never grow, because A-verity follows it. Now only the
    ESP, the payload (root A + its verity tree) and the pristine var are
    copied, partition by partition, from the live medium -- the same
    live-source model execute_coexist_install() uses -- and slot B stays
    empty. Progress is byte-level (dd_with_progress), and the disk identity
    is re-validated against a fresh inventory() call rather than the plan.
    """
    progress = new_progress()
    current = next((disk for disk in inventory() if disk["stableId"] == plan["target"]["stableId"]), None)
    if not current or not current["eligible"] or current["path"] != plan["target"]["path"]:
        raise InstallerError("TARGET_CHANGED", "The target identity changed after planning.")
    source = erase_install_source_status()
    if not source["ready"]:
        raise InstallerError("SOURCE_NOT_READY", source["reason"])
    layout = erase_layout(live_disk_partitions())
    if erase_layout_required_bytes(layout) > current["size"]:
        raise InstallerError("TARGET_TOO_SMALL", "The target is too small for the AppMageOS system slots.")

    target_stat = os.stat(current["path"], follow_symlinks=False)
    if not stat.S_ISBLK(target_stat.st_mode):
        raise InstallerError("TARGET_CHANGED", "The target is no longer a block device.")

    disk_path = current["path"]
    release_block_holders(current.get("children"))
    # A protected install's var is created by systemd-repart (LUKS2 + TPM2, filled from
    # the medium's var) in the range sgdisk leaves free at the end of the disk; otherwise the
    # medium's var is copied block for block as before.
    protected = plan_is_protected(plan)
    var_part = next(part for part in layout if part["role"] == "var")
    fixed = [part for part in layout if not (protected and part["role"] == "var")]
    copies = {part["role"]: partition_copy(part["copyFrom"], part["copyBytes"], part.get("fstype") or "")
              for part in fixed if part.get("copyFrom")}
    progress.plan([
        Phase("partition", "Creating partitions", SMALL_WORK),
        *[Phase(f"copy-{role}", "Writing system image", size) for role, (size, _sparse) in copies.items()],
        *storage_phases(protected, var_part["copyBytes"] if protected else 0),
        *closing_phases(plan)])
    progress.start("partition")
    # A fresh GPT gives the disk its own GUID; sgdisk gives every new
    # partition a random PARTUUID unless the layout keeps the medium's.
    subprocess.run(["sgdisk", "--zap-all", disk_path], check=True, timeout=60)
    sgdisk_args = []
    for number, part in enumerate(fixed, start=1):
        end = f"+{_ceil_mib(part['sizeBytes'])}M" if part["sizeBytes"] else "0"
        sgdisk_args += [f"-n{number}:0:{end}", f"-t{number}:{part['type']}", f"-c{number}:{part['label']}"]
        if part.get("partuuid"):
            sgdisk_args.append(f"-u{number}:{part['partuuid']}")
    subprocess.run(["sgdisk", "-o"] + sgdisk_args + [disk_path], check=True, timeout=60)
    reread_partition_table(disk_path)
    subprocess.run(["udevadm", "settle", "--timeout=30"], check=True, timeout=35)

    devices = {part["role"]: partition_device_path(disk_path, number) for number, part in enumerate(fixed, start=1)}
    discard_new_partitions([devices[part["role"]] for part in fixed])
    for part in fixed:
        if part["role"] in copies:
            copy_bytes, sparse = copies[part["role"]]
            dd_with_progress(part["copyFrom"], devices[part["role"]], copy_bytes, progress, f"copy-{part['role']}", sparse=sparse)
    root = next(part for part in layout if part["role"] == "root")
    grow_root_filesystem(devices["root"], root.get("fstype"))

    def establish(tmp_mount):
        # See ensure_var_subvolumes()'s docstring: this is the erase-install
        # var, copied from the (never-yet-booted) source image's own
        # pristine var partition -- the one-time establishment point.
        ensure_var_subvolumes(tmp_mount)
        subprocess.run(
            ["/usr/lib/appmage/appmage-mark-installed", str(tmp_mount)],
            env={**os.environ, "APPMAGE_INSTALL_SOURCE": "disk"},
            check=True, timeout=15,
        )
        copy_wifi_credentials(tmp_mount)
        # The first person: their home is created now on the target
        # (provision_first_person); a failure fails the install.
        provision_first_person(tmp_mount, plan["profile"], plan["_password"], plan.get("_account"), plan.get("_carry"))
        record_disk_protection(tmp_mount, plan, disk_path)
        flush_filesystem(tmp_mount)

    if protected:
        try:
            var_device = create_protected_var(
                disk_path, plan["_recoveryKey"], source_device=var_part["copyFrom"], partuuid=var_part.get("partuuid"),
                size_bytes=None, language=plan["profile"].get("language"),
                progress=progress)
        except InstallerError as error:
            if error.code == "ENCRYPTION_SETUP_FAILED":
                zap_failed_protected_disk(disk_path)
            raise
        with measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK), \
                protected_var_mounted(var_device, plan["_recoveryKey"], "var-mount.") as tmp_mount:
            establish(tmp_mount)
    else:
        progress.start("storage")
        var_device = devices["var"]
        tmp_mount = pathlib.Path(subprocess.run(
            ["mktemp", "-d", "/run/appmage/var-mount.XXXXXX"],
            capture_output=True, text=True, check=True, timeout=10,
        ).stdout.strip())
        try:
            subprocess.run(["mount", "-t", "btrfs", var_device, str(tmp_mount)], check=True, timeout=30)
            # The var partition was created at its full size, but the btrfs
            # copied into it is still the medium's minimized one: grow the
            # filesystem to the partition (same as commit_var_to_disk()).
            subprocess.run(["btrfs", "filesystem", "resize", "max", str(tmp_mount)], check=True, timeout=30)
            with measured(progress, "setup", disk_path, carried_bytes(plan) + SMALL_WORK):
                establish(tmp_mount)
        finally:
            subprocess.run(["umount", str(tmp_mount)], check=False, timeout=30)
            tmp_mount.rmdir()

    # Register a real, first-in-BootOrder NVRAM entry for the freshly
    # written disk. The erase path historically registered NONE, leaving
    # the machine dependent on the firmware's \EFI\BOOT\BOOTX64.EFI
    # fallback -- which is not guaranteed and left a test machine unbootable.
    # Then drop any transient removable-media entry that still
    # points at the install source, so a stick left in the port can't boot
    # the installer again. Best-effort: a firmware/VM without working
    # efibootmgr NVRAM (rare on real UEFI hardware) must not fail the whole
    # install over the boot-menu cosmetics.
    progress.start("boot")
    try:
        register_installed_disk_boot_entry(current["path"])
        prune_removable_media_boot_entries(source_disks())
    except BootFilesNotWritten:
        raise
    except Exception as boot_error:  # noqa: BLE001 - deliberately non-fatal
        print(f"erase-install: boot-entry registration failed (continuing): {boot_error}",
              file=sys.stderr, flush=True)

    flush_target(progress, disk_path)
    result = {"success": True, "target": disk_path, "rebootRequired": True}
    # Written durably to disk BEFORE the self-disable call below, which
    # kills this very process -- see write_execution_progress()'s
    # docstring for why this can't wait until after the subprocess call
    # returns control to the caller.
    progress.finish(result)
    retire_installer_service()
    return result


def execution_failed(error):
    """The terminal state of a failed background installation. Only the
    stable code reaches the progress file and so the installer window; the
    exception's own text (command output, device paths) goes to the journal
    (first-run spec §4)."""
    code = error_code(error)
    logging.getLogger("appmage-installerd").error("installation failed (%s): %s", code, error)
    write_execution_progress(0, 0, None, complete=True, success=False, error=code)
    return {"running": False, "complete": True, "success": False, "error": code, "result": None}


# Nothing may power off, sleep or log out the computer while an
# installation writes to a drive. logind holds a block inhibitor for as long as its file
# descriptor stays open; the run closes it when it ends, and the process exiting (the
# service stops itself after a successful install) closes it as well.
INSTALL_INHIBIT_WHAT = "shutdown:sleep:idle:handle-lid-switch:handle-power-key:handle-suspend-key"
INSTALL_INHIBIT_WHO = "AppMageOS installer"
INSTALL_INHIBIT_WHY = "Installing AppMageOS"


def take_install_inhibitor(bus):
    """A logind block inhibitor for the whole install, as an open file descriptor, or None
    when logind can't give one (the install still runs; the desktop refuses power actions too)."""
    if bus is None:
        return None
    try:
        manager = dbus.Interface(bus.get_object("org.freedesktop.login1", "/org/freedesktop/login1"),
                                 "org.freedesktop.login1.Manager")
        handle = manager.Inhibit(INSTALL_INHIBIT_WHAT, INSTALL_INHIBIT_WHO, INSTALL_INHIBIT_WHY, "block")
        return handle.take() if hasattr(handle, "take") else int(handle)
    except Exception as error:  # noqa: BLE001 -- never stop an install over the inhibitor
        logging.getLogger("appmage-installerd").warning("could not hold the shutdown inhibitor: %s", error)
        return None


def release_install_inhibitor(fd):
    if fd is None:
        return
    try:
        os.close(fd)
    except OSError:
        pass


class InstallerService(dbus.service.Object):
    def __init__(self, bus):
        self.bus = bus
        self.plans = {}
        self.authority = polkit.authority(bus)
        # ExecutePlan's coexist-install branch runs on a background
        # thread rather than blocking the handler itself: dbus-python's
        # GLib mainloop is single-threaded, so a long-running method
        # call executing synchronously in its own handler would starve
        # every other D-Bus message -- including GetExecutionProgress
        # polls from the UI -- for the whole duration of the install.
        # Running it here keeps the mainloop free to keep answering
        # progress polls concurrently.
        self.execution_state = {"running": False, "complete": False, "success": None, "error": None, "result": None}
        super().__init__(dbus.service.BusName(BUS_NAME, bus), OBJECT_PATH)

    # What a plan past its time still needs: plan_key gives a new plan of the same person and drive the key they may have saved.
    KEPT_AFTER_EXPIRY = ("expiresAt", "_recoveryKey", "_carriedKey", "_keyLineage", "_keyOwner")

    def keep_plan(self, plan_id, plan):
        """Remember a new plan. One that can no longer run loses its password and account."""
        now = int(time.time())
        for earlier in self.plans.values():
            if earlier["expiresAt"] < now:
                for name in set(earlier) - set(self.KEPT_AFTER_EXPIRY):
                    del earlier[name]
        self.plans[plan_id] = plan

    def start_execution(self, run, plan):
        """Run one installation on a background thread, holding the logind inhibitor from
        here until the run ends (success, failure or cancel). The passwords and keys of the other plans go
        now, this plan's when the run ends; the window follows the progress, not the plan. Only this plan's
        recovery key stays until an installation succeeds: one that fails is tried again with the key the
        person has already seen or saved. What stays is expired, so it can't run or be saved from."""
        self.plans.clear()
        if plan.get("_recoveryKey") or plan.get("_carriedKey"):
            self.plans[plan.get("id")] = {**{name: plan[name] for name in self.KEPT_AFTER_EXPIRY if name in plan}, "expiresAt": 0}
        clear_execution_progress()
        self.execution_state = {"running": True, "complete": False, "success": None, "error": None, "result": None}
        inhibitor = take_install_inhibitor(getattr(self, "bus", None))

        def held():
            try:
                # "running" is set, so no new check starts; the ones there are end before the first write.
                target = plan.get("target") or {}
                if not self.drive_checks().stop(wait=15) and target.get("path") and self.drive_checks().holds(target.get("stableId"), target["path"]):
                    self.execution_state = execution_failed(InstallerError("DISK_BUSY", "a check of this drive hangs"))
                    return
                run(plan)
                if self.execution_state.get("success"):
                    self.plans.clear()
            finally:
                plan.clear()
                release_install_inhibitor(inhibitor)

        threading.Thread(target=held, daemon=True).start()
        return json.dumps({"started": True})

    def _run_coexist_execution(self, plan):
        try:
            result = execute_coexist_install(plan, plan["_password"])
            # execute_coexist_install() already wrote this same terminal
            # state to the durable progress file itself, immediately
            # before disabling/stopping this service (its own final
            # action on success) -- this in-memory update is only
            # reached at all if that self-stop somehow didn't kill this
            # process, and is otherwise redundant with the file.
            self.execution_state = {"running": False, "complete": True, "success": True, "error": None, "result": result}
        except Exception as error:
            # Unlike the success path, a failure never kills this
            # process -- but write the same terminal shape to the file
            # anyway, so GetExecutionProgress() has one consistent
            # source of truth regardless of outcome.
            self.execution_state = execution_failed(error)

    def _run_manual_execution(self, plan):
        try:
            result = execute_manual_install(plan, plan["_password"])
            self.execution_state = {"running": False, "complete": True, "success": True, "error": None, "result": result}
        except Exception as error:
            self.execution_state = execution_failed(error)

    def _run_erase_execution(self, plan):
        try:
            result = execute_erase_install(plan)
            self.execution_state = {"running": False, "complete": True, "success": True, "error": None, "result": result}
        except Exception as error:
            self.execution_state = execution_failed(error)

    def _run_reinstall_execution(self, plan):
        try:
            result = execute_reinstall_install(plan, plan["_password"])
            self.execution_state = {"running": False, "complete": True, "success": True, "error": None, "result": result}
        except Exception as error:
            self.execution_state = execution_failed(error)

    def _run_portable_execution(self, plan):
        try:
            result = apply_portable_profile(plan, plan["_password"])
            self.execution_state = {"running": False, "complete": True, "success": True, "error": None, "result": result}
        except Exception as error:
            self.execution_state = execution_failed(error)

    def drive_checks(self):
        return self.__dict__.setdefault("_drive_checks", drive_checks.DriveChecks(
            lambda drive: [*drive_checks.UNSHARE, sys.executable, os.path.abspath(__file__), "--check-alongside", drive]))

    def require_no_installation(self):
        if (getattr(self, "execution_state", None) or {}).get("running"):
            raise bus_error("INSTALL_RUNNING", "An installation is already running.", "Busy")

    def require_drives_free(self):
        """Before this service looks at the drives itself: nothing is mounted or probed under a running installation, and a
        check that still runs would make a drive look as if it were in use."""
        self.require_no_installation()
        self.drive_checks().stop()

    def require_available(self):
        if is_installed():
            raise bus_error("INSTALLED_SYSTEM", "The installer is unavailable on an installed system.", "Unavailable")
        return "development" if is_development() else "live"

    def authorize(self, sender):
        subject = ("system-bus-name", {"name": dbus.String(sender, variant_level=1)})
        action = "org.appmage.installer.execute"
        answer = self.authority.CheckAuthorization(
            subject, action, dbus.Dictionary({}, signature="ss"), dbus.UInt32(1), "", timeout=300
        )
        if not polkit.is_yes(answer, action):
            raise bus_error("NOT_AUTHORIZED", "Administrator authentication is required.", "NotAuthorized")

    def sender_uid(self, sender):
        """The Unix user of a D-Bus caller (kernel-checked by the bus), or None."""
        if not sender:
            return None
        try:
            return int(self.bus.get_unix_user(sender))
        except (dbus.exceptions.DBusException, TypeError, ValueError):
            return None

    def carried(self, profile_json, sender):
        """The plan's private fields for a carried AppMage Account (carried_account): the
        account, and when it holds a token, the user that handed it over. Only that user may
        execute the plan (require_account_owner), so a token from one session never lands in a
        home another caller installs. A caller whose user can't be told hands over no token."""
        account = carried_account(profile_json)
        if not account:
            return {}
        if account.get("refreshToken"):
            owner = self.sender_uid(sender)
            if owner is None:
                account.pop("refreshToken")
                return {"_account": account}
            return {"_account": account, "_accountOwner": owner}
        return {"_account": account}

    def plan_key(self, profile_json, sender, target, profile, *, kept=False, enabled=True):
        """This computer's recovery key for a new plan (the machine key of the encrypted
        var, made at plan time and shown on Review). A re-plan of the same target and
        user, by the same caller, keeps the key the person may already have seen or saved; a new
        target or user gets a new one. recoveryKeyChanged: a key was made before this one, and it is
        not this one. The client names
        only the earlier plan's id (profile "previousPlan"); the key itself never leaves this
        process except in plan_reply. A plan without a new encrypted var (a kept account, or
        encryption off or unavailable) makes no key but carries the earlier one forward, so
        turning encryption back on still reuses it. Returns (key, private fields, public fields)."""
        try:
            previous_id = str(json.loads(str(profile_json)).get("previousPlan") or "")
        except (TypeError, ValueError, AttributeError):
            previous_id = ""
        previous = self.plans.get(previous_id) if previous_id else None
        earlier = (previous or {}).get("_recoveryKey") or (previous or {}).get("_carriedKey")
        lineage = [str(target), str(profile.get("username") or "")]
        owner = self.sender_uid(sender)
        same = bool(earlier) and owner is not None and previous.get("_keyOwner") == owner and previous.get("_keyLineage") == lineage
        private = {"_keyLineage": lineage, "_keyOwner": owner}
        if kept or not enabled:
            return None, {**private, **({"_carriedKey": earlier} if same else {})}, {}
        if same:
            return earlier, private, {"recoveryKeyChanged": False}
        made_before, self._key_made = getattr(self, "_key_made", False), True
        return recovery_key.make(), private, {"recoveryKeyChanged": made_before}

    def tpm(self):
        """§5.1: the TPM2 check, made once per installer run (a TPM does not appear or go away
        while the live session runs) and never by the window itself."""
        status = getattr(self, "_tpm_status", None)
        if status is None:
            status = self._tpm_status = disk_protection.tpm2_status()
            LOG.info("TPM2 for disk encryption: %s", "available" if status["available"] else status["reason"])
        return status

    def encryption_for(self, profile_json, operation, *, kept_encrypted=False):
        """The plan's `encryption` field: profile "encrypt": true is the person's choice, ignored when
        no TPM2 works (§5.1). Off unless asked for, so the release
        does not depend on it: until the recovery key is saved to the account, a
        drive that doesn't unlock at startup and a key nobody kept lock the person out."""
        try:
            requested = json.loads(str(profile_json)).get("encrypt") is True
        except (TypeError, ValueError, AttributeError):
            requested = False
        tpm = self.tpm() if operation in ("erase-install", "coexist-install", "manual-install", "reinstall-reset") else {}
        return disk_protection.plan_encryption(tpm, operation=operation, requested=requested, kept_encrypted=kept_encrypted)

    def carry_fields(self, profile_json, sender):
        """The plan's private "_carry" (carried_files) from the live home of the user making the
        plan, and its public summary for the review. A caller whose user can't be told carries
        no files (settings still come along)."""
        try:
            carry = carried_files(profile_json, self.sender_uid(sender))
        except InstallerError as error:
            raise bus_error(error.code, str(error), "TargetTooSmall")
        if not carry:
            return {}, {}
        summary = {"folders": carry.get("folders", []), "bytes": carry.get("bytes", 0), "settings": bool(carry.get("settings"))}
        return {"_carry": carry}, {"carry": summary}

    def require_account_owner(self, plan, sender):
        if (plan.get("_account") or {}).get("refreshToken") and self.sender_uid(sender) != plan.get("_accountOwner"):
            raise bus_error("ACCOUNT_OWNER_MISMATCH", "Only the session that signed in may install with its AppMage Account sign-in.", "NotAuthorized")

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def GetStatus(self):
        installed = is_installed()
        mode = "installed" if installed else ("development" if is_development() else "live")
        available = not installed
        source = erase_install_source_status()
        development = development_status()
        portable = portable_media_status()
        return json.dumps({
            "mode": mode,
            "available": available,
            "executionReady": available and source["ready"],
            "readinessReason": source["reason"],
            "developmentSetupAvailable": development["available"],
            "developmentConfigured": development["configured"],
            "portableSetupAvailable": portable["available"],
            "portableSetupReason": portable["reason"],
            "hibernationNote": hibernation_note() if available else None,
            "diskInstallAvailable": DISK_INSTALL_ENABLED and source["ready"],
        })

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def ListDisks(self):
        self.require_available()
        self.require_drives_free()
        return json.dumps(inventory())

    @dbus.service.method(INTERFACE, in_signature="", out_signature="s")
    def GetExecutionProgress(self):
        """Polled by the UI while ExecutePlan's background execution
        thread (see _run_coexist_execution) is still running -- read-only,
        no authorization needed (nothing here can affect the system), and
        deliberately not gated by require_available() either, since it
        must keep working right up until ExecutePlan disables this
        service at the very end of a successful install.

        The progress FILE, not self.execution_state, is authoritative
        for completion: a successful install disables and stops this
        service as its own last action, which kills this process and
        (via Restart=on-failure) replaces it with a fresh one whose
        in-memory execution_state has reset to "not complete" --
        durable file state survives that restart, in-memory state
        doesn't. self.execution_state is only used here for the
        "running" flag while a plan is genuinely still in flight in
        this same process, before any terminal file state exists yet.
        """
        progress = install_progress.with_idle_seconds(read_execution_progress())
        if progress and progress.get("complete"):
            return json.dumps(progress)
        base = progress or {"stepIndex": 0, "stepTotal": 0, "label": None, "percent": None}
        return json.dumps({**base, **self.execution_state})

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s", sender_keyword="sender")
    def CreateErasePlan(self, stable_id, profile_json, sender=None):
        mode = self.require_available()
        self.require_drives_free()
        try:
            profile, password = validated_profile(profile_json, require_password=True)
        except ValueError as error:
            raise bus_error(error_code(error, "PROFILE_INVALID"), str(error), "InvalidProfile")
        match = next((disk for disk in inventory() if disk["stableId"] == str(stable_id)), None)
        if match and "running-system-source" in match.get("ineligibleReasons", []):
            refuse_running_from_target(match["path"])
        if not match or not match["eligible"]:
            raise bus_error("TARGET_NOT_ELIGIBLE", "The selected target is not eligible.", "InvalidTarget")
        # eligible only guarantees the disk clears the static
        # MIN_TARGET_BYTES floor. Check the real layout -- the installer's
        # own slots plus the medium's ESP and var -- against the real disk
        # here too, so an undersized target is rejected at plan time
        # instead of only failing later inside execute_erase_install().
        source = erase_install_source_status()
        if not source["ready"]:
            raise bus_error("SOURCE_NOT_READY", source["reason"], "NotReady")
        try:
            layout = erase_layout(live_disk_partitions())
        except RuntimeError as error:
            raise bus_error(error_code(error, "SOURCE_NOT_READY"), str(error), "NotReady")
        required_bytes = erase_layout_required_bytes(layout)
        if required_bytes > match["size"]:
            raise bus_error("TARGET_TOO_SMALL", "The target is too small for the AppMageOS system slots.", "TargetTooSmall")
        fixed_bytes = sum(part["sizeBytes"] for part in layout if part["sizeBytes"])
        carry, carry_summary = self.carry_fields(profile_json, sender)
        encryption = self.encryption_for(profile_json, "erase-install")
        changes = [{"action": "erase", "scope": "entire-disk"}]
        for part in layout:
            change = {"action": "create", "type": part["role"],
                      "sizeBytes": part["sizeBytes"] or match["size"] - fixed_bytes - COEXIST_FREE_SPACE_MARGIN_BYTES}
            if part.get("copyFrom"):
                change["copyFrom"] = part["copyFrom"]
            changes.append(change)
        plan_id = str(uuid.uuid4())
        plan = {
            "schemaVersion": 1,
            "id": plan_id,
            "createdAt": int(time.time()),
            "expiresAt": int(time.time()) + 600,
            "mode": mode,
            "operation": "erase-install",
            "profile": profile,
            "target": {key: match[key] for key in ("path", "stableId", "size", "model", "serial")},
            "changes": changes,
            "encryption": encryption,
            # The old recovery key of an encrypted AppMageOS on this drive stops working (§8).
            "replacesEncryptedDrive": bool(match.get("appmageVarEncrypted")),
        }
        key, key_private, key_public = self.plan_key(profile_json, sender, match["stableId"], profile,
                                                     enabled=encryption["enabled"])
        plan.update(carry_summary)
        plan.update(key_public)
        self.keep_plan(plan_id, {**plan, "_password": password, "_recoveryKey": key, **key_private, **self.carried(profile_json, sender), **carry})
        return plan_reply(plan, key)

    @dbus.service.method(INTERFACE, in_signature="sss", out_signature="s", sender_keyword="sender")
    def CreateCoexistPlan(self, stable_id, strategy_json, profile_json, sender=None):
        """Plans installing AppMageOS alongside whatever is already on
        this disk, inside its existing GPT. strategy_json is
        {"useFreeSpaceBytes": N, "shrink": null | {"partition": "/dev/...", "toBytes": N}} --
        useFreeSpaceBytes is always the *total* space AppMageOS gets
        (already-free space, plus whatever a shrink frees up if given)."""
        mode = self.require_available()
        self.require_drives_free()
        try:
            profile, password = validated_profile(profile_json, require_password=True)
        except ValueError as error:
            raise bus_error(error_code(error, "PROFILE_INVALID"), str(error), "InvalidProfile")
        try:
            strategy = json.loads(str(strategy_json))
            requested_bytes = int(strategy["useFreeSpaceBytes"])
            shrink_request = strategy.get("shrink")
        except (TypeError, ValueError, KeyError, json.JSONDecodeError):
            raise bus_error("STRATEGY_INVALID", "Invalid installation strategy.", "InvalidTarget")
        disks = inventory()
        match = next((disk for disk in disks if disk["stableId"] == str(stable_id)), None)
        if not match:
            raise bus_error("TARGET_NOT_ELIGIBLE", "The selected target is not eligible.", "InvalidTarget")
        confirmed, gone = confirmed_shut_down(profile_json), confirmed_shut_down(profile_json, "hibernatedSystemGone")
        try:
            esp_path, marked = refuse_alongside(match, disks, confirmed=confirmed, gone=gone)
        except InstallerError as error:
            raise bus_error(error.code, str(error), "InvalidTarget")
        gpt_backup = match.get("gptBackup")
        try:
            source = live_coexist_source()
        except RuntimeError as error:
            raise bus_error(error_code(error, "SOURCE_NOT_READY"), str(error), "NotReady")

        shrink_change = None
        freed_bytes = 0
        if shrink_request is not None:
            try:
                shrink_device = str(shrink_request["partition"])
                shrink_to_bytes = int(shrink_request["toBytes"])
            except (TypeError, ValueError, KeyError):
                raise bus_error("STRATEGY_INVALID", "Invalid shrink selection.", "InvalidTarget")
            child = next((c for c in match["children"] if c.get("path") == shrink_device and c.get("type") == "part"), None)
            fstype = str((child or {}).get("fstype") or "").lower()
            if not child or fstype not in SHRINKABLE_FSTYPES:
                raise bus_error("SHRINK_UNSUPPORTED", "The selected partition cannot be shrunk.", "InvalidTarget")
            if child.get("mountpoints") and any(child.get("mountpoints")):
                raise bus_error("SHRINK_PARTITION_IN_USE", "The selected partition is currently mounted and cannot be shrunk.", "InvalidTarget")
            original_bytes = int(child.get("size") or 0)
            if shrink_to_bytes < SHRINK_MIN_REMAINING_BYTES:
                raise bus_error("SHRINK_TOO_FAR", "That would leave the existing installation too small to keep using safely.", "TargetTooSmall")
            # Whole MiB: every file system and sector size can end there.
            shrink_to_bytes -= shrink_to_bytes % MIB
            if shrink_to_bytes >= original_bytes:
                raise bus_error("STRATEGY_INVALID", "The shrink target must be smaller than the partition's current size.", "InvalidTarget")
            freed_bytes = original_bytes - shrink_to_bytes
            shrink_change = {
                "action": "shrink", "partition": shrink_device, "fstype": fstype,
                "fromBytesApprox": original_bytes, "toBytes": shrink_to_bytes, "partuuid": child.get("partuuid"),
            }

        try:
            new_partitions = alongside_partitions(requested_bytes, source)
        except InstallerError as error:
            raise bus_error(error.code, str(error), "TargetTooSmall" if error.code == "SPACE_TOO_SMALL" else "NotReady")
        available = match["estimatedFreeBytes"] + freed_bytes - COEXIST_FREE_SPACE_MARGIN_BYTES
        if requested_bytes > available:
            raise bus_error("TARGET_CHANGED", "The selected space exceeds what's actually available on this disk.", "TargetTooSmall")
        carry, carry_summary = self.carry_fields(profile_json, sender)
        encryption = self.encryption_for(profile_json, "coexist-install")
        plan_id = str(uuid.uuid4())
        changes = []
        if gpt_backup == "misplaced":
            # The first write after confirmation: no partition moves or changes.
            changes.append({"action": "relocate-backup-gpt"})
        if shrink_change:
            changes.append(shrink_change)
        changes += [*new_partitions, {"action": "merge-esp", "partition": esp_path}]
        try:
            refuse_space_in_pieces(match["path"], changes, encryption["enabled"])
        except InstallerError as error:
            raise bus_error(error.code, str(error), "InvalidTarget")
        plan = {
            "schemaVersion": 1,
            "id": plan_id,
            "createdAt": int(time.time()),
            "expiresAt": int(time.time()) + 600,
            "mode": mode,
            "operation": "coexist-install",
            "profile": profile,
            "target": {key: match[key] for key in ("path", "stableId", "size", "model", "serial")},
            "existingOperatingSystems": match["detectedOperatingSystems"],
            "esp": {"partition": esp_path},
            "changes": changes,
            "encryption": encryption,
            "otherSystemShutDown": confirmed, "hibernatedSystemGone": gone, "efiPartitionMarked": marked,
        }
        key, key_private, key_public = self.plan_key(profile_json, sender, match["stableId"], profile,
                                                     enabled=encryption["enabled"])
        plan.update(carry_summary)
        plan.update(key_public)
        self.keep_plan(plan_id, {**plan, "_password": password, "_recoveryKey": key, **key_private, **self.carried(profile_json, sender), **carry})
        return plan_reply(plan, key)

    def _manual_drive(self, stable_id, look_again):
        """(disk, table, rows, ESP report) of a drive whose partitions may be chosen, looked through
        once for each state of its table while the person chooses, and again (LOOK_AGAIN) for the plan."""
        self.require_available()
        self.require_drives_free()
        disk = next((d for d in inventory() if d["stableId"] == str(stable_id)), None)
        if not disk:
            raise bus_error("TARGET_NOT_ELIGIBLE", "The selected target is not eligible.", "InvalidTarget")
        refusal = manual_drive_refusal(disk)
        if refusal:
            raise bus_error(refusal, f"The partitions of {disk['path']} can't be chosen.", "InvalidTarget")
        try:
            table = manual_partitions.read_table(disk["path"], logical_sector(disk["path"]))
            refuse_other_kernel_view(disk["path"], table)
        except (InstallerError, manual_partitions.PartitionError) as error:
            raise bus_error(error.code, str(error), "InvalidTarget")
        except OSError as error:
            LOG.error("reading the partition table failed: %s", type(error).__name__)
            raise bus_error("PARTITION_TABLE_DAMAGED", "The partition table could not be read.", "InvalidTarget")
        scans = self.__dict__.setdefault("_manual_scans", {})
        scan = scans.get(disk["path"])
        if look_again or not scan or scan[0] != table.digest:
            drive_rows = manual_partitions.rows(table, manual_drive_contents(disk, table), _ROOT_LABEL_PATTERN)
            scan = scans[disk["path"]] = (table.digest, drive_rows, manual_esp_report(disk, table, drive_rows))
        return disk, table, scan[1], scan[2]

    def _manual_plan(self, stable_id, choices_json, *, look_again=False):
        disk, table, drive_rows, esp = self._manual_drive(stable_id, look_again)
        try:
            choices = json.loads(str(choices_json))
            if not isinstance(choices, dict):
                raise ValueError("choices is not an object")
            choices = {str(row): str(choice) for row, choice in choices.items()}
        except (TypeError, ValueError):
            raise bus_error("STRATEGY_INVALID", "Invalid partition choices.", "InvalidTarget")
        try:
            source = live_coexist_source()
            uuids, names = manual_identities(source)
            planned = manual_partitions.make_plan(table, drive_rows, choices, manual_needed(source), esp=esp, uuids=uuids, names=names)
        except manual_partitions.PartitionError as error:
            raise bus_error(error.code, str(error), "InvalidTarget")
        except RuntimeError as error:
            raise bus_error(error_code(error, "SOURCE_NOT_READY"), str(error), "NotReady")
        return disk, drive_rows, planned

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", async_callbacks=("reply", "error"))
    def CheckAlongside(self, stable_id, reply, error):
        """Would CreateCoexistPlan refuse this drive as it is now, and why (refused: a code or null)? If not, space has the
        sizes to offer (alongside_space()). The two things the person
        may still confirm in the window count as confirmed here. The answer comes later, from alongside_answer() in a program
        of its own (appmage_drive_checks.py); a drive that hangs holds up nobody else."""
        try:
            self.require_available()
            self.require_no_installation()
        except dbus.exceptions.DBusException as refusal:
            error(refusal)
            return
        self.drive_checks().ask(str(stable_id), lambda answer: GLib.idle_add(lambda: reply(json.dumps(answer)) and False))

    @dbus.service.method(INTERFACE, in_signature="ss", out_signature="s")
    def CheckPartitionChoices(self, stable_id, choices_json):
        """The partitions of a drive, and what CHOICES_JSON ({row id: choice}, {} for none) would do:
        the lists for the review, what is missing, and why it can't be installed. Writes nothing."""
        _disk, drive_rows, planned = self._manual_plan(stable_id, choices_json)
        return json.dumps({"rows": drive_rows, **{key: planned[key] for key in ("erased", "kept", "made", "problems", "notices", "space")}})

    @dbus.service.method(INTERFACE, in_signature="sss", out_signature="s", sender_keyword="sender")
    def CreateManualPlan(self, stable_id, choices_json, profile_json, sender=None):
        """Plans installing AppMageOS into the partitions the person chose."""
        mode = self.require_available()
        try:
            profile, password = validated_profile(profile_json, require_password=True)
        except ValueError as error:
            raise bus_error(error_code(error, "PROFILE_INVALID"), str(error), "InvalidProfile")
        disk, _rows, planned = self._manual_plan(stable_id, choices_json, look_again=True)
        if planned["problems"]:
            raise bus_error(planned["problems"][0]["code"], "The chosen partitions can't take AppMageOS.", "InvalidTarget")
        confirmed, gone = confirmed_shut_down(profile_json), confirmed_shut_down(profile_json, "hibernatedSystemGone")
        try:
            marked = refuse_unsafe_manual(disk, inventory(), planned, confirmed, gone)
        except InstallerError as error:
            raise bus_error(error.code, str(error), "InvalidTarget")
        carry, carry_summary = self.carry_fields(profile_json, sender)
        encryption = self.encryption_for(profile_json, "manual-install")
        plan_id = str(uuid.uuid4())
        plan = {
            "schemaVersion": 1, "id": plan_id, "createdAt": int(time.time()), "expiresAt": int(time.time()) + 600,
            "mode": mode, "operation": "manual-install", "profile": profile,
            "target": {key: disk[key] for key in ("path", "stableId", "size", "model", "serial")},
            "existingOperatingSystems": disk["detectedOperatingSystems"],
            "changes": [], "encryption": encryption, "otherSystemShutDown": confirmed,
            "hibernatedSystemGone": gone, "efiPartitionMarked": marked,
            **{key: planned[key] for key in ("erased", "kept", "made", "notices", "space", "esp", "table")},
        }
        key, key_private, key_public = self.plan_key(profile_json, sender, disk["stableId"], profile, enabled=encryption["enabled"])
        plan.update(carry_summary)
        plan.update(key_public)
        self.plans[plan_id] = {**plan, "_password": password, "_recoveryKey": key, **key_private, **self.carried(profile_json, sender), **carry}
        return plan_reply(plan, key)

    @dbus.service.method(INTERFACE, in_signature="sss", out_signature="s", sender_keyword="sender")
    def CreateReinstallPlan(self, stable_id, mode, profile_json, sender=None):
        """Plans overwriting an AppMageOS install this same installer
        (a previous run, on this same disk) already created -- found via
        find_existing_appmageos_partitions(), never by guessing. Without
        this, running CreateCoexistPlan again against a disk that
        already has AppMageOS on it just creates a THIRD, redundant set
        of root/var/xbootldr partitions alongside the orphaned old ones
        (confirmed this is exactly what happened during earlier testing
        this session) -- there was no path to actually overwrite.

        mode="reset": deletes and recreates root, var, AND xbootldr --
        var's data (the previous install's /home, app state, etc.) is
        gone. mode="retain": deletes and recreates only root and
        xbootldr; the existing var partition and everything in it is
        left completely untouched and reused as-is.
        """
        mode_arg = str(mode)
        if mode_arg not in ("reset", "retain"):
            raise bus_error("STRATEGY_INVALID", "mode must be 'reset' or 'retain'.", "InvalidTarget")
        install_mode = self.require_available()
        self.require_drives_free()
        disks = inventory()
        match = next((disk for disk in disks if disk["stableId"] == str(stable_id)), None)
        # Keeping the files of a protected install needs this computer's
        # recovery key alone, typed on step 2 instead of the account password.
        typed_key = typed_recovery_key(profile_json)
        keeps_encrypted = mode_arg == "retain" and bool((match or {}).get("appmageVarEncrypted"))
        try:
            # Keeping data can resume a partly set-up account on the kept var, where the
            # password only has to open that home: any non-empty one here. A new account
            # still gets MIN_PASSWORD_LENGTH, in provision_first_person().
            profile, password = validated_profile(profile_json, require_password=not (keeps_encrypted and typed_key),
                                                  min_password=1)
        except ValueError as error:
            raise bus_error(error_code(error, "PROFILE_INVALID"), str(error), "InvalidProfile")
        if not match:
            raise bus_error("TARGET_NOT_ELIGIBLE", "The selected target is not eligible.", "InvalidTarget")
        refuse_running_from_target(match["path"])
        existing = find_existing_appmageos_partitions(match["children"])
        if not existing:
            raise bus_error("NO_EXISTING_INSTALL", "No existing AppMageOS install (root-x86-64/var/xbootldr partitions) was found on this disk.", "InvalidTarget")
        gone = confirmed_shut_down(profile_json, "hibernatedSystemGone")
        try:
            refuse_hibernated_beside(match, disks, existing, gone)
        except InstallerError as error:
            raise bus_error(error.code, str(error), "InvalidTarget")
        esp_path = find_existing_esp(match["children"])
        if not esp_path:
            raise bus_error("NO_EFI_PARTITION", "No EFI System Partition was found on this disk.", "InvalidTarget")
        try:
            refuse_foreign_start_program(match, esp_path, existing)
        except InstallerError as error:
            raise bus_error(error.code, str(error), "InvalidTarget")
        try:
            source = live_coexist_source()
        except RuntimeError as error:
            raise bus_error(error_code(error, "SOURCE_NOT_READY"), str(error), "NotReady")

        def child_size(path):
            return int(next((c for c in match["children"] if c.get("path") == path), {}).get("size") or 0)

        verity = source.get("verity")
        live_verity_bytes = verity["verityBytes"] if verity else 0
        if source["rootBytes"] > SYSTEM_SLOT_BYTES or live_verity_bytes > SYSTEM_SLOT_VERITY_BYTES:
            raise bus_error("SOURCE_NOT_READY", "The system image is larger than an install slot.", "NotReady")
        # An erase-installed disk has no XBOOTLDR: its UKI lives on its own ESP, which the
        # reinstall refreshes in place (erase_layout_boot_esp). Nothing is added to its layout.
        boot_on_esp = not existing.get("xbootldr")
        xbootldr_bytes = 0 if boot_on_esp else (child_size(existing["xbootldr"]) or COEXIST_XBOOTLDR_BYTES)

        delete_partitions = [existing["root-x86-64"]] + ([] if boot_on_esp else [existing["xbootldr"]])
        if verity and existing.get("root-verity"):
            delete_partitions.append(existing["root-verity"])
        # The reserved verity slot for root-B, if this disk has one.
        if existing.get("root-b-verity"):
            delete_partitions.append(existing["root-b-verity"])
        # Root-B is reset (deleted + recreated empty), on
        # BOTH reset and retain, whenever this disk already has one --
        # its staleness is tied to root changing, which every reinstall
        # does, not to whether var is kept. Whatever version an old root-B
        # held no longer corresponds to anything once root-A is overwritten
        # with a fresh copy of the live medium.
        if existing.get("root-b"):
            delete_partitions.append(existing["root-b"])
        if mode_arg == "reset":
            delete_partitions.append(existing["var"])

        # Slot sizes (image-size-and-partition-layout.md §5). A "reset"
        # deletes every AppMageOS partition, which coexist created as one
        # contiguous run, so the installer constants are used whenever that
        # run holds them plus the minimum var. Otherwise -- "retain", whose
        # kept var sits inside the run, or a run too small -- the existing
        # slot sizes are kept (never below the payload): growing them would
        # need the kept var partition to move.
        fixed_bytes = (2 * SYSTEM_SLOT_BYTES + (2 * SYSTEM_SLOT_VERITY_BYTES if verity else 0)
                       + xbootldr_bytes)
        freed_bytes = sum(child_size(path) for path in delete_partitions) - COEXIST_FREE_SPACE_MARGIN_BYTES
        use_constants = mode_arg == "reset" and freed_bytes - fixed_bytes >= COEXIST_MIN_VAR_BYTES
        if use_constants:
            root_bytes = SYSTEM_SLOT_BYTES
            root_verity_bytes = SYSTEM_SLOT_VERITY_BYTES if verity else 0
            root_b_bytes = SYSTEM_SLOT_BYTES
            root_b_verity_bytes = SYSTEM_SLOT_VERITY_BYTES if verity else 0
            var_bytes = freed_bytes - fixed_bytes
        else:
            root_bytes = max(child_size(existing["root-x86-64"]), source["rootBytes"])
            # The live hash tree plus up to 2 MiB of slack, rounded up to whole
            # MiB -- what the executor used to add itself.
            root_verity_bytes = (_ceil_mib(live_verity_bytes + 1024 * 1024) * 1024 * 1024
                                 if verity and existing.get("root-verity") else 0)
            # An install made before the A/B root slots has no root-B / root-B
            # verity; one is deliberately NOT retrofitted here (that needs
            # free-space validation only the constant layout above does).
            root_b_bytes = (child_size(existing["root-b"]) or SYSTEM_SLOT_BYTES) if existing.get("root-b") else None
            root_b_verity_bytes = 0
            if root_b_bytes is not None and verity and existing.get("root-verity"):
                root_b_verity_bytes = (child_size(existing["root-b-verity"]) if existing.get("root-b-verity") else 0) \
                    or SYSTEM_SLOT_VERITY_BYTES
            var_bytes = max(child_size(existing["var"]), COEXIST_MIN_VAR_BYTES)

        changes = [{"action": "delete", "partitions": delete_partitions},
                   {"action": "create", "type": "root", "sizeBytes": root_bytes, "format": "erofs"}]
        # Keeping files keeps the account on the drive when it has one. Its password is
        # checked now, before the plan is shown, so a wrong one never reaches the install.
        kept, kept_encrypted, kept_key = None, False, None
        if mode_arg == "retain":
            try:
                kept, kept_encrypted = check_kept_account(existing["var"], profile["username"], password, key=typed_key)
                kept_key = kept_recovery_key(typed_key) if kept_encrypted else None
            except InstallerError as error:
                raise bus_error(error.code, str(error), "InvalidProfile")
            except (subprocess.SubprocessError, OSError, RuntimeError):
                raise bus_error("KEPT_ACCOUNT_UNCHECKED", "The kept drive could not be checked.", "NotReady")
        if not kept and len(password or "") < MIN_PASSWORD_LENGTH:
            raise bus_error("PASSWORD_TOO_SHORT", f"Password must be at least {MIN_PASSWORD_LENGTH} characters.", "InvalidProfile")
        # A kept account's home stays closed: files saved while trying, settings and a carried
        # sign-in can't be put into it, so none is taken (the window says so on step 3).
        # A kept /var's free space is only known once mounted: there the files are left out at
        # install time if they do not fit (users.UserOperations.create), never a failed install.
        carry, carry_summary = ({}, {}) if kept else self.carry_fields(profile_json, sender)
        encryption = self.encryption_for(profile_json, "reinstall-reset" if mode_arg == "reset" else "reinstall-retain",
                                         kept_encrypted=kept_encrypted)
        if mode_arg == "reset":
            changes.append({"action": "create", "type": "var", "sizeBytes": var_bytes, "format": "btrfs"})
        else:
            changes.append({"action": "retain", "type": "var", "partition": existing["var"]})
        if root_verity_bytes:
            changes.append({"action": "create", "type": "root-verity", "sizeBytes": root_verity_bytes})
        if root_b_bytes is not None:
            changes.append({"action": "create", "type": "root-b", "sizeBytes": root_b_bytes})
            if root_b_verity_bytes:
                changes.append({"action": "create", "type": "root-b-verity", "sizeBytes": root_b_verity_bytes})
        if boot_on_esp:
            changes.append({"action": "replace-boot-images", "partition": esp_path})
        else:
            changes.append({"action": "create", "type": "xbootldr", "sizeBytes": xbootldr_bytes, "format": "vfat"})
            changes.append({"action": "merge-esp", "partition": esp_path})

        plan_id = str(uuid.uuid4())
        plan = {
            "schemaVersion": 1,
            "id": plan_id,
            "createdAt": int(time.time()),
            "expiresAt": int(time.time()) + 600,
            "mode": install_mode,
            "operation": "reinstall-install",
            "reinstallMode": mode_arg,
            "profile": profile,
            "target": {key: match[key] for key in ("path", "stableId", "size", "model", "serial")},
            "existingAppMageOsPartitions": existing,
            "hibernatedSystemGone": gone,
            "esp": {"partition": esp_path},
            "slotLayout": "installer-constant" if use_constants else "kept",
            "changes": changes,
            # The account on the kept drive stays, with its own password: no new key is made or shown.
            "keepsAccount": bool(kept),
            "encryption": encryption,
            "keptDriveEncrypted": bool(kept_encrypted),
            # A reset makes a new container: the old recovery key stops working (§8).
            "replacesEncryptedDrive": mode_arg == "reset" and bool(match.get("appmageVarEncrypted")),
        }
        key, key_private, key_public = self.plan_key(profile_json, sender, match["stableId"], profile, kept=bool(kept),
                                                     enabled=mode_arg == "reset" and encryption["enabled"])
        plan.update(carry_summary)
        plan.update(key_public)
        private = {"_password": password, "_recoveryKey": key, "_keptKey": kept_key, **key_private,
                   **({} if kept else self.carried(profile_json, sender)), **carry}
        self.keep_plan(plan_id, {**plan, **private})
        return plan_reply(plan, key)

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def CreatePortablePlan(self, profile_json, sender=None):
        eligibility = portable_media_status()
        if is_live() and eligibility["reason"] == "drive-too-small":
            # Refused at planning, before any confirmation: the same code the window already
            # words for a stick that cannot hold AppMageOS (installerErrors.js).
            raise bus_error("PORTABLE_DRIVE_TOO_SMALL", PORTABLE_DRIVE_TOO_SMALL_MESSAGE, "Unavailable")
        if not is_live() or not eligibility["available"]:
            raise bus_error("PORTABLE_UNAVAILABLE", f"Portable setup is unavailable: {eligibility['reason']}.", "Unavailable")
        try:
            profile, password = validated_profile(profile_json, require_password=True)
        except ValueError as error:
            raise bus_error(error_code(error, "PROFILE_INVALID"), str(error), "InvalidProfile")
        # is_live()/portable_media_status()'s "already-configured" reason
        # (checked above) already cover the "already persisted" case now
        # that persisting writes installed.json -- no separate check needed.
        plan_id = str(uuid.uuid4())
        # A portable USB is never encrypted (protected-install design): no machine recovery key.
        key, key_private, key_public = self.plan_key(profile_json, sender, f"portable:{eligibility['device']}", profile,
                                                     enabled=False)
        plan = {
            "schemaVersion": 1,
            "id": plan_id,
            "createdAt": int(time.time()),
            "expiresAt": int(time.time()) + 600,
            "mode": "live",
            "operation": "persist-live-media",
            **key_public,
            "encryption": disk_protection.plan_encryption({}, operation="persist-live-media"),
            "media": {"device": eligibility["device"], "selectionRequired": False},
            "profile": profile,
            "changes": [
                {"action": "grow", "type": "var", "scope": "current-boot-media"},
                {"action": "create-user", "username": profile["username"], "uid": 1000},
                {"action": "disable-live-session", "effective": "next-boot"},
            ],
            "_password": password,
            "_recoveryKey": key,
            **key_private,
            # The same carried AppMage Account as every disk plan ("Keep me
            # signed in" on every install path), bound to the user that handed it over.
            **self.carried(profile_json, sender),
        }
        self.keep_plan(plan_id, plan)
        return plan_reply({key: value for key, value in plan.items() if not key.startswith("_")}, plan["_recoveryKey"])

    def plan_with_key(self, plan_id):
        plan = self.plans.get(str(plan_id))
        if not plan or plan["expiresAt"] < int(time.time()):
            raise bus_error("PLAN_EXPIRED", "The installation plan is missing or expired.", "InvalidPlan")
        if not plan.get("_recoveryKey"):
            raise bus_error("NO_RECOVERY_KEY", "This plan has no recovery key to save.", "InvalidPlan")
        return plan

    def key_drives(self, plan):
        self.require_drives_free()
        return recovery_key_drives(inventory(), source_disks(), (plan.get("target") or {}).get("path"))

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s")
    def ListRecoveryKeyDrives(self, plan_id):
        """The USB drives the plan's recovery key can be saved to (not the live medium,
        not the install target)."""
        self.require_available()
        plan = self.plan_with_key(plan_id)
        return json.dumps([{key: drive[key] for key in ("device", "name", "sizeBytes")} for drive in self.key_drives(plan)])

    @dbus.service.method(INTERFACE, in_signature="sss", out_signature="s", sender_keyword="sender")
    def SaveRecoveryKey(self, plan_id, device, text_json, sender=None):
        """Write the plan's recovery key, between the person's own translated lines
        (TEXT_JSON {"before": [...], "after": [...]}), into a new file on a listed USB drive, read
        it back, and say where it went. The key is the one this daemon made with the plan; it is
        never logged."""
        self.require_available()
        plan = self.plan_with_key(plan_id)
        self.authorize(sender)
        drive = next((d for d in self.key_drives(plan) if d["device"] == str(device)), None)
        if not drive:
            raise bus_error("KEY_DRIVE_GONE", "That drive is no longer available.", "InvalidTarget")
        try:
            lines = json.loads(str(text_json))
        except ValueError:
            lines = {}
        if not isinstance(lines, dict):
            lines = {}
        computer = str((plan.get("profile") or {}).get("computerName") or "computer")
        stem = re.sub(r"[^a-z0-9-]", "", f"appmageos-recovery-key-{computer.lower()}")[:80]
        # The one place the key is written to a file: the person's own USB drive, at their request.
        kit = recovery_kit_text(plan["_recoveryKey"], lines.get("before"), lines.get("after"))
        try:
            name, released = write_recovery_kit(drive, stem, kit)
        except InstallerError as error:
            raise bus_error(error.code, str(error), "WriteFailed")
        except (subprocess.SubprocessError, OSError):
            raise bus_error("KEY_DRIVE_UNWRITABLE", "The drive could not be written.", "WriteFailed")
        LOG.info("recovery key saved to a removable drive (%s)", drive["device"])
        return json.dumps({"saved": True, "drive": drive["name"], "fileName": name, "released": released})

    @dbus.service.method(INTERFACE, in_signature="s", out_signature="s", sender_keyword="sender")
    def ExecutePlan(self, plan_id, sender=None):
        self.require_available()
        # One installation at a time. The installer window can be closed and
        # reopened while a background execution thread is still writing to
        # disk; a second plan must never start on top of it.
        self.require_no_installation()
        plan = self.plans.get(str(plan_id))
        if not plan or plan["expiresAt"] < int(time.time()):
            raise bus_error("PLAN_EXPIRED", "The installation plan is missing or expired.", "InvalidPlan")
        self.require_account_owner(plan, sender)
        if plan["operation"] == "persist-live-media":
            self.authorize(sender)
            self.plans.pop(str(plan_id), None)
            # Threaded + polled, same as coexist/erase/reinstall. This step
            # regressed from ~2s to tens of seconds (the commit_var_to_disk
            # rsync); running it synchronously in the D-Bus handler blocked
            # the whole service and blew past the RPC client's 10s timeout.
            return self.start_execution(self._run_portable_execution, plan)
        if not DISK_INSTALL_ENABLED:
            raise bus_error("SOURCE_NOT_READY", "Disk installation is not enabled in Technical Preview 0.1.", "NotReady")
        if plan["operation"] == "coexist-install":
            self.authorize(sender)
            self.plans.pop(str(plan_id), None)
            # Cleared synchronously, before the background thread even
            # starts -- otherwise a poll arriving before the thread's
            # own first write_execution_progress() call could still see
            # a stale "complete": true file left over from a previous
            # run and report immediate (wrong) completion.
            return self.start_execution(self._run_coexist_execution, plan)
        if plan["operation"] == "manual-install":
            self.authorize(sender)
            self.plans.pop(str(plan_id), None)
            return self.start_execution(self._run_manual_execution, plan)
        if plan["operation"] == "reinstall-install":
            self.authorize(sender)
            self.plans.pop(str(plan_id), None)
            return self.start_execution(self._run_reinstall_execution, plan)
        self.require_drives_free()
        current = next((disk for disk in inventory() if disk["stableId"] == plan["target"]["stableId"]), None)
        if not current or not current["eligible"] or current["path"] != plan["target"]["path"]:
            raise bus_error("TARGET_CHANGED", "The target identity changed after planning.", "TargetChanged")
        source = erase_install_source_status()
        if not source["ready"]:
            raise bus_error("SOURCE_NOT_READY", source["reason"], "NotReady")
        self.authorize(sender)
        try:
            required_bytes = erase_layout_required_bytes(erase_layout(live_disk_partitions()))
        except RuntimeError as error:
            raise bus_error(error_code(error, "SOURCE_NOT_READY"), str(error), "NotReady")
        if required_bytes > current["size"]:
            raise bus_error("TARGET_TOO_SMALL", "The target is too small for the AppMageOS system slots.", "TargetTooSmall")
        target_stat = os.stat(current["path"], follow_symlinks=False)
        if not stat.S_ISBLK(target_stat.st_mode):
            raise bus_error("TARGET_CHANGED", "The target is no longer a block device.", "WriteFailed")
        self.plans.pop(str(plan_id), None)
        # Runs off the mainloop thread and reports real, byte-level
        # progress -- see execute_erase_install()'s docstring. Same
        # clear-before-start ordering as the coexist-install path, for
        # the same reason: a poll arriving before the thread's own first
        # write_execution_progress() call must never see a stale
        # "complete": true file left over from a previous run.
        return self.start_execution(self._run_erase_execution, plan)


def main():
    logging.basicConfig(level=logging.INFO, stream=sys.stderr, format="%(name)s: %(message)s")
    if sys.argv[1:2] == ["--check-alongside"] and len(sys.argv) == 3:
        print(json.dumps(alongside_answer(sys.argv[2])))
        return
    if sys.argv[1:2] == ["--first-setup"] and len(sys.argv) == 3:
        sys.exit(first_setup(sys.argv[2]))
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    InstallerService(dbus.SystemBus())
    GLib.MainLoop().run()


if __name__ == "__main__":
    main()
