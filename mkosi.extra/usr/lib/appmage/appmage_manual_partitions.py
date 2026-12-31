"""Choosing partitions yourself in the installer: reading a drive's GPT, planning which partitions
are kept, used and formatted, and writing the new table.

project/docs/architecture/specs/installer-manual-partitioning.md is the contract. Everything here works on
a path (a drive, or a disk image file in the tests) and never starts a program or knows about D-Bus.
"""
import contextlib
import dataclasses
import errno
import hashlib
import itertools
import os
import struct
import uuid
import zlib

MIB = 1024**2
GIB = 1024**3
ALIGN_BYTES = MIB
# Shorter stretches are the usual gaps between partitions, not space to offer.
MIN_FREE_ROW_BYTES = 8 * MIB
MIN_FORMAT_BYTES = 64 * MIB
SIGNATURE_BYTES = 16 * MIB
# Btrfs keeps copies of its superblock at these places.
BTRFS_MIRRORS = (64 * MIB, 256 * GIB)

ESP = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b"
ROOT = "4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
ROOT_VERITY = "2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
VAR = "4d21b016-b534-45c2-a9fb-5c16e091fd2d"
XBOOTLDR = "bc13c2ff-59e6-4262-a352-b275fd6f7172"
LINUX_DATA = "0fc63daf-8483-4772-8e79-3d69d8477de4"
WINDOWS_DATA = "ebd0a0a2-b9e5-4433-87c0-68b6b72699c7"
FORMATS = {"ext4": LINUX_DATA, "exfat": WINDOWS_DATA}
KEEP, USE = "keep", "use"

_HEADER = struct.Struct("<8sIIIIQQQQ16sQIII")   # 92 bytes, UEFI specification 5.3.2


class PartitionError(ValueError):
    """`code` is the stable error the installer window has a sentence for."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


@dataclasses.dataclass(frozen=True)
class Entry:
    number: int
    first: int
    last: int
    type: str
    uuid: str
    name: str = ""
    attributes: int = 0

    def pack(self, entry_bytes):
        name = self.name.encode("utf-16-le")[:72]
        raw = (uuid.UUID(self.type).bytes_le + uuid.UUID(self.uuid).bytes_le
               + struct.pack("<QQQ", self.first, self.last, self.attributes) + name.ljust(72, b"\0"))
        return raw.ljust(entry_bytes, b"\0")


@dataclasses.dataclass(frozen=True)
class Table:
    sector: int
    sectors: int
    guid: bytes
    entry_bytes: int
    array: bytes          # the partition entries exactly as they are on the drive
    array_lba: int        # of the first copy
    first_usable: int
    first_copy: bool      # this copy is complete
    second_copy: bool

    @property
    def array_sectors(self):
        return -(-len(self.array) // self.sector)

    @property
    def last_usable(self):
        """With the second copy at the very end of the drive, where a new table puts it."""
        return self.sectors - 2 - self.array_sectors

    @property
    def slots(self):
        return len(self.array) // self.entry_bytes

    @property
    def entries(self):
        return unpack_entries(self.array, self.entry_bytes)

    @property
    def digest(self):
        """Changes when a partition, the drive's identity or its size does."""
        facts = f"{self.sector}:{self.sectors}:{self.first_usable}:{self.entry_bytes}:".encode()
        return hashlib.sha256(facts + self.guid + self.array).hexdigest()


