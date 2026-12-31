#!/usr/bin/env python3
"""How Format treats a built-in drive with a WWN, and one drive seen over two paths. Runs as root inside a test VM.

    python3 -I drive-wwn-trial.py --make-drives-in-memory

The kernel module scsi_debug makes the drives in the VM's memory. The script loads it itself with a product name made for the
run, and writes only to drives with that name below the module's own folder in /sys. In anything but a virtual machine, or
when the module is loaded already, it ends before it does anything. The drives are gone at the end."""
import json
import os
import pathlib
import secrets
import subprocess
import sys
import time

if sys.argv[1:] != ["--make-drives-in-memory"] or os.getuid():
    sys.exit("Only for a test VM, as root, with --make-drives-in-memory: nothing was tried.")
if subprocess.run(["systemd-detect-virt", "--vm"], stdout=subprocess.DEVNULL).returncode:
    sys.exit("Not a virtual machine: nothing was tried.")
if pathlib.Path("/sys/module/scsi_debug").exists():
    sys.exit("scsi_debug is loaded already, by somebody else: nothing was tried.")
sys.path.insert(0, "/usr/lib/appmage")
from appmage_dbus_server import disks  # noqa: E402
from appmage_disk_server import worker_handlers as worker  # noqa: E402

NAME = "TRIAL-" + secrets.token_hex(5)  # 16 characters, as many as a product name has
failed = False


def run(*command, stdin=None):
    done = subprocess.run(command, input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=120)
    if done.returncode:
        raise RuntimeError(f"{command[0]}: {done.stderr.strip()[:200]}")
    return done.stdout


def settle():
    run("udevadm", "settle")
    time.sleep(0.3)


def made_here(count):
    """The drives of this run, and no others."""
    listed = json.loads(run("lsblk", "--nodeps", "--json", "--output", "PATH,KNAME,TYPE,MODEL"))["blockdevices"]
    mine = [item for item in listed if (item["model"] or "").strip() == NAME and item["type"] == "disk"
            and "/pseudo_" in os.path.realpath(f"/sys/class/block/{item['kname']}")]
    if len(mine) != count:
        raise RuntimeError(f"{len(mine)} drives of this run, not {count}")
    return [item["path"] for item in mine]


def old_partitions(path):
    """Partitions that are still there. On a drive that is not removable, mkfs.exfat writes a table with one entry that
    begins at sector 0 and is the file system itself, so that Windows finds it: that one is new."""
    name = pathlib.Path(path).name
    return [part.name for part in pathlib.Path(f"/sys/class/block/{name}").glob(f"{name}*") if (part / "start").read_text().strip() != "0"]


def look(path):
    state = {"devices": disks.read_members(worker._inventory()), "btrfs": disks.btrfs_inventory()}
    return state, next(item for item in state["devices"] if item["path"] == path)


def work(path, state, drive):
    worker.format_device({"metadata": {"deviceId": drive["deviceId"], "deviceMajorMinor": drive["majorMinor"], "deviceContent": disks.content(state, drive),
                                       "filesystem": "exfat", "label": "TRIAL"}}, lambda **_: None, lambda: False)
    settle()


def kind(path):
    return subprocess.run(["blkid", "-p", "-o", "value", "-s", "TYPE", path], stdout=subprocess.PIPE, text=True).stdout.strip()


def refused(path, reason):
    state, drive = look(path)
    assert disks.why_not_erase(state, drive) == reason, f"judged as {disks.why_not_erase(state, drive)}"
    before = pathlib.Path(path).open("rb").read(4 << 20)
    try:
        work(path, state, drive)
    except RuntimeError as error:
        assert str(error) == "disk-in-use", f"refused as {error}"
    else:
        raise AssertionError("the drive was formatted")
    assert pathlib.Path(path).open("rb").read(4 << 20) == before, "the drive was changed although it was refused"


def case(name, *options):
    def tried(function):
        global failed
        try:
            run("modprobe", "scsi_debug", "dev_size_mb=256", f"inq_product={NAME}", *options)
            try:
                settle()
                function()
            finally:
                settle()
                run("modprobe", "--remove", "scsi_debug")
            print(f"PASS     {name}", flush=True)
        except Exception as error:  # noqa: BLE001
            failed = True
            print(f"FAIL     {name}: {type(error).__name__}: {error}"[:400], flush=True)
    return tried


@case("a built-in drive with a WWN and partitions: each has its own identity, and the drive is erased whole")
def _():
    [path] = made_here(1)
    run("sfdisk", "--wipe", "always", path, stdin="label: gpt\nsize=64M, type=linux\ntype=linux\n")
    settle()
    run("mkfs.vfat", f"{path}1")
    settle()
    state, drive = look(path)
    assert drive["deviceId"].startswith("wwn:"), f"no WWN is seen: {drive['deviceId'][:12]}"
    names = [item["deviceId"] for item in state["devices"] if item["type"] in ("disk", "part")]
    assert len(names) == len(set(names)), "two of them have the same identity"
    assert not drive["pluggedIn"], "it counts as plugged in"
    work(path, state, drive)
    assert kind(path) == "exfat", f"it is {kind(path)!r}"
    assert not old_partitions(path), f"still there: {old_partitions(path)}"
    state, drive = look(path)
    names = [item["deviceId"] for item in state["devices"] if item["type"] in ("disk", "part")]
    assert len(names) == len(set(names)), "afterwards two of them have the same identity"
    work(path, state, drive)  # and it can be formatted once more


@case("refused: a built-in drive that a computer starts from")
def _():
    [path] = made_here(1)
    run("sfdisk", "--wipe", "always", path, stdin="label: gpt\ntype=uefi\n")
    settle()
    run("mkfs.vfat", f"{path}1")
    settle()
    refused(path, "DiskHasSystem")


@case("refused: one drive over two paths", "add_host=2", "vpd_use_hostno=0")
def _():
    paths = made_here(2)
    wwns = {json.loads(run("lsblk", "--nodeps", "--json", "--output", "WWN", path))["blockdevices"][0]["wwn"] for path in paths}
    assert len(wwns) == 1 and None not in wwns, "the two don't show the same WWN, so this case shows nothing"
    for path in paths:
        refused(path, "DiskInGroup")


sys.exit(failed)
