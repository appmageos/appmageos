"""Allowlisted disk workers; all kernel paths are re-resolved from identity."""
from __future__ import annotations
import hashlib,json,os,pathlib,stat,subprocess,time
from appmage_dbus_server.disks import LSBLK_FIELDS,normalize_lsblk

MOUNT_ROOT=pathlib.Path("/run/media/appmage")
FILESYSTEMS={
    "ext4":["mkfs.ext4","-F","-L"],"btrfs":["mkfs.btrfs","-f","-L"],"xfs":["mkfs.xfs","-f","-L"],
    "vfat":["mkfs.vfat","-n"],"exfat":["mkfs.exfat","-n"],"ntfs":["mkfs.ntfs","-F","-L"],
}
MOUNTABLE=set(FILESYSTEMS)|{"iso9660","udf"}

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

def removable_mount(record,update,is_cancelled):
    device,path=_resolve(record["metadata"])
    if not (device["removable"] or device["hotplug"]) or device["filesystem"]["type"] not in MOUNTABLE or device["mountpoints"]:raise RuntimeError("removable-mount-preflight-failed")
    token=hashlib.sha256(device["deviceId"].encode()).hexdigest()[:24];target=MOUNT_ROOT/str(record["ownerUid"])/token;target.mkdir(parents=True,exist_ok=True,mode=0o700)
    options="nodev,nosuid,noexec,ro" if device["readOnly"] else "nodev,nosuid,noexec"
    return _run(["systemd-mount","--collect","--no-pager","--options",options,str(path),str(target)],update,is_cancelled,"mounting-removable","Mounting removable media with safe defaults.",120)

def removable_unmount(record,update,is_cancelled):
    device,_path=_resolve(record["metadata"]);mounts=[item for item in device["mountpoints"] if item.startswith("/run/media/appmage/")]
    if not mounts:raise RuntimeError("removable-media-not-appmage-mounted")
    for mount in mounts:
        if not _run(["systemd-umount","--no-pager",mount],update,is_cancelled,"unmounting-removable","Flushing and unmounting removable media.",120):return False
    return True

def removable_eject(record,update,is_cancelled):
    device,path=_resolve(record["metadata"])
    if not (device["removable"] or device["hotplug"]) or device["mountpoints"]:raise RuntimeError("removable-eject-preflight-failed")
    if not _run(["blockdev","--flushbufs",str(path)],update,is_cancelled,"flushing-removable","Flushing removable media before power-off.",120):return False
    return _run(["udisksctl","power-off","--block-device",str(path),"--no-user-interaction"],update,is_cancelled,"ejecting-removable","Powering off removable media.",120)

def format_device(record,update,is_cancelled):
    device,path=_resolve(record["metadata"]);filesystem=str(record["metadata"].get("filesystem",""));label=str(record["metadata"].get("label",""))
    if filesystem not in FILESYSTEMS or device["mountpoints"] or device["readOnly"]:raise RuntimeError("format-preflight-failed")
    update(cancellable=False,message="Formatting has entered its non-cancellable phase.")
    if not _run(["wipefs","--all",str(path)],update,lambda:False,"wiping-signatures","Removing existing filesystem signatures.",120):return False
    return _run([*FILESYSTEMS[filesystem],label,str(path)],update,lambda:False,"formatting-device",f"Creating {filesystem} filesystem.",60*60)

def btrfs_add(record,update,is_cancelled):
    device,path=_resolve(record["metadata"])
    if device["mountpoints"] or device["filesystem"]["type"] or device["readOnly"]:raise RuntimeError("btrfs-add-preflight-failed")
    update(cancellable=False,message="The pool mutation has entered its non-cancellable phase.")
    return _run(["btrfs","device","add","--nodiscard",str(path),"/var"],update,lambda:False,"adding-btrfs-device","Adding device to the AppMage Btrfs pool.")

def btrfs_remove(record,update,is_cancelled):
    _device,path=_resolve(record["metadata"])
    update(cancellable=False,message="Device relocation has entered its non-cancellable phase.")
    return _run(["btrfs","device","remove",str(path),"/var"],update,lambda:False,"removing-btrfs-device","Relocating data and removing the Btrfs device.")

def btrfs_replace(record,update,is_cancelled):
    _source,source=_resolve(record["metadata"],"source");target_device,target=_resolve(record["metadata"],"target")
    if target_device["mountpoints"] or target_device["filesystem"]["type"] or target_device["readOnly"]:raise RuntimeError("btrfs-replace-preflight-failed")
    update(cancellable=False,message="Device replacement has entered its non-cancellable phase.")
    return _run(["btrfs","replace","start","-B",str(source),str(target),"/var"],update,lambda:False,"replacing-btrfs-device","Replacing the Btrfs device.")

def btrfs_scrub(record,update,is_cancelled):return _run(["btrfs","scrub","start","-B","-d","/var"],update,is_cancelled,"scrubbing-btrfs","Scrubbing AppMage Btrfs data.",cancel_arguments=["btrfs","scrub","cancel","/var"])
def btrfs_balance(record,update,is_cancelled):
    usage=int(record["metadata"].get("usagePercent",50));return _run(["btrfs","balance","start",f"-dusage={usage}",f"-musage={usage}","/var"],update,is_cancelled,"balancing-btrfs","Running a bounded Btrfs balance.",cancel_arguments=["btrfs","balance","cancel","/var"])
def btrfs_grow(record,update,is_cancelled):
    number=int(record["metadata"].get("deviceNumber",0))
    if number<1:raise RuntimeError("invalid-btrfs-device-number")
    update(cancellable=False,message="Filesystem growth has entered its non-cancellable phase.")
    return _run(["btrfs","filesystem","resize",f"{number}:max","/var"],update,lambda:False,"growing-btrfs","Growing the selected Btrfs device to its available size.")

HANDLERS={"disk.removable.mount":removable_mount,"disk.removable.unmount":removable_unmount,"disk.removable.eject":removable_eject,"disk.format":format_device,
    "disk.btrfs.add":btrfs_add,"disk.btrfs.remove":btrfs_remove,"disk.btrfs.replace":btrfs_replace,"disk.btrfs.scrub":btrfs_scrub,"disk.btrfs.balance":btrfs_balance,"disk.btrfs.grow":btrfs_grow}
