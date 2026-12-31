"""USB sticks, memory cards and external disks: open them for the person at this computer, and eject them safely.

Spec: project/docs/architecture/specs/removable-media.md. No password is asked: whoever sits at this computer's own
screen may use the disk they plugged in, as on every desktop. In return this file only ever touches a disk that

* is plugged in from outside (never an internal disk, never the eMMC of a small laptop),
* carries nothing the system itself uses (any partition mounted elsewhere, swap, LUKS, LVM, RAID, a btrfs pool), and
* is the very disk the caller saw: a volume is named "<kernel name>:<disk sequence number>", and the kernel gives
  every plugged-in disk a new number. The number is asked again after every step that takes time, and programs get the
  disk by that number, so a request can never reach a disk that took the old one's place.

What a disk says about itself is not trusted: a file system that names further disks (a Btrfs of several disks, an ext4
with its journal elsewhere) is refused, because the kernel would open those with root's rights.

Every answer is {"ok": true, ...} or {"ok": false, "code": ...}. "safeToRemove" is only said after the last write was
confirmed by the disk itself and nothing holds it any more.
"""
from __future__ import annotations

import ctypes
import errno
import fcntl
import json
import os
import pathlib
import pwd
import re
import stat
import struct
import subprocess
import threading

import appmage_modes
import dbus

MOUNT_ROOT = pathlib.Path("/run/media/appmage")
VOLUME = re.compile(r"([a-z][a-z0-9]{1,31}):([1-9][0-9]{0,18})")
ACTIONS = ("mount", "unmount", "eject", "tidy")
HARDENED = ["nodev", "nosuid", "noexec"]
# Whose files are they on a disk that keeps no owner? The person who opened it.
OWNED_BY_CALLER = {
    "vfat": ["uid={uid}", "gid={gid}", "fmask=0133", "dmask=0022", "utf8", "shortname=mixed", "flush"],
    "exfat": ["uid={uid}", "gid={gid}", "fmask=0133", "dmask=0022", "iocharset=utf8"],
    "ntfs": ["uid={uid}", "gid={gid}", "fmask=0133", "dmask=0022"],
    "iso9660": ["uid={uid}", "gid={gid}"],
    "udf": ["uid={uid}", "gid={gid}"],
}
# Not f2fs: its header can name other disks by path, and the kernel opens those without asking.
KEEPS_OWNERS = {"ext2", "ext3", "ext4", "btrfs", "xfs"}
LOGIND = "org.freedesktop.login1"
BLKGETDISKSEQ = 0x80081280
DRIVER = {"ntfs": "ntfs3"}
READ_ONLY = {"iso9660", "udf"}
MOUNT_TIMEOUT = 60
STOP_TIMEOUT = 20  # for a mount that is given up
UNMOUNT_TIMEOUT = 30 * 60  # the rest of the data is written out here


class Refused(Exception):
    """An answer, not a crash: `code` is one of the codes in the spec."""

    def __init__(self, code, **facts):
        super().__init__(code)
        self.answer = {"ok": False, "code": code, **facts}


def _text(path, default=""):
    """A file of the kernel as it is. Names in it can be any bytes, so nothing here can fail to decode."""
    try:
        return os.fsdecode(pathlib.Path(path).read_bytes())
    except OSError:
        return default


def _read(path, default=""):
    return _text(path, default).strip()


def plugged_in(disk, entry):
    """Whether a disk is a memory card or a USB drive, not one built in. ENTRY is its real folder in /sys."""
    card = disk.startswith("mmcblk") and _read(entry / "device/type") == "SD"
    return card or "/usb" in str(entry) or (_read(entry / "removable") == "1" and not disk.startswith("mmcblk"))


def over_network(disk, entry, transport=""):
    """Whether a disk is really in another computer and only looks like one of this computer's."""
    if transport in {"iscsi", "fc", "fcoe", "srp"} or re.match(r"(nbd|rbd|drbd|etherd)", disk):
        return True
    # vhci_hcd: a USB device of another computer. session and rport: iSCSI and Fibre Channel.
    if re.search(r"/(vhci_hcd|nvme-fabrics|session\d+|rport-)", str(entry)):
        return True
    ways = [entry / "device/transport", *(entry / "device").glob("nvme*/transport")]
    return any(_read(way) in {"tcp", "rdma", "fc", "loop"} for way in ways)


