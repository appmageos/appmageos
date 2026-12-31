"""What the installer may do to a drive that also holds another system
(project/docs/architecture/specs/installer-other-systems.md).

The rule: a state that can harm the other system, or that can't be checked, refuses before the first
write, with a code the installer window has a sentence for. Every check here only reads. Nothing is
ever forced and no repair of another system's files is ever agreed to:
scripts/check-installer-other-systems.py fails on an option that does so.
"""
import json
import os
import pathlib
import re
import subprocess
import tempfile

import appmage_secureboot_keys as secureboot_keys

SUSPEND_MARKS = (b"S1SUSPEND", b"S2SUSPEND", b"ULSUSPEND", b"LINHIB0001")
PAGE_SIZES = (4096, 8192, 16384, 65536)
SWAP_FSTYPES = ("swap", "swsuspend")
ENCRYPTED_FSTYPES = ("bitlocker", "crypto_luks")
HIDING_FSTYPES = ("crypto_luks", "lvm2_member", "linux_raid_member", "bcache")   # a swap space may be inside
EXT_FSTYPES = ("ext4", "ext3", "ext2")
LINUX_FSTYPES = (*EXT_FSTYPES, "btrfs", "xfs", "f2fs")
SHOWS_ITS_STATE = ("ntfs", *EXT_FSTYPES, "btrfs")   # says itself whether it was closed
HOLDS_NO_SYSTEM = (*SWAP_FSTYPES, "vfat", "exfat")
MICROSOFT_RESERVED = "e3c9e316-0b5c-4db8-817d-f92df00215ae"   # never has a file system
SWAP_FILES = ("swapfile", "swap.img", "swap/swapfile", "var/swapfile")
# Windows dynamic disks (table and data) and Storage Spaces: a volume that spans partitions or drives.
DYNAMIC_PARTTYPES = frozenset(("5808c8aa-7e8f-42e0-85d2-e1e90434cfb3", "af9b60a0-1431-4f62-bc68-3311714a69ad",
                               "e75caf8f-f680-4cee-afa3-b001e56efc2d"))
# systemd writes it when a system hibernates and removes it when that system is back.
HIBERNATE_LOCATION = pathlib.Path("/sys/firmware/efi/efivars/HibernateLocation-8cf2644b-4b0b-428f-9387-6d876050dc67")
OWN_ID = "appmageos"


class InstallerError(RuntimeError):
    """A failure with a stable code (first-run spec §4). The installer
    window gets only the code and maps it to a translated sentence with the next
    step; the message is detail for the journal, never shown to a person."""

    def __init__(self, code, detail=""):
        super().__init__(detail or code)
        self.code = code


def read(command, device_path, timeout=20):
    """The result of a command that only reads. One that can't run refuses."""
    try:
        return subprocess.run([*command, str(device_path)], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              timeout=timeout, check=False, env={**os.environ, "LC_ALL": "C"})
    except subprocess.TimeoutExpired as error:
        raise InstallerError("DRIVE_CHECK_TOO_SLOW", f"The check of {device_path} ran out of time: {error}") from error
    except (OSError, subprocess.SubprocessError) as error:
        raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"Could not check {device_path}: {error}") from error


# ── Is it hibernated or not closed? ─────────────────────────────────────────

def refuse_unsafe_windows(device_path):
    """Refuses a Windows partition that isn't closed cleanly. Hibernation and Fast Startup leave
    a memory image that Windows writes back over the changed file system; one marked for a check may
    hold errors. `ntfsresize --check` passes both. Quick and read-only, so the plan already asks."""
    opened = read(["ntfs-3g.probe", "--readwrite"], device_path)
    marked = read(["ntfsinfo", "-m"], device_path)
    if opened.returncode == 14:
        raise InstallerError("WINDOWS_HIBERNATED", f"Windows on {device_path} is hibernated or was closed with Fast Startup.")
    if opened.returncode != 0 or marked.returncode != 0:
        raise InstallerError("WINDOWS_NEEDS_REPAIR", f"The file system on {device_path} isn't closed cleanly "
                             f"(probe {opened.returncode}, info {marked.returncode}).")


