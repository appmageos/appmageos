"""Allowlisted disk workers; all kernel paths are re-resolved from identity."""
from __future__ import annotations
import contextlib,hashlib,json,os,pathlib,stat,subprocess,time
from appmage_dbus_server.disks import LSBLK_FIELDS,btrfs_inventory,content,normalize_lsblk,read_members,why_not_erase
from appmage_dbus_server.removable_media import Disks,Refused

FILESYSTEMS={
    # foreign-fs: used only by format_device, after _free_to_write; the person ticked that all on it is lost
    "ext4":["mkfs.ext4","-F","-L"],"btrfs":["mkfs.btrfs","-f","-L"],"xfs":["mkfs.xfs","-f","-L"],
    # foreign-fs: the same, after _free_to_write, for the file systems Windows reads
    "vfat":["mkfs.vfat","-n"],"exfat":["mkfs.exfat","-n"],"ntfs":["mkfs.ntfs","-F","-Q","-L"],
}

def _inventory():
    completed=subprocess.run(["lsblk","--json","--bytes","--output",LSBLK_FIELDS],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,timeout=10,check=False)
    if completed.returncode:raise RuntimeError("disk-identity-inventory-failed")
    return normalize_lsblk(json.loads(completed.stdout))

def _resolve(metadata,key="device"):
    identity=str(metadata.get(f"{key}Id",""));expected=str(metadata.get(f"{key}MajorMinor",""));matches=[item for item in _inventory() if item["deviceId"]==identity]
    if len(matches)!=1 or matches[0]["majorMinor"]!=expected:raise RuntimeError("disk-identity-changed")
    device=matches[0];path=pathlib.Path(device["path"]);status=path.stat()
    if path.is_symlink() or not stat.S_ISBLK(status.st_mode) or f"{os.major(status.st_rdev)}:{os.minor(status.st_rdev)}"!=expected:raise RuntimeError("disk-device-substitution-detected")
    return device,path

@contextlib.contextmanager
def _free_to_write(metadata,key="device"):
    """The drive to write to and its device file, looked at once more right before the first write: it is the one that was
    shown, holds what it held then, and nothing uses it. It stays open here from before the check to the end of the work, so
    its name can't go to another drive, and the programs get the file by its sequence number, which no later drive can have.
    The kernel answers last: it gives a drive to one owner only, so a mount, swap, an opened encrypted volume, LVM, RAID or a
    pool on it, or a drive that can't be read, ends the work here."""
    media=Disks();device,_path=_resolve(metadata,key)
    try:held=media.hold(device["kernelName"])
    except Refused as error:raise RuntimeError("disk-identity-changed") from error
    try:
        # Before anything is looked at: another card in the same reader has the name, but not the number.
        try:sequence=media.sequence(held)
        except OSError as error:raise RuntimeError("disk-identity-changed") from error
        state={"devices":read_members(_inventory(),media),"btrfs":btrfs_inventory()};number=os.fstat(held).st_rdev
        device=next((item for item in state["devices"] if item["deviceId"]==device["deviceId"]),None)
        if device is None or not device["majorMinor"]==f"{os.major(number)}:{os.minor(number)}"==metadata.get(f"{key}MajorMinor"):raise RuntimeError("disk-identity-changed")
        if content(state,device)!=metadata.get(f"{key}Content"):raise RuntimeError("disk-content-changed")
        if why_not_erase(state,device):raise RuntimeError("disk-in-use")
        try:
            node=media.node(device["kernelName"])
            if not pathlib.Path(node).name==sequence==media.sequence(held):raise RuntimeError("disk-identity-changed")
        except (Refused,OSError) as error:raise RuntimeError("disk-identity-changed") from error
        try:descriptor=os.open(node,os.O_RDWR|os.O_EXCL|os.O_CLOEXEC)
        except OSError as error:raise RuntimeError("disk-in-use") from error
        try:
            if not os.read(descriptor,4096):raise RuntimeError("disk-unreadable")
        except OSError as error:raise RuntimeError("disk-unreadable") from error
        finally:os.close(descriptor)
        yield device,node
    finally:os.close(held)

