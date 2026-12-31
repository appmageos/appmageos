#!/usr/bin/env python3
"""What erasing a drive does with the real tools, tried on a stick made for it. Runs as root inside a test VM.

    python3 -I drive-erase-trial.py --erase-the-test-stick TRIAL-<8 to 32 hex digits> <bytes>

The serial number is made for this one run and given to an image file that is plugged into the VM as a USB drive; the second
value is the size of that file. The script writes only to the drive that has both. In anything but a virtual machine, or when
no drive or more than one has that serial number, it ends before the first write. Each refusal is tried once, and the stick's content is
compared before and after it. The stick is blank at the end.
Nobody may be signed in while it runs: a session opens every new stick by itself, and an open stick is refused for that reason
instead of the one a case is about. On a VM: systemctl stop user-session-server@<uid>, and start it again afterwards."""
import contextlib
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time

if len(sys.argv) != 4 or sys.argv[1] != "--erase-the-test-stick" or os.getuid():
    sys.exit("Only for a test VM, as root, with --erase-the-test-stick <serial number> <bytes>: nothing was tried.")
SERIAL, SIZE = sys.argv[2:]
if not re.fullmatch(r"TRIAL-[0-9a-f]{8,32}", SERIAL) or not SIZE.isdigit():
    sys.exit("The serial number is TRIAL- and 8 to 32 hex digits, made for this run: nothing was tried.")
LIB = pathlib.Path("/usr/lib/appmage")
sys.path.insert(0, str(LIB))
from appmage_dbus_server import disks  # noqa: E402
from appmage_dbus_server.jobs import JobStore, job_unit  # noqa: E402
from appmage_disk_server import worker_handlers as worker  # noqa: E402

results = []


class NotHere(Exception):
    """The case can't be tried on this system."""


def result(outcome, name, why=""):
    """Printed at once: what comes later may end the script."""
    results.append(outcome)
    print(f"{outcome:8} {name}{': ' + why if why else ''}", flush=True)


def run(*command, check=True, stdin=None):
    done = subprocess.run(command, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=300)
    if check and done.returncode:
        raise RuntimeError(f"{command[0]}: {done.stderr.strip()[:200]}")
    return done


def the_stick():
    if run("systemd-detect-virt", "--vm", check=False).returncode:
        sys.exit("Not a virtual machine: nothing was tried.")
    drives = json.loads(run("lsblk", "--nodeps", "--json", "--bytes", "--output", "PATH,TYPE,TRAN,SIZE,SERIAL").stdout)["blockdevices"]
    mine = [drive for drive in drives if drive["serial"] == SERIAL]
    if len(mine) != 1:
        sys.exit(f"{len(mine)} drives have the serial number {SERIAL}, not one: nothing was tried.")
    if (mine[0]["type"], mine[0]["tran"], mine[0]["size"]) != ("disk", "usb", int(SIZE)):
        sys.exit("The drive with this serial number is no USB drive of this size: nothing was tried.")
    return mine[0]["path"]


def nobody_signed_in():
    """The login screen's account has a session server too; it opens no sticks."""
    units = run("systemctl", "list-units", "--plain", "--no-legend", "--state=active", "user-session-server@*").stdout.split()
    if any(unit.startswith("user-session-server@") and int(unit.split("@")[1].split(".")[0]) >= 1000 for unit in units):
        sys.exit("Somebody is signed in, whose session would open the stick by itself: nothing was tried.")


nobody_signed_in()
STICK = the_stick()
FIRST = STICK + "1"


def settle():
    run("udevadm", "settle")
    time.sleep(0.3)


def old_partitions(path):
    """Partitions that are still there. On a drive that is not removable, mkfs.exfat writes a table with one entry that
    begins at sector 0 and is the file system itself, so that Windows finds it: that one is new."""
    name = pathlib.Path(path).name
    return [part.name for part in pathlib.Path(f"/sys/class/block/{name}").glob(f"{name}*") if (part / "start").read_text().strip() != "0"]


def in_pool():
    return any(member["kernelName"] == pathlib.Path(STICK).name for pool in disks.btrfs_inventory() for member in pool["kernelDevices"])


def blank():
    if the_stick() != STICK:
        sys.exit("The stick has another name than at the start: nothing more was tried.")
    if in_pool():
        sys.exit("The stick is part of a storage pool: it was not erased, and nothing more was tried.")
    run("wipefs", "--all", "--force", STICK)
    run("dd", "if=/dev/zero", f"of={STICK}", "bs=1M", "count=16", "conv=fsync")
    run("blockdev", "--rereadpt", STICK, check=False)
    settle()


def partition(kind="linux"):
    run("sfdisk", "--wipe", "always", STICK, stdin=f"label: gpt\ntype={kind}\n")
    settle()