def ext_header(device_path):
    shown = read(["dumpe2fs", "-h"], device_path)
    found = dict(re.findall(r"^([A-Z][^:\n]*):[ \t]*(.*)$", shown.stdout or "", re.MULTILINE))
    if shown.returncode != 0 or "Filesystem state" not in found:
        raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"dumpe2fs could not read {device_path}.")
    return found


def btrfs_header(device_path):
    shown = read(["btrfs", "inspect-internal", "dump-super"], device_path)
    found = dict(re.findall(r"^(\S+)[ \t]+(\S+)", shown.stdout or "", re.MULTILINE))
    if shown.returncode != 0 or not {"log_root", "num_devices", "dev_item.devid"} <= set(found):
        raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"btrfs could not read {device_path}.")
    return found


def refuse_open_linux(device_path, fstype):
    """A hibernated Linux still has its file systems mounted; one that was switched off has them unclean."""
    if fstype in EXT_FSTYPES:
        header = ext_header(device_path)
        is_open = header["Filesystem state"].strip() != "clean" or "needs_recovery" in header.get("Filesystem features", "").split()
    elif fstype == "btrfs":
        is_open = btrfs_header(device_path)["log_root"] != "0"
    else:
        return   # XFS and F2FS show it only in their swap
    if is_open:
        raise InstallerError("OTHER_SYSTEM_NOT_CLOSED", f"The file system on {device_path} wasn't closed cleanly.")


def holds_suspended_system(path):
    """Whether the swap partition or swap file PATH holds the memory of a hibernated system."""
    try:
        handle = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
        try:
            return any(os.pread(handle, 10, size - 10).startswith(SUSPEND_MARKS) for size in PAGE_SIZES)
        finally:
            os.close(handle)
    except OSError as error:
        raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"Could not read the swap space {path}: {error}") from error


def swap_files(root):
    """The swap files of the Linux system in the mounted folder ROOT, also in btrfs subvolumes. One
    its fstab or a systemd swap unit names that isn't found refuses: it may hold a hibernated system."""
    root = pathlib.Path(root).resolve()
    places = [root, *sorted(p for p in root.iterdir() if p.is_dir() and not p.is_symlink())]
    named = set()
    for place in places:
        table = place / "etc" / "fstab"
        if table.is_symlink() or not table.is_file():
            continue
        for line in table.read_text(errors="replace").splitlines():
            fields = line.split()
            if len(fields) > 2 and fields[2] == "swap" and fields[0].startswith("/") and not fields[0].startswith("/dev/"):
                named.add(fields[0].strip("/"))
    for unit in (unit for place in places for unit in (place / "etc" / "systemd" / "system").glob("*.swap")):
        if unit.is_symlink() or not unit.is_file():
            continue
        for path in re.findall(r"^\s*What\s*=\s*(/\S+)", unit.read_text(errors="replace"), re.MULTILINE):
            if not path.startswith("/dev/"):
                named.add(path.strip("/"))
    files = set()
    for name in sorted(named | set(SWAP_FILES)):
        candidates = {place / part for place in places for part in (name, pathlib.PurePosixPath(name).name)}
        found = {c for c in candidates if not c.is_symlink() and c.is_file() and c.resolve().is_relative_to(root)}
        if name in named and not found:
            raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"The swap file /{name} was not found.")
        files |= found
    return sorted(files)


def hibernation_note(connected, own=()):
    """What systemd's note of a hibernated system says, or None without one (AppMageOS's own isn't another system's).
    CONNECTED() gives lsblk's tree of every drive (PATH, FSTYPE, UUID, PARTUUID); OWN are AppMageOS's partitions.
    state: "found" (the partition it names is connected), "gone" (on no connected drive), "hidden" (it may be inside
    an encrypted partition or volume nobody has opened) or "unreadable". Never raises: the page asks too."""
    try:
        written = HIBERNATE_LOCATION.read_bytes()
    except FileNotFoundError:
        return None
    except OSError:
        written = b""
    try:
        said = json.loads(written[4:].decode("utf-16-le").rstrip("\0"))   # 4 bytes of attributes first
        owner, wanted = said.get("osReleaseId"), str(said.get("uuid") or "").replace("-", "").lower()
    except (ValueError, AttributeError):
        owner, wanted = None, ""
    if owner == OWN_ID:
        return None
    note = {"state": "unreadable", "system": owner if re.fullmatch(r"[a-z0-9._-]{1,40}", str(owner or "")) else None, "partition": None}
    if not re.fullmatch(r"[0-9a-f]{8,32}", wanted) or not wanted.strip("0"):
        return note
    try:
        waiting = list(connected())
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        return {**note, "state": "hidden"}
    note["state"] = "gone"
    while waiting:
        device = waiting.pop()
        inside = device.get("children") or []
        waiting += inside
        if wanted in {str(device.get(name) or "").replace("-", "").lower() for name in ("uuid", "partuuid")}:
            return {**note, "state": "found", "partition": device.get("path")}
        if str(device.get("fstype") or "").lower() in HIDING_FSTYPES and not inside and device.get("path") not in own:
            note["state"] = "hidden"
    return note