def _lines(path):
    """Only "\n" ends a line: the kernel leaves other separators, such as a form feed, inside a name as they are."""
    return [line for line in _text(path).split("\n") if line]


def own_place(path):
    """(account, folder) of a mount exactly at MOUNT_ROOT/<uid>/<name>, else None. Both folders above it are root's."""
    place = pathlib.PurePosixPath(path)
    owner = place.parent.name
    return (int(owner), place) if place.parent.parent == pathlib.PurePosixPath(MOUNT_ROOT) and owner.isdigit() else None


def _unescape(value):
    return re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), value)


def folder_name(*candidates):
    """The first usable name (label, model): one path segment, no control characters, not hidden."""
    for value in candidates:
        name = "".join(" " if not char.isprintable() or char in "/\\" else char for char in str(value or ""))
        name = " ".join(name.split()).lstrip(". ")
        while len(name.encode()) > 64:
            name = name[:-1].strip()
        if name:
            return name
    return "USB"


def person_only(folder, uid):
    """root:root 0750 plus read and search for UID. It stays root's, so nobody can plant a link where a disk is mounted."""
    undefined = 0xFFFFFFFF
    entries = [(0x01, 7, undefined), (0x02, 5, uid), (0x04, 0, undefined), (0x10, 5, undefined), (0x20, 0, undefined)]
    acl = struct.pack("<I", 2) + b"".join(struct.pack("<HHI", *entry) for entry in entries)
    os.setxattr(folder, "system.posix_acl_access", acl)