def request(**more):
    """What Root1 writes down when a person has said yes to the drive as it is now."""
    state = {"devices": disks.read_members(worker._inventory()), "btrfs": disks.btrfs_inventory()}
    names = [item["deviceId"] for item in state["devices"] if item["type"] in ("disk", "part")]
    assert len(names) == len(set(names)), "two drives or partitions have the same identity"
    drive = next(item for item in state["devices"] if item["path"] == STICK)
    return {"deviceId": drive["deviceId"], "deviceMajorMinor": drive["majorMinor"], "deviceContent": disks.content(state, drive), **more}, state, drive


def mark():
    """The start and the end of the stick: where every file system and partition table has its marks."""
    with open(STICK, "rb") as drive:
        start = drive.read(8 << 20)
        drive.seek(-(1 << 20), os.SEEK_END)
        return hashlib.sha256(start + drive.read()).hexdigest()


def job(kind, **more):
    """The work as Root1 starts it: a record, and the unit with its own limits. Only the person's yes is left out."""
    store = JobStore()
    record = store.create(kind=kind, owner_uid=0, title="Trial", message="Trial", metadata=request(**more)[0])
    run("systemctl", "start", job_unit(record))
    for _ in range(600):
        record = store.get(record["jobId"])
        if record["endedAt"]:
            break
        time.sleep(0.2)
    settle()
    assert record["state"] == "succeeded", f"the job ended as {record['state']}: {record['reason']}"


def case(name, *tools):
    def tried(function):
        missing = [tool for tool in tools if not shutil.which(tool)]
        if missing:
            result("NOT RUN", name, "not on this system: " + ", ".join(missing))
            return
        try:
            blank()
            function()
            result("PASS", name)
        except NotHere as reason:
            result("NOT RUN", name, str(reason))
        except Exception as error:  # noqa: BLE001
            result("FAIL", name, f"{type(error).__name__}: {error}"[:300])
    return tried


def refused(metadata=None, words=("disk-in-use",)):
    """The worker refuses, and the stick is as it was."""
    metadata = metadata or request()[0]
    before = mark()
    try:
        worker.format_device({"metadata": {**metadata, "filesystem": "ext4", "label": "WRONG"}}, lambda **_: None, lambda: False)
    except RuntimeError as error:
        assert str(error) in words, f"refused as {error}"
    else:
        raise AssertionError("the drive was formatted")
    assert mark() == before, "the drive was changed although it was refused"


for wanted in worker.FILESYSTEMS:
    @case(f"a blank drive becomes {wanted}", worker.FILESYSTEMS[wanted][0])
    def _(wanted=wanted):
        worker.format_device({"metadata": request(filesystem=wanted, label="TRIAL")[0]}, lambda **_: None, lambda: False)
        settle()
        assert run("blkid", "-p", "-o", "value", "-s", "TYPE", STICK).stdout.strip() == wanted


@case("a drive with a partition table and a file system is erased whole", "sfdisk", "mkfs.ext4")
def _():
    partition()
    run("mkfs.ext4", "-F", "-q", FIRST)
    settle()
    worker.format_device({"metadata": request(filesystem="exfat", label="TRIAL")[0]}, lambda **_: None, lambda: False)
    settle()  # nothing here asks the kernel to look again: the work itself has to leave no old partition behind
    assert run("blkid", "-p", "-o", "value", "-s", "TYPE", STICK).stdout.strip() == "exfat"
    assert not old_partitions(STICK), "an old partition is still there"


@case("the real job formats a drive", "mkfs.exfat")
def _():
    job("disk.format", filesystem="exfat", label="TRIAL")
    assert run("blkid", "-p", "-o", "value", "-s", "TYPE", STICK).stdout.strip() == "exfat"


@case("refused: one partition of the drive", "mkfs.ext4")
def _():
    partition()
    run("mkfs.ext4", "-F", "-q", FIRST)
    settle()
    _metadata, state, _drive = request()
    assert disks.why_not_erase(state, next(item for item in state["devices"] if item["path"] == FIRST))


@contextlib.contextmanager
def mounted(device):
    with tempfile.TemporaryDirectory() as at:
        run("mount", device, at)
        try:
            yield at
        finally:
            run("umount", at)


@case("refused: a partition of it is open", "mkfs.ext4")
def _():
    partition()
    run("mkfs.ext4", "-F", "-q", FIRST)
    with mounted(FIRST):
        refused()
        assert run("wipefs", "--all", STICK, check=False).returncode, "wipefs doesn't refuse a drive in use by itself"


@case("refused: opened between the yes and the work", "mkfs.ext4")
def _():
    partition()
    run("mkfs.ext4", "-F", "-q", FIRST)
    settle()
    metadata = request()[0]
    with mounted(FIRST):
        refused(metadata, ("disk-in-use", "disk-content-changed"))


@case("refused: other content than the person was shown", "mkfs.ext4")
def _():
    metadata = request()[0]
    run("mkfs.ext4", "-F", "-q", STICK)
    settle()
    refused(metadata, ("disk-content-changed",))


@case("refused: swap is on it", "mkswap")
def _():
    partition("swap")
    run("mkswap", FIRST)
    run("swapon", FIRST)
    settle()
    try:
        refused()
    finally:
        run("swapoff", FIRST)