def unpack_entries(array, entry_bytes):
    found = []
    for index in range(len(array) // entry_bytes):
        raw = array[index * entry_bytes:(index + 1) * entry_bytes]
        if raw[:16] == bytes(16):
            continue
        first, last, attributes = struct.unpack_from("<QQQ", raw, 32)
        found.append(Entry(index + 1, first, last, str(uuid.UUID(bytes_le=raw[:16])), str(uuid.UUID(bytes_le=raw[16:32])),
                           raw[56:128].decode("utf-16-le", "replace").split("\0", 1)[0], attributes))
    return tuple(found)


def _read_copy(fd, lba, sector, sectors):
    """(header fields, entry array) of the copy whose header is at LBA, or None when it isn't complete."""
    raw = os.pread(fd, sector, lba * sector)
    if len(raw) < _HEADER.size or raw[:8] != b"EFI PART":
        return None
    fields = _HEADER.unpack_from(raw)
    _sig, _revision, header_bytes, header_crc, _zero, my_lba, *_rest = fields
    count, entry_bytes, array_crc = fields[-3:]
    array_lba = fields[-4]
    if not _HEADER.size <= header_bytes <= sector or my_lba != lba:
        return None
    body = bytearray(raw[:header_bytes])
    body[16:20] = bytes(4)
    if zlib.crc32(bytes(body)) != header_crc:
        return None
    if entry_bytes < 128 or entry_bytes % 128 or not 1 <= count <= 1024 or entry_bytes > 4096 or array_lba >= sectors:
        return None
    array = os.pread(fd, count * entry_bytes, array_lba * sector)
    if len(array) != count * entry_bytes or zlib.crc32(array) != array_crc:
        return None
    return fields, array


@contextlib.contextmanager
def claimed(path, mode):
    """PATH open for writing with nobody else holding it: O_EXCL on a block device fails while the
    drive or one of its partitions is mounted, swap or part of a volume, also when lsblk doesn't show it."""
    try:
        fd = os.open(path, mode | os.O_EXCL | os.O_CLOEXEC)
    except OSError as error:
        if error.errno == errno.EBUSY:
            raise PartitionError("DISK_BUSY", f"{path} is in use.") from None
        raise
    try:
        yield fd
    finally:
        os.close(fd)


def read_table(path, sector):
    """The drive's GPT, from its first copy, or from the second one when an interrupted write left
    the first incomplete. Nothing is written."""
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    try:
        sectors = os.lseek(fd, 0, os.SEEK_END) // sector
        mbr = os.pread(fd, 512, 0)
        kinds = [mbr[446 + 16 * i + 4] for i in range(4)] if len(mbr) == 512 and mbr[510:] == b"\x55\xaa" else []
        if [kind for kind in kinds if kind] != [0xEE]:
            # No table, an MBR one, or a "hybrid" one whose MBR also names partitions.
            raise PartitionError("TABLE_NOT_SUPPORTED", "The drive has no plain GPT partition table.")
        first = _read_copy(fd, 1, sector, sectors)
        second = _read_copy(fd, sectors - 1, sector, sectors)
        if first and not second and first[0][6] < sectors:
            second = _read_copy(fd, first[0][6], sector, sectors)
    finally:
        os.close(fd)
    chosen = first or second
    if not chosen:
        raise PartitionError("PARTITION_TABLE_DAMAGED", "Neither copy of the partition table is complete.")
    fields, array = chosen
    if first and fields[6] >= sectors:
        raise PartitionError("PARTITION_TABLE_DAMAGED", "The partition table describes a larger drive.")
    table = Table(sector, sectors, fields[9], fields[-2], array, fields[-4] if first else 2, fields[7], bool(first), bool(second))
    array_end = table.array_lba + table.array_sectors
    previous = array_end - 1
    for entry in sorted(table.entries, key=lambda e: e.first):
        if not previous < entry.first <= entry.last <= table.last_usable:
            raise PartitionError("PARTITION_TABLE_DAMAGED", f"Partition {entry.number} overlaps another one or lies outside the drive.")
        previous = entry.last
    return table


# ── What the page shows, and what each choice does ──────────────────────────

def aligned(first, last, sector):
    """FIRST..LAST cut to whole MiB, or None."""
    step = ALIGN_BYTES // sector
    begin, end = -(-first // step) * step, (last + 1) // step * step - 1
    return (begin, end) if end >= begin else None


def free_stretches(table, entries=None):
    """The free space between partitions as (first, last), whole MiB, in order."""
    found, position = [], max(table.first_usable, table.array_lba + table.array_sectors)
    entries = table.entries if entries is None else entries
    for entry in sorted(entries, key=lambda e: e.first):
        found.append(aligned(position, entry.first - 1, table.sector))
        position = entry.last + 1
    found.append(aligned(position, table.last_usable, table.sector))
    return [part for part in found if part]


def is_appmageos(entry, root_label):
    """A partition of an installed AppMageOS (ROOT_LABEL matches its root's name)."""
    return ((entry.type == VAR and entry.name == "var") or (entry.type == XBOOTLDR and entry.name == "xbootldr")
            or (entry.type == ROOT and (entry.name == "_empty" or bool(root_label.match(entry.name))))
            or (entry.type == ROOT_VERITY and (entry.name in ("_empty", "root-x86-64-verity") or bool(root_label.match(entry.name)))))


def efi_partition(table):
    """The EFI partition AppMageOS's files go to: the one with the lowest number. The only place that
    chooses it, so what was checked and what is written are the same partition."""
    return min((entry for entry in table.entries if entry.type == ESP), key=lambda entry: entry.number, default=None)


def rows(table, contents, root_label):
    """One row for each partition and stretch of free space, in the order they lie on the drive.
    CONTENTS maps a partition number to what was found in it ({"fstype", "label", "system", "usedBytes"})."""
    result = []
    for entry in table.entries:
        found = contents.get(entry.number) or {}
        size = (entry.last - entry.first + 1) * table.sector
        ours = is_appmageos(entry, root_label)
        fixed = "efi" if entry.type == ESP else None
        cannot_keep = "appmageos" if ours else "start-up" if entry.type in (XBOOTLDR, VAR) else None
        result.append({
            "id": f"p{entry.number}", "kind": "partition", "number": entry.number, "first": entry.first, "last": entry.last,
            "sizeBytes": size, "name": entry.name, "type": entry.type, "uuid": entry.uuid,
            "fstype": found.get("fstype") or None, "label": found.get("label") or None,
            "system": found.get("system") or None, "usedBytes": found.get("usedBytes"),
            "choices": [KEEP] if fixed else [KEEP, USE, *(f"format-{name}" for name in FORMATS if size >= MIN_FORMAT_BYTES)],
            "fixed": fixed, "cannotKeep": cannot_keep,
        })
    for first, last in free_stretches(table):
        size = (last - first + 1) * table.sector
        if size >= MIN_FREE_ROW_BYTES:
            result.append({"id": f"free-{first}", "kind": "free", "first": first, "last": last, "sizeBytes": size, "choices": [KEEP, USE]})
    return sorted(result, key=lambda row: row["first"])


@dataclasses.dataclass(frozen=True)
class Needed:
    """What AppMageOS puts on the drive. `fixed` is (role, bytes) in the order they are made."""
    fixed: tuple
    var_bytes: int
    esp_bytes: int
    esp_free_bytes: int


def _stretches_to_use(table, used_rows):
    """The marked rows as runs without a gap: neighbours count as one piece, also across the
    small gap an old tool left between them."""
    gap = MIN_FREE_ROW_BYTES // table.sector
    partitions = [(e.first, e.last) for e in table.entries]
    runs = []
    for row in sorted(used_rows, key=lambda r: r["first"]):
        between = runs and row["first"] - runs[-1][1] - 1
        if runs and between < gap and not any(runs[-1][1] < first < row["first"] for first, _last in partitions):
            runs[-1][1] = row["last"]
        else:
            runs.append([row["first"], row["last"]])
    return [part for part in (aligned(first, last, table.sector) for first, last in runs) if part]


def place(stretches, sizes, var_sectors):
    """Where each of SIZES (sectors) goes so that the piece left for the person's files is the
    largest possible: (stretch index per size, var's stretch index), or None when they don't fit."""
    largest = sorted(range(len(stretches)), key=lambda i: stretches[i][0] - stretches[i][1])[:6]
    best = None
    order = sorted(range(len(sizes)), key=lambda i: -sizes[i])
    room = {i: stretches[i][1] - stretches[i][0] + 1 for i in largest}

    def visit(position, left, chosen):
        nonlocal best
        if position == len(order):
            var = max(largest, key=lambda i: (left[i], -i))
            if left[var] >= var_sectors and (best is None or left[var] > best[0]):
                best = (left[var], dict(chosen), var)
            return
        item = order[position]
        tried = set()
        for index in sorted(largest, key=lambda i: left[i]):
            if left[index] < sizes[item] or left[index] in tried:
                continue
            tried.add(left[index])
            visit(position + 1, {**left, index: left[index] - sizes[item]}, {**chosen, item: index})

    if largest:
        visit(0, room, {})
    return None if best is None else ([best[1][i] for i in range(len(sizes))], best[2])


def make_plan(table, drive_rows, choices, needed, *, esp=None, new_uuid=lambda: str(uuid.uuid4()), uuids=None, names=None):
    """What CHOICES ({row id: choice}, a row not named is kept) would do to the drive.

    ESP is what is on the drive's EFI partition ({"number", "freeBytes", "loaderTaken"}). Returns the lists the
    person confirms (erased, kept, made), `problems` that stop the plan, `notices`, and the new
    entries. The same call answers the page after every change and makes the plan that runs."""
    by_id = {row["id"]: row for row in drive_rows}
    for row_id, choice in choices.items():
        if row_id not in by_id or choice not in by_id[row_id]["choices"]:
            raise PartitionError("STRATEGY_INVALID", f"{choice!r} is not a choice for {row_id!r}.")
    choice_of = {row["id"]: choices.get(row["id"], KEEP) for row in drive_rows}
    partitions = [row for row in drive_rows if row["kind"] == "partition"]
    kept = [row for row in partitions if choice_of[row["id"]] == KEEP]
    erased = [row for row in partitions if choice_of[row["id"]] != KEEP]
    formatted = [row for row in erased if choice_of[row["id"]] != USE]
    problems, notices = [], []
    for row in kept:
        if row["cannotKeep"]:
            code = "KEPT_APPMAGEOS" if row["cannotKeep"] == "appmageos" else "KEPT_STARTUP_PARTITION"
            problems.append({"code": code, "row": row["id"]})
        if str(row["fstype"] or "").lower() == "bitlocker":
            notices.append({"code": "BITLOCKER_KEPT", "row": row["id"]})
    for row in erased:
        if str(row["fstype"] or "").lower() == "lvm2_member":
            notices.append({"code": "LVM_GROUP_LOST", "row": row["id"]})
        if row["system"]:
            notices.append({"code": "SYSTEM_WILL_NOT_START", "row": row["id"], "system": row["system"]})

    efi = efi_partition(table)
    esp_row = efi and next(row for row in kept if row["number"] == efi.number)
    if esp_row:
        if not esp or esp.get("number") != efi.number:
            raise PartitionError("TARGET_CHANGED", f"EFI partition {efi.number} was not looked at.")
        if esp.get("freeBytes") is None or esp["freeBytes"] < needed.esp_free_bytes:
            problems.append({"code": "EFI_PARTITION_FULL", "row": esp_row["id"]})
        if esp.get("loaderTaken"):
            problems.append({"code": "EFI_LOADER_TAKEN", "row": esp_row["id"]})

    sector = table.sector
    fixed = [*needed.fixed, *([] if esp_row else [("esp", needed.esp_bytes)])]
    sizes = [size // sector for _role, size in fixed]
    stretches = _stretches_to_use(table, [row for row in drive_rows if choice_of[row["id"]] == USE])
    marked = sum(last - first + 1 for first, last in stretches) * sector
    wanted = sum(size for _role, size in fixed) + needed.var_bytes
    space = {"markedBytes": marked, "neededBytes": wanted, "missingBytes": max(0, wanted - marked)}
    placed = place(stretches, sizes, needed.var_bytes // sector)
    if not placed:
        problems.append({"code": "SPACE_TOO_SMALL" if space["missingBytes"] else "SPACE_IN_PIECES", "missingBytes": space["missingBytes"]})

    made = [{"role": "format", "number": row["number"], "first": row["first"], "last": row["last"], "sizeBytes": row["sizeBytes"],
             "format": choice_of[row["id"]].removeprefix("format-"), "type": FORMATS[choice_of[row["id"]].removeprefix("format-")],
             "uuid": new_uuid(), "name": "Data"} for row in formatted]
    if placed:
        where, var_index = placed
        taken = {row["number"] for row in partitions}
        highest = max(taken, default=0)
        # Never the number of a partition that was here before, while there are others.
        numbers = itertools.chain(range(highest + 1, table.slots + 1), (n for n in range(1, highest + 1) if n not in taken),
                                  (row["number"] for row in erased if row not in formatted))
        position = {index: first for index, (first, _last) in enumerate(stretches)}
        types = {"root": ROOT, "root-b": ROOT, "root-verity": ROOT_VERITY, "root-b-verity": ROOT_VERITY,
                 "xbootldr": XBOOTLDR, "esp": ESP, "var": VAR}
        plain = {"root-b": "_empty", "root-b-verity": "_empty", "root-verity": "root-x86-64-verity", "esp": "EFI System Partition"}
        for role, size, index in [*((role, size, index) for (role, _b), size, index in zip(fixed, sizes, where)), ("var", None, var_index)]:
            first = position[index]
            last = stretches[index][1] if size is None else first + size - 1
            position[index] = last + 1
            number = next(numbers, None)
            if number is None:
                problems.append({"code": "TOO_MANY_PARTITIONS"})
                break
            made.append({"role": role, "number": number, "first": first, "last": last, "sizeBytes": (last - first + 1) * sector,
                         "format": {"xbootldr": "vfat", "esp": "vfat", "var": "btrfs"}.get(role), "type": types[role],
                         "uuid": (uuids or {}).get(role) or new_uuid(), "name": (names or {}).get(role) or plain.get(role, role)})
    return {"erased": erased, "kept": kept, "made": made, "problems": problems, "notices": notices, "space": space,
            "esp": esp_row and esp_row["number"], "table": table.digest}


# ── The table write ─────────────────────────────────────────────────────────

def new_array(table, plan):
    """The entry array after PLAN: a kept partition's bytes are the very same."""
    array = bytearray(table.array)
    size = table.entry_bytes
    for row in plan["erased"]:
        array[(row["number"] - 1) * size:row["number"] * size] = bytes(size)
    for part in plan["made"]:
        if any(array[(part["number"] - 1) * size:part["number"] * size]):
            raise PartitionError("TARGET_CHANGED", f"Partition number {part['number']} is not free.")
        array[(part["number"] - 1) * size:part["number"] * size] = Entry(
            part["number"], part["first"], part["last"], part["type"], part["uuid"], part["name"]).pack(size)
    return bytes(array)


def _header(table, array, my_lba, other_lba, array_lba):
    fields = [b"EFI PART", 0x00010000, _HEADER.size, 0, 0, my_lba, other_lba, table.first_usable, table.last_usable,
              table.guid, array_lba, table.slots, table.entry_bytes, zlib.crc32(array)]
    fields[3] = zlib.crc32(_HEADER.pack(*fields))
    return _HEADER.pack(*fields).ljust(table.sector, b"\0")


def table_writes(table, array):
    """The writes that replace the table, as steps of (offset, bytes): the whole second copy, then the
    whole first one. Each step is on the drive before the next begins (write_table), so whenever the
    power goes, one copy is complete: the first one, old, or the second one, new. When only the second
    copy is complete to begin with, the first is rebuilt from it before that."""
    end = table.sectors - 1
    second_lba = end - table.array_sectors

    def copies(content):
        padded = content.ljust(table.array_sectors * table.sector, b"\0")
        return ([(second_lba * table.sector, padded), (end * table.sector, _header(table, content, end, 1, second_lba))],
                [(table.array_lba * table.sector, padded), (table.sector, _header(table, content, 1, end, table.array_lba))])

    second, first = copies(array)
    return ([] if table.first_copy else [copies(table.array)[1]]) + [second, first]


def write_table(path, table, plan, *, sync=os.fsync):
    """Replace the drive's partition table once, and read it back. TARGET_CHANGED, with nothing written,
    when the drive no longer has the table PLAN was made from; DISK_BUSY when something holds the drive."""
    with claimed(path, os.O_RDWR) as fd:
        if read_table(path, table.sector).digest != plan["table"] or table.digest != plan["table"]:
            raise PartitionError("TARGET_CHANGED", "The partition table changed after planning.")
        array = new_array(table, plan)
        for step in table_writes(table, array):
            for offset, content in step:
                view = memoryview(content)
                while view:
                    written = os.pwrite(fd, view, offset)
                    offset, view = offset + written, view[written:]
            sync(fd)
    after = read_table(path, table.sector)
    if after.array != array or not (after.first_copy and after.second_copy):
        raise PartitionError("PARTITION_TABLE_DAMAGED", "The partition table reads back differently from what was written.")
    return after


# ── Inside the new partitions ───────────────────────────────────────────────

def signature_ranges(size):
    """The parts of a new partition of SIZE bytes where a file system, LUKS, LVM or RAID keeps its
    signatures: both ends and Btrfs's copies. As (offset, length), without overlap."""
    wanted = [(0, SIGNATURE_BYTES), *((mirror, MIB) for mirror in BTRFS_MIRRORS), (max(0, size - SIGNATURE_BYTES), SIGNATURE_BYTES)]
    ranges = []
    for begin, length in sorted(wanted):
        end = min(size, begin + length)
        begin = max(begin, ranges[-1][1] if ranges else 0)
        if begin < end:
            ranges.append((begin, end))
    return [(begin, end - begin) for begin, end in ranges]


def clear_signatures(path, size, offset=0):
    """Zero signature_ranges() of the partition of SIZE bytes at PATH (its own device node; OFFSET is
    where it begins when PATH is a whole image)."""
    zeros = bytes(MIB)
    with claimed(path, os.O_WRONLY) as fd:
        for begin, length in signature_ranges(size):
            position, end = offset + begin, offset + begin + length
            while position < end:
                position += os.pwrite(fd, zeros[:min(MIB, end - position)], position)
        os.fsync(fd)