def refuse_hibernation_note(note, confirmed_gone=False):
    """CONFIRMED_GONE: the person said that the system of the note is gone or its drive isn't connected. It
    answers only for a note whose partition is on no connected drive. The note itself is never removed."""
    if not note or (note["state"] == "gone" and confirmed_gone is True):
        return
    code = {"found": "OTHER_SYSTEM_HIBERNATED", "gone": "HIBERNATED_SYSTEM_NOT_CONFIRMED",
            "hidden": "HIBERNATED_SYSTEM_HIDDEN"}.get(note["state"], "HIBERNATION_NOTE_UNREADABLE")
    raise InstallerError(code, f"The firmware holds the note of a hibernated system: {note}.")


def refuse_hibernated(parts, all_parts, note=None, confirmed_gone=False):
    """What is certainly hibernated: nothing goes past it. PARTS are the other systems' partitions
    on the drive, ALL_PARTS those of every drive (a system's swap may be on another one), NOTE hibernation_note()."""
    refuse_hibernation_note(note, confirmed_gone)
    for part in all_parts:
        if str(part.get("fstype") or "").lower() in SWAP_FSTYPES and holds_suspended_system(part["path"]):
            raise InstallerError("OTHER_SYSTEM_HIBERNATED", f"A hibernated system is in {part['path']}.")
    for part in parts:
        if str(part.get("fstype") or "").lower() == "ntfs" and read(["ntfs-3g.probe", "--readwrite"], part["path"]).returncode == 14:
            raise InstallerError("WINDOWS_HIBERNATED", f"Windows on {part['path']} is hibernated.")


def encrypted_kind(parts):
    """"windows", "linux" or None: an encrypted system on the drive, whose state can't be seen."""
    kinds = {str(part.get("fstype") or "").lower() for part in parts}
    return "windows" if "bitlocker" in kinds else "linux" if "crypto_luks" in kinds else None


def refuse_unsafe_neighbours(parts, all_parts, look, *, note=None, confirmed_shut_down=False, confirmed_gone=False):
    """Every reason not to change the drive that PARTS stay on. LOOK(device, fstype) mounts a file system
    for looking only and gives the folder, or None. CONFIRMED_SHUT_DOWN: the person said that an encrypted
    system was shut down fully; it answers for nothing that can be checked. NOTE, CONFIRMED_GONE: refuse_hibernation_note()."""
    refuse_hibernated(parts, all_parts, note, confirmed_gone)
    kind = encrypted_kind(parts)
    if kind and confirmed_shut_down is not True:
        raise InstallerError("OTHER_SYSTEM_NOT_CONFIRMED", f"An encrypted system ({kind}) is on the drive and nobody said it was shut down.")
    for part in parts:
        device, fstype = part["path"], str(part.get("fstype") or "").lower()
        if fstype == "lvm2_member":
            raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"{device} is part of an LVM volume group.")
        if fstype == "ntfs":
            refuse_unsafe_windows(device)
        if fstype not in LINUX_FSTYPES:
            continue
        refuse_open_linux(device, fstype)
        with look(device, fstype) as folder:
            if not folder:
                raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"{device} could not be opened for looking.")
            try:
                files = swap_files(folder)
            except OSError as error:
                raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"{device} could not be read: {error}") from error
            if any(holds_suspended_system(file) for file in files):
                raise InstallerError("OTHER_SYSTEM_HIBERNATED", f"A hibernated system is in a swap file on {device}.")