@case("refused: an encrypted volume on it is open", "cryptsetup")
def _():
    partition()
    key = os.urandom(32).hex()
    run("cryptsetup", "luksFormat", "--batch-mode", "--pbkdf", "pbkdf2", "--pbkdf-force-iterations", "1000", FIRST, "-", stdin=key)
    run("cryptsetup", "open", "--key-file", "-", FIRST, "erase-trial", stdin=key)
    try:
        refused()
    finally:
        run("cryptsetup", "close", "erase-trial")


@case("refused: it belongs to LVM, at work and not", "pvcreate", "vgcreate", "lvcreate", "vgchange")
def _():
    partition("lvm")
    run("pvcreate", "-ff", "-y", FIRST)
    run("vgcreate", "erasetrial", FIRST)
    try:
        run("lvcreate", "-y", "-L", "64M", "-n", "one", "erasetrial")
        settle()
        refused()
        run("vgchange", "-an", "erasetrial")
        settle()
        refused()
    finally:
        run("vgremove", "-ff", "-y", "erasetrial", check=False)
        run("pvremove", "-ff", "-y", FIRST, check=False)


@case("refused: it belongs to a RAID", "mdadm")
def _():
    partition("raid")
    run("mdadm", "--create", "/dev/md/erasetrial", "--run", "--level=1", "--raid-devices=2", FIRST, "missing", stdin="y\n")
    settle()
    try:
        refused()
    finally:
        run("mdadm", "--stop", "/dev/md/erasetrial", check=False)
    settle()
    refused()
    run("mdadm", "--zero-superblock", FIRST, check=False)


@case("refused: a Btrfs whose partner isn't connected", "mkfs.btrfs", "losetup")
def _():
    partition()
    with tempfile.NamedTemporaryFile(dir="/var/tmp") as file:
        os.truncate(file.name, 512 << 20)
        loop = run("losetup", "--find", "--show", file.name).stdout.strip()
        try:
            run("mkfs.btrfs", "-q", "-f", "-d", "single", "-m", "raid1", FIRST, loop)
        finally:
            run("losetup", "--detach", loop)
    run("btrfs", "device", "scan", "--forget", check=False)
    settle()
    refused()


@case("refused: it can only be read", "mkfs.ext4")
def _():
    run("mkfs.ext4", "-F", "-q", STICK)
    run("blockdev", "--setro", STICK)
    settle()
    try:
        refused(words=("disk-in-use", "disk-unreadable"))
    finally:
        run("blockdev", "--setrw", STICK)


@case("refused: a disk that is only a file of this computer", "losetup")
def _():
    with tempfile.NamedTemporaryFile(dir="/var/tmp") as file:
        os.truncate(file.name, 64 << 20)
        loop = run("losetup", "--find", "--show", file.name).stdout.strip()
        try:
            state = {"devices": disks.read_members(worker._inventory()), "btrfs": disks.btrfs_inventory()}
            found = [item for item in state["devices"] if item["path"] == loop]
            assert not found or disks.why_not_erase(state, found[0]), "it counts as an empty drive"
        finally:
            run("losetup", "--detach", loop)


@case("btrfs itself refuses a drive with files for a pool", "mkfs.ext4", "mkfs.btrfs", "losetup")
def _():
    run("mkfs.ext4", "-F", "-q", STICK)
    before = mark()
    with tempfile.NamedTemporaryFile(dir="/var/tmp") as file:
        os.truncate(file.name, 256 << 20)
        run("mkfs.btrfs", "-q", file.name)
        with tempfile.TemporaryDirectory() as at:
            run("mount", "-o", "loop", file.name, at)
            try:
                assert run("btrfs", "device", "add", "--nodiscard", STICK, at, check=False).returncode, "btrfs took it"
            finally:
                run("umount", at)
    assert mark() == before


@case("the drive this system runs from is in use")
def _():
    state = {"devices": worker._inventory(), "btrfs": disks.btrfs_inventory()}
    running = [item for item in state["devices"] if any(place in ("/", "/usr", "/var") for place in item.get("mountpoints") or [])]
    assert running, "no drive holds the running system"
    for item in running:
        assert disks.why_not_erase(state, disks.whole_drive(state, item)) == "DiskInUse", item["path"]


# The last one: when it fails between its two steps, /var needs the stick and nothing may follow.
@case("the real job adds a blank drive to the storage pool of /var and takes it out again", "btrfs")
def _():
    kind = run("findmnt", "--noheadings", "--output", "FSTYPE", "--target", "/var").stdout.strip()
    if kind != "btrfs":
        raise NotHere(f"/var is {kind} here")
    job("disk.btrfs.add")
    assert in_pool(), "the job succeeded and the drive is in no pool"
    _metadata, state, drive = request()
    assert disks.why_not_erase(state, drive) == "DiskInUse"
    job("disk.btrfs.remove")
    assert not in_pool(), "the job succeeded and the drive is still in the pool"


blank()
sys.exit("FAIL" in results)