class Disks:
    """What the kernel says about disks and mounts right now (nothing is cached)."""

    def __init__(self, sys="/sys", proc="/proc", dev="/dev", extra_disks=()):
        self.sys, self.proc, self.dev = pathlib.Path(sys), pathlib.Path(proc), pathlib.Path(dev)
        self.extra_disks = set(extra_disks)  # tests only: loop devices stand in for a stick

    def mounts(self):
        rows = []
        for line in _lines(self.proc / "self/mountinfo"):
            left, _, right = line.partition(" - ")
            fields, tail = left.split(" "), right.split(" ")
            if len(fields) >= 5 and len(tail) >= 2:
                rows.append({"id": fields[0], "device": fields[2], "path": _unescape(fields[4]), "type": tail[0], "source": _unescape(tail[1])})
        return rows

    def disk_of(self, name):
        """(disk, its sysfs folder) for a disk or partition name; a mapped device is not a disk."""
        entry = (self.sys / "class/block" / name).resolve()
        if not entry.is_dir():
            raise Refused("GONE")
        if (entry / "partition").exists():
            entry = entry.parent
        return entry.name, entry

    def resolve(self, volume):
        match = VOLUME.fullmatch(str(volume))
        if not match:
            raise Refused("INVALID_VOLUME")
        name, sequence = match.groups()
        disk, entry = self.disk_of(name)
        if not (entry / "diskseq").is_file() or _read(entry / "diskseq") != sequence:
            raise Refused("GONE")
        self.assert_external(disk, entry)
        self.assert_unused_by_system(disk, entry)
        return name, disk, entry

    def node(self, name):
        """The device file of a disk or partition by its sequence number, which no later disk can have."""
        disk, entry = self.disk_of(name)
        number = _read(self.sys / "class/block" / name / "partition")
        node = self.dev / "disk/by-diskseq" / (_read(entry / "diskseq") + (f"-part{number}" if number else ""))
        if not node.exists():
            raise Refused("GONE")
        return str(node)

    def hold(self, disk):
        """The open disk itself. It keeps its name from being given to another disk; it does not keep anyone from using it."""
        try:
            return os.open(self.node(disk), os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
        except OSError:
            raise Refused("GONE") from None

    def sequence(self, handle):
        """The sequence number of an open disk, from the kernel."""
        number = bytearray(8)
        fcntl.ioctl(handle, BLKGETDISKSEQ, number)
        return str(struct.unpack("=Q", number)[0])

    def assert_alone(self, name, kind):
        """Refuses a file system that says it lives on more disks than this one. Read from the disk, before it is opened."""
        if kind not in {"btrfs", "ext2", "ext3", "ext4"}:
            return
        handle = os.open(self.node(name), os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            block = os.pread(handle, 0x100, 0x10000 if kind == "btrfs" else 0x400)
        finally:
            os.close(handle)
        if len(block) < 0x100:
            raise Refused("DAMAGED", fileSystem=kind)
        if kind == "btrfs":
            alone = block[0x40:0x48] == b"_BHRfS_M" and struct.unpack_from("<Q", block, 0x88)[0] == 1
        else:
            compatible, incompatible = struct.unpack_from("<II", block, 0x5C)
            journal, elsewhere = struct.unpack_from("<II", block, 0xE0)
            has_journal = bool(compatible & 0x4)
            alone = (block[0x38:0x3A] == b"\x53\xef" and not incompatible & 0x8 and not elsewhere and (bool(journal) or not has_journal))
        if not alone:
            raise Refused("UNSUPPORTED", fileSystem=kind)

    def pool_is_only(self, name, names):
        """Whether the opened Btrfs on NAME has no member outside NAMES. No answer from the kernel is a no."""
        pools = [{member.name for member in pool.iterdir()} for pool in (self.sys / "fs/btrfs").glob("*-*-*-*-*/devices")]
        mine = [members for members in pools if name in members]
        return bool(mine) and all(members <= set(names) for members in mine)

    def assert_external(self, disk, entry):
        if disk in self.extra_disks:
            return
        if re.match(r"(loop|ram|zram|dm-|md|sr|fd)", disk) or over_network(disk, entry):
            raise Refused("NOT_REMOVABLE")
        if not plugged_in(disk, entry):
            raise Refused("NOT_REMOVABLE")

    def parts(self, disk, entry):
        """The disk and its partitions."""
        return [disk, *sorted(child.name for child in entry.iterdir() if (child / "partition").exists())]

    def number(self, name):
        return _read(self.sys / "class/block" / name / "dev")

    def mounts_of(self, names):
        """Mounts of these disks. The kernel's number decides: any account can mount something with any source text. Btrfs
        alone has a number of its own per mount, and only root can mount one."""
        numbers = {self.number(name) for name in names} - {""}
        sources = {str(self.dev / name) for name in names}
        return [row for row in self.mounts()
                if row["device"] in numbers or (row["type"] == "btrfs" and os.path.realpath(row["source"]) in sources)]

    def is_plugged_in(self, row):
        return (self.sys / "class/block" / self.name_of(row)).exists()

    def name_of(self, row):
        """The disk or partition of a mount; for one that was pulled out a name that no disk has."""
        return os.path.basename(os.path.realpath(row["source"] if row["type"] == "btrfs" else self.sys / "dev/block" / row["device"]))

    def assert_unused_by_system(self, disk, entry):
        names = self.parts(disk, entry)
        for name in names:
            holders = self.sys / "class/block" / name / "holders"
            if holders.is_dir() and any(holders.iterdir()):
                raise Refused("IN_USE_BY_SYSTEM")
        mounted = self.mounts_of(names)
        if any(own_place(row["path"]) is None for row in mounted):
            raise Refused("IN_USE_BY_SYSTEM")
        swaps = {os.path.realpath(line.split()[0]) for line in _lines(self.proc / "swaps")[1:] if line.split()}
        if swaps & {str(self.dev / name) for name in names}:
            raise Refused("IN_USE_BY_SYSTEM")
        ours = {os.path.realpath(row["source"]) for row in mounted if row["type"] == "btrfs"}
        for pool in (self.sys / "fs/btrfs").glob("*-*-*-*-*/devices"):
            members = {member.name for member in pool.iterdir()}
            if members & set(names) and not (members <= set(names) and any(str(self.dev / name) in ours for name in members)):
                raise Refused("IN_USE_BY_SYSTEM")

    def facts(self, name, runner):
        """File system, label and model, read from the disk and udev now."""
        done = runner(["lsblk", "--json", "--nodeps", "--output", "FSTYPE,LABEL,MODEL,RO,TYPE", self.node(name)],
                      stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=10, check=False)
        try:
            return json.loads(done.stdout)["blockdevices"][0]
        except (ValueError, KeyError, IndexError, TypeError):
            raise Refused("GONE") from None

    def programs_using(self, folder, uid):
        """(names of the caller's programs that have something open there, whether anyone else's do)."""
        names, others = [], False
        inside = f"{folder}/"

        def uses(process):
            for link in ("cwd", "root", "exe"):
                target = _link(process / link)
                if target == folder or target.startswith(inside):
                    return True
            try:
                if any(target == folder or target.startswith(inside) for target in map(_link, (process / "fd").iterdir())):
                    return True
                return inside in _read(process / "maps")
            except OSError:
                return False

        for process in self.proc.iterdir():
            if not process.name.isdigit() or not uses(process):
                continue
            try:
                owner = process.stat().st_uid
            except OSError:
                continue
            name = _read(process / "comm").encode(errors="replace").decode()
            if owner != uid:
                others = True
            elif name and name not in names:
                names.append(name)
        return names[:5], others


def _link(path):
    try:
        return os.readlink(path)
    except OSError:
        return ""


class Sessions:
    """Who is signed in, from logind. Every question has a third answer, "unknown", which never opens or takes anything."""

    def __init__(self, service):
        self.service = service

    def read(self):
        """The sign-ins of people as [{uid, active, locked}], or None when logind did not answer completely. "locked" is
        None when logind does not say."""
        try:
            manager = dbus.Interface(self.service.bus.get_object(LOGIND, "/org/freedesktop/login1"), f"{LOGIND}.Manager")
            found = []
            for _id, uid, _name, _seat, path in manager.ListSessions(timeout=5):
                session = dbus.Interface(self.service.bus.get_object(LOGIND, path), "org.freedesktop.DBus.Properties").GetAll(
                    f"{LOGIND}.Session", timeout=5)
                if not str(session["Class"]).startswith("manager"):  # the account's service manager is not a sign-in
                    hint = session.get("LockedHint")
                    found.append({"uid": int(uid), "active": bool(session["Active"]), "locked": None if hint is None else bool(hint)})
            return found
        except (dbus.exceptions.DBusException, KeyError, TypeError, ValueError):
            return None


class RemovableMediaOperations:
    def __init__(self, service, disks=None, runner=subprocess.run, present=None, sessions=None):
        self.service = service
        self.disks = disks or Disks()
        self.runner = runner
        # Whether an account has a desktop on this computer's own screen (sign_in_scale.py reads it from logind).
        self.present = present or service.sign_in_scale.at_this_computer
        self.sessions = sessions or Sessions(service)
        self._guard = threading.Lock()
        self._working = set()
        self._folders = {}  # account -> the lock around its folders, so two disks with one label never share one
        self._call = threading.local()

    # -- the D-Bus call --------------------------------------------------------------------------------------------
    def begin(self, action, volume, sender):
        """Checks the caller on the bus thread; the returned function does the slow work on its own thread."""
        uid = self.service.sender_uid(sender)
        action, volume = str(action), str(volume)
        if action not in ACTIONS:
            raise dbus.exceptions.DBusException("Unknown removable-disk action.", name="org.appmage.Root1.Error.InvalidArgument")
        # A desktop at the screen, which the sign-in screen is not. (The live session's account has a system number.)
        if uid == 0 or not self.present(uid):
            raise dbus.exceptions.DBusException("Only someone using this computer's own screen can do this.",
                                                name="org.appmage.Root1.Error.NotAuthorized")
        if action == "mount" and not self._unlocked(uid):
            return lambda: json.dumps({"ok": False, "code": "LOCKED"}, separators=(",", ":"))
        gone = self._accounts_gone()  # asked now: the bus belongs to this thread

        def work():
            self._call.gone = gone
            return json.dumps(self.run(action, volume, uid), separators=(",", ":"))
        return work

    def _accounts_gone(self):
        """The accounts that have a disk folder and of which logind positively says that they are not signed in."""
        names = [folder.name for folder in MOUNT_ROOT.iterdir()] if MOUNT_ROOT.is_dir() else []
        signed_in = self.sessions.read()
        return set() if signed_in is None else {int(name) for name in names if name.isdigit()} - {item["uid"] for item in signed_in}

    def _unlocked(self, uid):
        """Whether logind says that this account's screen is not locked. No answer counts as locked.

        The lock screen sets that hint. This keeps a remote session, a job or the automatic opening from opening a disk
        behind a locked screen. It is no barrier against a hostile program that already runs as this person: such a
        program may set the hint itself. Ejecting stays allowed: it only closes."""
        mine = [item for item in self.sessions.read() or [] if item["uid"] == uid and item["active"]]
        return bool(mine) and all(item["locked"] is False for item in mine)

    def _folder_lock(self, uid):
        with self._guard:
            return self._folders.setdefault(uid, threading.Lock())

    def _start(self, mark):
        """One request per disk (and one clean-up per account) at a time."""
        with self._guard:
            if mark in self._working:
                raise Refused("WORKING")
            self._working.add(mark)
        return mark

    def run(self, action, volume, uid):
        mark = handle = name = None
        try:
            if action == "tidy":
                mark = self._start(f"tidy {uid}")
                with self._folder_lock(uid):
                    return {"ok": True, "removed": self.tidy(uid)}
            match = VOLUME.fullmatch(volume)
            if not match:
                raise Refused("INVALID_VOLUME")
            # The mark comes first: what is checked below must still be true when it is used.
            mark = self._start(self.disks.disk_of(match[1])[0])
            name, disk, entry = self.disks.resolve(volume)
            handle = self.disks.hold(disk)

            def still():
                """The same disk, still from outside and still unused by the system."""
                if self.disks.sequence(handle) != match[2] or self.disks.resolve(volume) != (name, disk, entry):
                    raise Refused("GONE")
            still()
            answer = getattr(self, f"_{action}")(name, disk, entry, uid, still)
            self.service.log.event("info", f"removable_media.{action}", "A removable disk was handled.", actorUid=uid, device=name)
            return answer
        except Refused as refusal:
            self.service.log.event("warning", f"removable_media.{action}.refused", "A removable-disk request was not done.",
                                   actorUid=uid, code=refusal.answer["code"])
            return refusal.answer
        except Exception as error:  # noqa: BLE001 -- whatever a disk or another account made happen, it is one failed request
            self.service.log.event("error", f"removable_media.{action}.failed", "A removable-disk request failed.",
                                   actorUid=uid, error=type(error).__name__, errno=getattr(error, "errno", None))
            return {"ok": False, "code": "FAILED"}
        finally:
            if handle is not None:
                os.close(handle)
            if mark:
                with self._guard:
                    self._working.discard(mark)

    # -- opening ---------------------------------------------------------------------------------------------------
    def _mount(self, name, disk, entry, uid, still):
        for row in self.disks.mounts_of([name]):
            if own_place(row["path"])[0] == uid:
                try:  # it may have come up after its own request had given up waiting
                    self._assert_wanted(row["path"], name, disk, entry, still)
                except Refused:
                    self._give_up(row["path"])
                    raise
                return self._opened(row["path"])
            # Left open by an account that has gone. One that is still signed in keeps its disk.
            self._assert_owner_gone(row["path"], uid)
            self._flush_and_unmount(row, uid)
            still()
        facts = self.disks.facts(name, self.runner)
        kind = str(facts.get("fstype") or "")
        if not kind:
            raise Refused("NO_FILE_SYSTEM")
        if kind not in OWNED_BY_CALLER and kind not in KEEPS_OWNERS:
            raise Refused("ENCRYPTED" if kind in {"crypto_LUKS", "BitLocker"} else "UNSUPPORTED", fileSystem=kind[:32])
        self.disks.assert_alone(name, kind)
        with self._folder_lock(uid):
            self.tidy(uid)
            still()
            return self._mount_in_folder(name, disk, entry, uid, still, facts, kind)

    def _mount_in_folder(self, name, disk, entry, uid, still, facts, kind):
        target = self._make_folder(MOUNT_ROOT / str(uid), uid, folder_name(facts.get("label"), facts.get("model")))
        read_only = bool(facts.get("ro")) or kind in READ_ONLY
        account = pwd.getpwuid(uid)
        options = [*HARDENED, *(item.format(uid=uid, gid=account.pw_gid) for item in OWNED_BY_CALLER.get(kind, []))]
        device = self.disks.node(name)
        try:
            # A Windows disk that was not ejected there is refused for writing by the driver: open it for reading instead.
            for mode in (["ro"] if read_only else ["rw", "ro"]):
                if self._systemd_mount(device, target, DRIVER.get(kind, kind), [*options, mode]):
                    break
            else:
                raise Refused("DAMAGED", fileSystem=kind)
            self._assert_wanted(str(target), name, disk, entry, still)
            if mode == "rw" and kind in KEEPS_OWNERS:
                self._give_new_disk(target, account)
            return self._opened(str(target), needsRepair=mode == "ro" and not read_only)
        except BaseException:  # also a disk that answers too late: nothing stays open that was not looked at
            self._give_up(str(target))
            raise

    def _assert_wanted(self, path, name, disk, entry, still):
        """What only the open disk shows: it can show one header when it is looked at and another when it is opened."""
        still()
        row = next((row for row in self.disks.mounts_of([name]) if row["path"] == path), None)
        if row is None:
            raise Refused("GONE")
        if row["type"] == "btrfs" and not self.disks.pool_is_only(name, self.disks.parts(disk, entry)):
            raise Refused("UNSUPPORTED", fileSystem="btrfs")

    def _opened(self, path, **facts):
        return {"ok": True, "path": path, "readOnly": bool(os.statvfs(path).f_flag & os.ST_RDONLY), **facts}

    def _make_folder(self, mine, uid, wanted):
        appmage_modes.folder(MOUNT_ROOT, 0o711)
        try:
            mine.mkdir(mode=0o700)
        except FileExistsError:
            # An earlier version made this folder; it must be root's own and a real folder.
            found = mine.lstat()
            if not stat.S_ISDIR(found.st_mode) or found.st_uid != os.geteuid():
                raise Refused("FAILED") from None
        person_only(mine, uid)
        for number in range(1, 100):
            target = mine / (wanted if number == 1 else f"{wanted} {number}")
            try:
                target.mkdir(mode=0o700)
                return target
            except FileExistsError:
                if not os.path.ismount(target):
                    try:
                        target.rmdir()
                        target.mkdir(mode=0o700)
                        return target
                    except OSError:
                        continue
        raise Refused("FAILED")

    def _drop_folder(self, target):
        try:
            pathlib.Path(target).rmdir()
        except OSError:
            pass  # not empty or still mounted: never removed by force

    def _systemd_mount(self, device, target, kind, options):
        # PID 1 owns the mount and lets go of it when the disk is pulled out.
        done = self.runner(["systemd-mount", "--quiet", "--collect", "--no-pager", "--no-ask-password", "--fsck=no", f"--type={kind}",
                            f"--options={','.join([*options, 'x-systemd.device-bound=yes'])}", device, str(target)],
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=MOUNT_TIMEOUT, check=False)
        return done.returncode == 0 and os.path.ismount(target)

    def _give_new_disk(self, target, account):
        """A disk freshly formatted with a Linux file system belongs to root and is empty: give its top folder to the
        person. One that already holds something keeps its owners."""
        handle = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if os.fstat(handle).st_uid == 0 and set(os.listdir(handle)) <= {"lost+found"}:
                os.fchown(handle, account.pw_uid, account.pw_gid)
        finally:
            os.close(handle)

    # -- closing ---------------------------------------------------------------------------------------------------
    def _assert_owner_gone(self, path, uid):
        owner = own_place(path)[0]
        gone = getattr(self._call, "gone", None)
        if owner != uid and owner not in (self._accounts_gone() if gone is None else gone):
            raise Refused("OTHER_ACCOUNT")

    def _close(self, names, uid):
        rows = self.disks.mounts_of(names)
        for row in rows:
            self._assert_owner_gone(row["path"], uid)
        for row in reversed(rows):
            self._flush_and_unmount(row, uid)
        return len(rows)

    def _is_there(self, row):
        """The same mount, at a place that only root can change, and what its path leads to: nothing is mounted over it.
        Asked right before each step that uses its path."""
        there = [now for now in self.disks.mounts() if now["path"] == row["path"]]
        return own_place(row["path"]) is not None and bool(there) and all(there[-1][key] == row[key] for key in ("id", "device", "type"))

    def _flush_and_unmount(self, row, uid):
        path = row["path"]
        if not self._is_there(row):
            return
        self._sync_file_system(row)
        if self._is_there(row):
            done = self.runner(["umount", "--no-canonicalize", "--", path], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                               errors="replace", timeout=UNMOUNT_TIMEOUT, check=False, env={"LC_ALL": "C", "PATH": "/usr/bin:/usr/sbin"})
            if self._is_there(row):
                if "busy" in str(done.stderr):
                    programs, others = self.disks.programs_using(path, uid)
                    raise Refused("BUSY", programs=programs, otherAccounts=others)
                raise Refused("FAILED")
        self._drop_folder(path)

    def _give_up(self, path):
        """Ends a mount in whatever state it is: PID 1 stops trying, and what is there is let go of."""
        for step in (lambda: self._stop_unit(path), lambda: self._let_go(path)):
            try:
                step()
            except (OSError, subprocess.SubprocessError):
                pass  # the next request for this disk looks at it again

    def _stop_unit(self, path):
        named = self.runner(["systemd-escape", "--path", "--suffix=mount", "--", path], stdin=subprocess.DEVNULL, capture_output=True,
                            text=True, errors="replace", timeout=STOP_TIMEOUT, check=False)
        unit = str(named.stdout or "").strip()
        if named.returncode == 0 and unit.endswith(".mount"):
            self.runner(["systemctl", "stop", "--no-ask-password", "--", unit], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                        errors="replace", timeout=STOP_TIMEOUT, check=False)

    def _let_go(self, path):
        """Gives up a mount at once. Nothing can be written to it any more, or nothing has been."""
        self.runner(["umount", "--lazy", "--no-canonicalize", "--", path], stdin=subprocess.DEVNULL, capture_output=True,
                    text=True, errors="replace", timeout=MOUNT_TIMEOUT, check=False)
        self._drop_folder(path)

    def _sync_file_system(self, row):
        # Reached without asking the file system anything: one of a person's own, mounted over the disk, may never answer.
        place = os.open(row["path"], os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            if self._mount_id(place) != row["id"]:
                raise Refused("BUSY", programs=[], otherAccounts=False)
            handle = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=place)
        finally:
            os.close(place)
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.syncfs(handle) != 0:
                raise Refused("WRITE_FAILED", errno=errno.errorcode.get(ctypes.get_errno(), "UNKNOWN"))
        finally:
            os.close(handle)

    @staticmethod
    def _mount_id(handle):
        """The number that /proc/self/mountinfo gives the mount of an open folder."""
        return next((line.split()[1] for line in _lines(f"/proc/self/fdinfo/{handle}") if line.startswith("mnt_id:")), None)

    def _unmount(self, name, disk, entry, uid, _still):
        return {"ok": True, "closed": self._close([name] if name != disk else self.disks.parts(disk, entry), uid)}

    def _eject(self, name, disk, entry, uid, still):
        names = self.disks.parts(disk, entry)
        closed = self._close(names, uid)
        still()
        for part in reversed(names):
            self._confirm_written(part)
        if self.disks.mounts_of(names):
            raise Refused("BUSY", programs=[], otherAccounts=False)
        still()  # said about this disk, and only this one is switched off
        return {"ok": True, "closed": closed, "safeToRemove": True, "poweredOff": self._power_off(disk, entry)}

    def _confirm_written(self, name):
        """O_EXCL fails while anything, in any mount namespace, still holds the device; fsync makes the disk empty its cache."""
        try:
            handle = os.open(self.disks.node(name), os.O_RDONLY | os.O_EXCL | os.O_CLOEXEC)
        except OSError as error:
            if error.errno == errno.EBUSY:
                raise Refused("BUSY", programs=[], otherAccounts=False) from None
            if error.errno == errno.ENOMEDIUM:
                return
            raise Refused("WRITE_FAILED", errno=errno.errorcode.get(error.errno, "UNKNOWN")) from None
        try:
            os.fsync(handle)
        except OSError as error:
            raise Refused("WRITE_FAILED", errno=errno.errorcode.get(error.errno, "UNKNOWN")) from None
        finally:
            os.close(handle)

    def _power_off(self, disk, entry):
        """An external hard disk stops spinning before it is pulled out. Sticks need nothing, and switching off a card
        reader would leave it dead until the next start."""
        usb = re.match(r"(.*/usb\d+/.*?/\d+-[\d.]+:\d+\.\d+)/", f"{entry}/")
        if not usb or _read(entry / "removable") != "0":
            return False
        device = usb[1].rsplit("/", 1)[0]
        for other in (self.disks.sys / "class/block").iterdir():
            path = str(other.resolve())
            if other.name != disk and path.startswith(f"{device}/") and not path.startswith(f"{entry}/"):
                return False  # another disk is behind the same plug
        try:
            done = self.runner(["udisksctl", "power-off", "--no-user-interaction", "--block-device", self.disks.node(disk)],
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace", timeout=30, check=False)
            return done.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False  # the data is already safe

    # -- a disk that was pulled out --------------------------------------------------------------------------------
    def tidy(self, uid):
        """Lets go of this account's mounts whose disk is gone, and removes the empty folders they leave."""
        mine = MOUNT_ROOT / str(uid)
        removed = 0
        for row in self.disks.mounts():
            place = own_place(row["path"])
            if not place or place[0] != uid or self.disks.is_plugged_in(row):
                continue
            self._let_go(row["path"])
            removed += 1
        if mine.is_dir():
            for folder in mine.iterdir():
                if not os.path.ismount(folder):
                    self._drop_folder(folder)
        return removed