# ── The shared EFI partition ────────────────────────────────────────────────

def fat_marked_open(sector):
    """The mark a FAT file system carries while it is mounted for writing."""
    if len(sector) < 512 or sector[510:512] != b"\x55\xaa":
        return True
    fat32 = sector[22:24] == b"\0\0"
    return bool(sector[0x41 if fat32 else 0x25] & 1)


def fat_state(device_path):
    """"closed", "marked" (the mark of an earlier power cut and nothing else) or "errors", from fsck.vfat's read-only
    check. It ends with 1 for the mark and for errors alike, so its words decide; a line that isn't known is an error."""
    try:
        with open(device_path, "rb") as device:
            marked = fat_marked_open(device.read(512))
    except OSError as error:
        raise InstallerError("EFI_PARTITION_NOT_CHECKED", f"{device_path} can't be read: {error}") from error
    result = read(["fsck.vfat", "-n"], device_path, timeout=100)
    if result.returncode == 0:
        return "errors" if marked else "closed"
    known = (r"fsck\.fat \S+ \(.*\)", r"There are differences between boot sector and its backup\.",
             r"This is mostly harmless\. Differences: \(offset:original/backup\)", r",? ?\d+:[0-9a-f]{2}/[0-9a-f]{2}(?:, \d+:[0-9a-f]{2}/[0-9a-f]{2})*",
             r"Not automatically fixing this\.", r"Dirty bit is set\. Fs was not properly unmounted and some data may be corrupt\.",
             r"Automatically removing dirty bit\.", r"Leaving filesystem unchanged\.", re.escape(str(device_path)) + r": \d+ files, \d+/\d+ clusters")
    lines = [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]
    only_the_mark = (result.returncode == 1 and marked and not (result.stderr or "").strip()
                     and any(line.startswith("Dirty bit is set.") for line in lines)
                     and all(any(re.fullmatch(words, line) for words in known) for line in lines))
    return "marked" if only_the_mark else "errors"


def all_seen_closed(parts, all_parts, note):
    """After refuse_unsafe_neighbours(): whether every other system on the drive (PARTS, without the EFI partition and
    AppMageOS's own) could be looked into, so that an EFI partition's mark can't be the only sign of a hibernated
    one. Beside an encrypted partition on any drive, or with a hibernation note, it can. A Windows on another drive may
    use this EFI partition too, so each one is asked."""
    if note or encrypted_kind(all_parts) or encrypted_kind(parts):
        return False
    asked = {part.get("path") for part in parts}
    try:
        for part in all_parts:
            if str(part.get("fstype") or "").lower() == "ntfs" and part.get("path") not in asked:
                refuse_unsafe_windows(part["path"])
    except InstallerError:
        return False
    kinds = [str(part.get("fstype") or "").lower() for part in parts if str(part.get("parttype") or "").lower() != MICROSOFT_RESERVED]
    return any(kind in SHOWS_ITS_STATE for kind in kinds) and all(kind in (*SHOWS_ITS_STATE, *HOLDS_NO_SYSTEM) for kind in kinds)


def refuse_unsafe_efi(device_path, look, *, need_bytes, own_folder, ours=False, alone=False, others_closed=lambda: False):
    """Before anything is added to another system's EFI partition: it was closed cleanly, there is room, and
    no other system uses the start-up program or menu that AppMageOS puts there. OWN_FOLDER, or an AppMageOS on
    the drive (OURS), says that they are AppMageOS's own. ALONE: no other system is on the drive, so the mark
    that a crashed AppMageOS left stops nobody from repairing it. OTHERS_CLOSED(): all_seen_closed(). Returns whether
    the mark of an earlier power cut was found and passed over: Linux never takes it away by itself."""
    state = "closed" if alone else fat_state(device_path)
    if state == "errors" or (state == "marked" and others_closed() is not True):
        raise InstallerError("EFI_PARTITION_NOT_CHECKED", f"{device_path} wasn't closed cleanly or has errors.")
    with look(device_path, "vfat") as folder:
        if not folder:
            raise InstallerError("EFI_PARTITION_NOT_CHECKED", f"{device_path} could not be opened for looking.")
        folder = pathlib.Path(folder)
        room = os.statvfs(folder)
        if room.f_bavail * room.f_frsize < need_bytes:
            raise InstallerError("EFI_PARTITION_FULL", f"{device_path} has less than {need_bytes} bytes free.")
        if not alone and efi_loader_taken(folder, own_folder, ours=ours):
            raise InstallerError("EFI_LOADER_TAKEN", f"Another system on {device_path} starts with systemd-boot.")
    return state == "marked"