def _run(arguments,update,is_cancelled,phase,message,timeout=24*60*60,cancel_arguments=None):
    update(phase=phase,progress=None,message=message);process=subprocess.Popen(arguments,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
    started=time.monotonic()
    while process.poll() is None:
        if is_cancelled():
            if cancel_arguments:subprocess.run(cancel_arguments,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30,check=False)
            process.send_signal(__import__("signal").SIGINT);process.wait(timeout=30);return False
        if time.monotonic()-started>timeout:process.kill();process.wait();raise RuntimeError("disk-operation-timeout")
        time.sleep(.2)
    error=(process.stderr.read() if process.stderr else "")[:4096]
    if process.returncode:raise RuntimeError(f"disk-operation-failed:{phase}:{error.strip()[:256]}")
    return True

def format_device(record,update,is_cancelled):
    filesystem=str(record["metadata"].get("filesystem",""));label=str(record["metadata"].get("label",""))
    if filesystem not in FILESYSTEMS:raise RuntimeError("format-preflight-failed")
    with _free_to_write(record["metadata"]) as (_device,node):
        update(cancellable=False,message="Formatting has entered its non-cancellable phase.")
        if not _run(["wipefs","--all",node],update,lambda:False,"wiping-signatures","Removing existing filesystem signatures.",120):return False
        return _run([*FILESYSTEMS[filesystem],label,node],update,lambda:False,"formatting-device",f"Creating {filesystem} filesystem.",60*60)

def btrfs_add(record,update,is_cancelled):
    with _free_to_write(record["metadata"]) as (device,node):
        if device["filesystem"]["type"]:raise RuntimeError("btrfs-add-preflight-failed")
        update(cancellable=False,message="The pool mutation has entered its non-cancellable phase.")
        # Never --force: btrfs looks once more itself, and refuses a drive that has a partition table or a file system.
        return _run(["btrfs","device","add","--nodiscard",node,"/var"],update,lambda:False,"adding-btrfs-device","Adding device to the AppMage Btrfs pool.")

def btrfs_remove(record,update,is_cancelled):
    _device,path=_resolve(record["metadata"])
    update(cancellable=False,message="Device relocation has entered its non-cancellable phase.")
    return _run(["btrfs","device","remove",str(path),"/var"],update,lambda:False,"removing-btrfs-device","Relocating data and removing the Btrfs device.")

def btrfs_replace(record,update,is_cancelled):
    # btrfs itself refuses a source that is no member of the pool.
    _source,source=_resolve(record["metadata"],"source")
    with _free_to_write(record["metadata"],"target") as (device,node):
        if device["filesystem"]["type"]:raise RuntimeError("btrfs-replace-preflight-failed")
        update(cancellable=False,message="Device replacement has entered its non-cancellable phase.")
        return _run(["btrfs","replace","start","-B",str(source),node,"/var"],update,lambda:False,"replacing-btrfs-device","Replacing the Btrfs device.")

def btrfs_scrub(record,update,is_cancelled):return _run(["btrfs","scrub","start","-B","-d","/var"],update,is_cancelled,"scrubbing-btrfs","Scrubbing AppMage Btrfs data.",cancel_arguments=["btrfs","scrub","cancel","/var"])
def btrfs_balance(record,update,is_cancelled):
    usage=int(record["metadata"].get("usagePercent",50));return _run(["btrfs","balance","start",f"-dusage={usage}",f"-musage={usage}","/var"],update,is_cancelled,"balancing-btrfs","Running a bounded Btrfs balance.",cancel_arguments=["btrfs","balance","cancel","/var"])
def btrfs_grow(record,update,is_cancelled):
    numbers=[int(number) for number in record["metadata"].get("deviceNumbers",[])]
    if not numbers or min(numbers)<1:raise RuntimeError("invalid-btrfs-device-number")
    update(cancellable=False,message="Filesystem growth has entered its non-cancellable phase.")
    return all(_run(["btrfs","filesystem","resize",f"{number}:max","/var"],update,lambda:False,"growing-btrfs","Growing the Btrfs device to its available size.") for number in numbers)

HANDLERS={"disk.format":format_device,
    "disk.btrfs.add":btrfs_add,"disk.btrfs.remove":btrfs_remove,"disk.btrfs.replace":btrfs_replace,"disk.btrfs.scrub":btrfs_scrub,"disk.btrfs.balance":btrfs_balance,"disk.btrfs.grow":btrfs_grow}