def refuse_foreign_start_program(device_path, look):
    """Before a reinstall next to another system: its systemd-boot may have come after AppMageOS."""
    with look(device_path, "vfat") as folder:
        if not folder:
            raise InstallerError("EFI_PARTITION_NOT_CHECKED", f"{device_path} could not be opened for looking.")
        if efi_loader_taken(folder, "", ours=True):
            raise InstallerError("EFI_LOADER_TAKEN", f"Another system on {device_path} starts with systemd-boot.")


def efi_loader_taken(folder, own_folder, *, ours=False):
    """Whether another system's systemd-boot, or its menu, is on the EFI partition mounted at FOLDER. The program
    itself says whose it is; for a menu without one, OWN_FOLDER or an AppMageOS on the drive (OURS) does."""
    folder = pathlib.Path(folder)
    try:
        if secureboot_keys.foreign_start_programs(folder):
            return True
    except OSError as error:
        raise InstallerError("EFI_PARTITION_NOT_CHECKED", f"The start programs can't be read: {error}") from error
    if ours or (folder / own_folder).exists():
        return False
    entries = folder / "loader" / "entries"
    return ((folder / "loader" / "loader.conf").exists()
            or (entries.is_dir() and any(entries.iterdir())))


# ── Making a partition smaller ──────────────────────────────────────────────
# A step that writes to another system's file system has no time limit: ending it halfway loses files, and
# moving many files on a slow drive takes hours. A check that only reads may have one.

def used_bytes(device_path, fstype):
    """What the files of a closed system take, from the file system's own count. Quick; 0 when it doesn't say."""
    if fstype == "ntfs":
        shown = read(["ntfsinfo", "-m"], device_path).stdout or ""
        names = ("Volume Size in Clusters", "Free Clusters", "Cluster Size")
    elif fstype in EXT_FSTYPES:
        shown = read(["dumpe2fs", "-h"], device_path).stdout or ""
        names = ("Block count", "Free blocks", "Block size")
    else:
        return 0
    found = [re.search(rf"^\s*{name}:\s*(\d+)", shown, re.MULTILINE) for name in names]
    if not all(found):
        return 0
    everything, free, unit = (int(one.group(1)) for one in found)
    return max(0, everything - free) * unit


def refuse_unsafe_ntfs_shrink(device_path, to_bytes):
    """The state Windows left, the consistency pass, and ntfsresize's own dry run at the wanted size."""
    refuse_unsafe_windows(device_path)
    for step in (["--check"], ["--no-action", "--size", str(to_bytes)]):
        result = read(["ntfsresize", "--no-progress-bar", *step], device_path, timeout=900)
        if result.returncode == 0:
            continue
        said = f"{result.stdout or ''}\n{result.stderr or ''}".strip()
        detail = f"ntfsresize {step[0]} refused {device_path}: {said[-600:]}"
        raise InstallerError("SHRINK_TOO_FAR" if "less than the space already occupied" in said else "WINDOWS_NEEDS_REPAIR", detail)


def refuse_unsafe_ext_shrink(device_path, to_bytes):
    """A full check that answers no to every repair, and the smallest size the files need."""
    refuse_open_linux(device_path, "ext4")
    if read(["e2fsck", "-f", "-n"], device_path, timeout=1800).returncode != 0:
        raise InstallerError("SHRINK_FILESYSTEM_DAMAGED", f"The file system on {device_path} has errors; its own system has to repair them.")
    smallest = re.search(r"minimum size of the filesystem:\s*(\d+)", read(["resize2fs", "-P"], device_path, timeout=600).stdout or "")
    block = ext_header(device_path).get("Block size", "")
    if not smallest or not block.isdigit():
        raise InstallerError("OTHER_SYSTEM_NOT_CHECKED", f"The smallest size of {device_path} is unknown.")
    if int(smallest.group(1)) * int(block) > to_bytes:
        raise InstallerError("SHRINK_TOO_FAR", f"The files on {device_path} need more than {to_bytes} bytes.")


def refuse_unsafe_btrfs_shrink(device_path):
    refuse_open_linux(device_path, "btrfs")
    if btrfs_header(device_path)["num_devices"] != "1":
        raise InstallerError("SHRINK_UNSUPPORTED", f"The file system on {device_path} spans several drives.")
    if read(["btrfs", "check", "--readonly"], device_path, timeout=3600).returncode != 0:
        raise InstallerError("SHRINK_FILESYSTEM_DAMAGED", f"The file system on {device_path} has errors; its own system has to repair them.")


def refuse_unsafe_shrink(device_path, fstype, to_bytes):
    """Everything that can refuse a shrink, before the first write to the drive."""
    if fstype == "ntfs":
        refuse_unsafe_ntfs_shrink(device_path, to_bytes)
    elif fstype in EXT_FSTYPES:
        refuse_unsafe_ext_shrink(device_path, to_bytes)
    elif fstype == "btrfs":
        refuse_unsafe_btrfs_shrink(device_path)
    else:
        raise InstallerError("SHRINK_UNSUPPORTED", f"Shrinking a {fstype} partition is not supported.")


def shrink_ntfs(device_path, to_bytes):
    """Checked again here: this is the step that moves another system's files. ntfsresize asks once before it
    writes; "y" answers that question and nothing else, while --force would also override its refusal
    of a volume that needs a check."""
    refuse_unsafe_ntfs_shrink(device_path, to_bytes)
    # foreign-fs: answers ntfsresize's one question after every check has passed
    subprocess.run(["ntfsresize", "--no-progress-bar", "--size", str(to_bytes), str(device_path)],
                   input="y\n", text=True, check=True)


def shrink_ext(device_path, to_bytes):
    """resize2fs wants a check that is noted in the file system. The read-only one has found nothing, so
    this one has nothing to repair; if it does, it stops here."""
    refuse_unsafe_ext_shrink(device_path, to_bytes)
    # foreign-fs: the read-only check before found nothing, and any repair stops it
    checked = subprocess.run(["e2fsck", "-f", "-p", str(device_path)], capture_output=True, check=False)
    if checked.returncode != 0:
        raise RuntimeError(f"The check of {device_path} ended with {checked.returncode}.")
    subprocess.run(["resize2fs", str(device_path), f"{to_bytes // 1024}K"], check=True)


def shrink_btrfs(device_path, to_bytes):
    """btrfs is made smaller while mounted. It has to be closed again before the partition is cut."""
    refuse_unsafe_btrfs_shrink(device_path)
    number = btrfs_header(device_path)["dev_item.devid"]
    mount_dir = pathlib.Path(tempfile.mkdtemp(prefix="appmage-coexist-shrink-"))
    try:
        subprocess.run(["mount", "-t", "btrfs", str(device_path), str(mount_dir)], check=True)
        try:
            resized = subprocess.run(["btrfs", "filesystem", "resize", f"{number}:{to_bytes}", str(mount_dir)],
                                     capture_output=True, text=True, check=False)
        finally:
            closed = subprocess.run(["umount", str(mount_dir)], capture_output=True, check=False)
    finally:
        try:
            mount_dir.rmdir()
        except OSError:
            pass
    if resized.returncode != 0:
        said = str(resized.stderr or "")
        if "No space left" in said:
            raise InstallerError("SHRINK_TOO_FAR", f"btrfs resize: {said[-300:]}")
        raise RuntimeError(f"btrfs resize: {said[-300:]}")
    if closed.returncode != 0:
        raise InstallerError("SHRINK_PARTITION_IN_USE", f"{device_path} could not be closed after the resize.")


def shrink_partition_filesystem(device_path, fstype, to_bytes):
    if fstype == "ntfs":
        shrink_ntfs(device_path, to_bytes)
    elif fstype in EXT_FSTYPES:
        shrink_ext(device_path, to_bytes)
    elif fstype == "btrfs":
        shrink_btrfs(device_path, to_bytes)
    else:
        raise InstallerError("SHRINK_UNSUPPORTED", f"Shrinking a {fstype} partition is not supported.")
