"""Bounded block-device telemetry and stable-identity mutation dispatch."""
from __future__ import annotations

import hashlib
import json
import os
import pathlib
import subprocess
import threading
import time
import re
from concurrent.futures import ThreadPoolExecutor

import dbus

from .removable_media import Disks,Refused,over_network,plugged_in


LSBLK_FIELDS="NAME,KNAME,PATH,TYPE,MAJ:MIN,SIZE,FSTYPE,FSVER,LABEL,UUID,MOUNTPOINTS,RM,RO,HOTPLUG,TRAN,VENDOR,MODEL,SERIAL,WWN,PKNAME,PARTTYPE,PARTFLAGS"
SYS_BTRFS=pathlib.Path("/sys/fs/btrfs")
LABEL=re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$")
LABEL_LENGTH={"vfat":11,"exfat":11,"xfs":12,"ext4":16}  # what each mkfs takes
FILESYSTEMS={"ext4","btrfs","xfs","vfat","exfat","ntfs"}
# A part of something larger. Besides these every type whose name ends in _member.
GROUP_MEMBERS={"bcache","bcachefs","drbd","drbdproxy_datalog","drbdmanage_control_volume","stratis","ceph_bluestore","oracleasm","jbd","xfs_external_log","DM_snapshot_cow","DM_integrity"}
# Windows: a drive in a dynamic volume (two GPT types, one MBR type) and in Storage Spaces.
GROUP_PARTITIONS={"5808c8aa-7e8f-42e0-85d2-e1e90434cfb3","af9b60a0-1431-4f62-bc68-3311714a69ad","0x42","e75caf8f-f680-4cee-afa3-b001e56efc2d"}
SPANS_DRIVES={"btrfs","ext2","ext3","ext4"}  # can live on several drives; the header says whether this one does
# How a computer starts from a drive: the EFI partition, the BIOS boot partition, the extended boot partition.
STARTS={"c12a7328-f81f-11d2-ba4b-00a0c93ec93b","21686148-6449-6e6f-744e-656564454649","bc13c2ff-59e6-4262-a352-b275fd6f7172"}
WINDOWS={"de94bba4-06d1-4d40-a16a-bfd50179d6ac","0x27"}  # the recovery partition Windows makes
LINUX={"4f68bce3-e8cd-4db1-96e7-fbcaf984b709","b921b045-1df0-41c3-af44-4c6f280d3fae","44479540-f297-41b2-9af7-d131d5f0458a",  # the root of a Linux
    "8484680c-9521-48c6-9c11-b0720656f69e","b0e01050-ee5f-4390-949a-9101b17104e9"}  # its /usr
LINUX_FILES={"ext4","ext3","ext2","btrfs","xfs","f2fs","crypto_LUKS"}
LINUX_SWAP={"0657fd6d-a4ab-43c4-84e5-0933c84b4f4f","0x82"}
APPLE={"7c3457ef-0000-11aa-aa11-00306543ecac","48465300-0000-11aa-aa11-00306543ecac"}  # APFS, HFS+


def _text(value,limit=256):
    value=str(value or "").strip()
    return value[:limit]


def _stable_id(device):
    for kind,key in (("wwn","wwn"),("serial","serial"),("filesystem","uuid")):
        value=_text(device.get(key))
        if value:return f"{kind}:{value}"
    material=f"{_text(device.get('maj:min'))}|{_text(device.get('kname'))}|{int(device.get('size') or 0)}"
    return "kernel:"+hashlib.sha256(material.encode()).hexdigest()[:24]


def _hardware(kernel,entry,transport):
    """Whether a drive is a part of this computer or plugged into it, and not the start area of a built-in memory chip."""
    return (entry/"device").exists() and not re.fullmatch(r"mmcblk\d+(boot\d+|rpmb)",kernel) and not over_network(kernel,entry,transport)


def _distinct(devices):
    """An identity of its own for each: lsblk gives a partition the WWN and serial number of its drive, and cheap drives
    share serial numbers. What is on a drive goes by the drive and its own name there. A WWN is given once: two drives with the
    same one may be one drive over two paths."""
    drives=[item for item in devices if not item["parentKernelName"]];count={}
    for item in drives:count[item["deviceId"]]=count.get(item["deviceId"],0)+1
    for item in drives:
        if count[item["deviceId"]]>1:item["twice"]=item["deviceId"].startswith("wwn:");item["deviceId"]+=f"/{item['kernelName']}"
    for item in devices:
        if item["parentKernelName"]:item["deviceId"]=f"{whole_drive({'devices':devices},item)['deviceId']}/{item['kernelName']}"
    return devices


_asked={}  # a question a drive has not answered yet: it isn't asked again until then

def read_members(devices,media=None,seconds=5):
    """Asks the file systems that can live on several drives whether each lives on its one alone. A partner that isn't
    connected is seen nowhere else. No clear answer is a no, and so is none within SECONDS: a read from a dying drive may
    never end, and nothing can stop it."""
    media=media or Disks();answers={}
    def ask(name,kind):
        try:media.assert_alone(name,kind);answers[name]=True
        except (Refused,OSError):pass
    items=[item for item in devices if item["type"] in {"disk","part"} and item["filesystem"]["type"] in SPANS_DRIVES]
    asked=[]
    for item in items:
        name=item["kernelName"]
        if name in _asked and _asked[name].is_alive():continue
        _asked[name]=threading.Thread(target=ask,args=(name,item["filesystem"]["type"]),name="drive-partners",daemon=True)
        _asked[name].start();asked.append(_asked[name])
    end=time.monotonic()+seconds
    for thread in asked:thread.join(max(0,end-time.monotonic()))
    for item in items:item["alone"]=answers.get(item["kernelName"],False)
    return devices


def normalize_lsblk(payload,sys=pathlib.Path("/sys")):
    if not isinstance(payload,dict) or not isinstance(payload.get("blockdevices"),list):raise ValueError("invalid lsblk document")
    result=[]
    def visit(raw,parent=None):
        if not isinstance(raw,dict):return
        path=_text(raw.get("path"))
        if path and (not path.startswith("/dev/") or "\0" in path):return
        size=raw.get("size",0)
        if isinstance(size,bool) or not isinstance(size,(int,float)) or size<0:size=0
        mounts=raw.get("mountpoints") or []
        if not isinstance(mounts,list):mounts=[]
        swap="[SWAP]" in mounts
        mounts=[_text(item,4096) for item in mounts if item and str(item).startswith("/")][:64]
        kernel=_text(raw.get("kname"));entry=pathlib.Path(os.path.realpath(sys/"class/block"/kernel))
        record={
            "deviceId":_stable_id(raw),"name":_text(raw.get("name")),"kernelName":_text(raw.get("kname")),
            "path":path,"type":_text(raw.get("type")),"majorMinor":_text(raw.get("maj:min")),"sizeBytes":int(size),
            "filesystem":{"type":_text(raw.get("fstype")),"version":_text(raw.get("fsver")),"label":_text(raw.get("label")),"uuid":_text(raw.get("uuid"))},
            "mountpoints":mounts,"swap":swap,"removable":bool(raw.get("rm")),"readOnly":bool(raw.get("ro")),"hotplug":bool(raw.get("hotplug")),
            "transport":_text(raw.get("tran")),"partition":{"type":_text(raw.get("parttype")).lower(),"boot":_text(raw.get("partflags")).lower()=="0x80"},
            "twice":False,"pluggedIn":not parent and plugged_in(kernel,entry),"hardware":not parent and _hardware(kernel,entry,_text(raw.get("tran"))),"alone":_text(raw.get("fstype")) not in SPANS_DRIVES,"vendor":_text(raw.get("vendor")),"model":_text(raw.get("model")),"parentKernelName":_text(raw.get("pkname")) or parent,
        }
        result.append(record)
        children=raw.get("children") or []
        if isinstance(children,list):
            for child in children:visit(child,record["kernelName"])
    for device in payload["blockdevices"]:visit(device)
    return _distinct(result[:1024])


def family(state,device):
    """The kernel names of a drive and of everything on it, however deep (partition, encrypted volume, ...)."""
    names={device["kernelName"]};changed=True
    while changed:
        changed=False
        for item in state["devices"]:
            if item["parentKernelName"] in names and item["kernelName"] not in names:names.add(item["kernelName"]);changed=True
    return names

def content(state,device):
    """What a drive is and holds, as one value: the page sends back the one it showed, so a drive that was changed or
    exchanged since then is never erased. An opened encrypted volume doesn't count: closing it changes nothing."""
    names=family(state,device)
    held=sorted([item["kernelName"],item["type"],item["sizeBytes"],*(item["filesystem"].get(key,"") for key in ("type","uuid","label")),item["partition"]["type"]] for item in state["devices"] if item is device or item["kernelName"] in names and item["type"]=="part")
    return hashlib.sha256(json.dumps([device["deviceId"],held]).encode()).hexdigest()

def whole_drive(state,device):
    above={item["kernelName"]:item for item in state["devices"]}
    while device["parentKernelName"] in above:device=above[device["parentKernelName"]]
    return device

def system_on(state,device):
    """The operating system a drive seems to hold: windows, bitlocker, linux, other (it can start a computer), or None."""
    names=family(state,device);items=[item for item in state["devices"] if item["kernelName"] in names]
    kinds={item["filesystem"]["type"] for item in items};partitions={item["partition"]["type"] for item in items}
    starts=bool(partitions&STARTS) or any(item["partition"]["boot"] for item in items)
    if "BitLocker" in kinds:return "bitlocker"
    if partitions&WINDOWS or starts and "ntfs" in kinds:return "windows"
    if partitions&LINUX or kinds&LINUX_FILES and (starts or "swap" in kinds or partitions&LINUX_SWAP):return "linux"
    return "other" if starts or partitions&APPLE or "apfs" in kinds else None

def may_hold_system(state,device):
    """No mark of a system, and yet a file system of Linux or Windows on a built-in drive: the question says so."""
    names=family(state,device);kinds={item["filesystem"]["type"] for item in state["devices"] if item["kernelName"] in names}
    return not device["pluggedIn"] and not system_on(state,device) and bool(kinds&(LINUX_FILES|{"ntfs"}))

def why_not_erase(state,device):
    """The reason a drive must not be written to, or None. Root1 asks it when the work starts and the worker again right
    before it writes. What can't be read clearly counts as in use."""
    names=family(state,device);items=[item for item in state["devices"] if item["kernelName"] in names]
    pooled={item.get("kernelName") for pool in state.get("btrfs",[]) for item in pool.get("kernelDevices",[])}
    # Only a whole drive: what else is on the drive of a partition, such as the system it runs, would go unseen.
    if device["type"]!="disk" or device["sizeBytes"]<=0 or any(item["readOnly"] or item["mountpoints"] or item["swap"] for item in items) or pooled&names:return "DiskInUse"
    # A disk another program made: a volume of a ZFS pool, a file, a drive of another computer.
    if not device["hardware"]:return "DiskInUse"
    # Something else than a partition on it: an opened encrypted volume, LVM or RAID at work.
    if any(item["type"]!="part" for item in items if item is not device):return "DiskInUse"
    if device["twice"]:return "DiskInGroup"
    if any(item["filesystem"]["type"] in GROUP_MEMBERS or item["filesystem"]["type"].endswith("_member") or item["partition"]["type"] in GROUP_PARTITIONS or not item["alone"] for item in items):return "DiskInGroup"
    # Btrfs over several drives has the same identity on each.
    several={item["filesystem"]["uuid"] for item in items if item["filesystem"]["type"]=="btrfs" and item["filesystem"]["uuid"]}
    if any(item["filesystem"]["uuid"] in several for item in state["devices"] if item["kernelName"] not in names):return "DiskInGroup"
    # Another system on a built-in drive is the installer's to replace. A plugged-in drive may go: the page names what is on it.
    if not device["pluggedIn"] and system_on(state,device):return "DiskHasSystem"
    return None


def filesystem_usage(path):
    stats=os.statvfs(path);block=stats.f_frsize or stats.f_bsize
    return {"path":str(path),"totalBytes":stats.f_blocks*block,"freeBytes":stats.f_bfree*block,
            "availableBytes":stats.f_bavail*block,"usedBytes":(stats.f_blocks-stats.f_bfree)*block,
            "totalInodes":stats.f_files,"freeInodes":stats.f_ffree}

def _integer(path,default=0):
    try:return int(path.read_text().strip())
    except (OSError,ValueError):return default

def btrfs_inventory(root=SYS_BTRFS):
    result=[]
    for filesystem in sorted(pathlib.Path(root).glob("*-*-*-*-*"))[:64]:
        if not filesystem.is_dir():continue
        allocation={}
        for kind in ("data","metadata","system"):
            directory=filesystem/"allocation"/kind
            if directory.is_dir():allocation[kind]={key:_integer(directory/key) for key in ("total_bytes","bytes_used","disk_total","disk_used","bytes_pinned","bytes_reserved","bytes_readonly","bytes_zone_unusable")}
        kernel_devices=[]
        try:
            for link in sorted((filesystem/"devices").iterdir())[:256]:
                target=link.resolve();kernel_devices.append({"kernelName":link.name,"majorMinor":(target/"dev").read_text().strip()})
        except OSError:pass
        devices=[]
        for directory in sorted((filesystem/"devinfo").glob("[0-9]*"))[:256]:
            errors={}
            try:
                for line in (directory/"error_stats").read_text().splitlines():
                    key,_,value=line.partition(" ");errors[_text(key,64)]=int(value)
            except (OSError,ValueError):pass
            devices.append({"deviceNumber":int(directory.name),"writeable":bool(_integer(directory/"writeable")),"missing":bool(_integer(directory/"missing")),"replaceTarget":bool(_integer(directory/"replace_target")),"errors":errors})
        try:operation=(filesystem/"exclusive_operation").read_text().strip()
        except OSError:operation="unknown"
        try:label=(filesystem/"label").read_text().strip()[:256]
        except OSError:label=""
        result.append({"filesystemId":filesystem.name,"label":label,"exclusiveOperation":operation,"allocation":allocation,"kernelDevices":kernel_devices,"deviceHealth":devices})
    return result

def parse_diskstats(text,previous=None,elapsed=0):
    result={};previous=previous or {}
    for line in str(text).splitlines()[:4096]:
        fields=line.split()
        if len(fields)<14:continue
        try:
            key=f"{int(fields[0])}:{int(fields[1])}";read_sectors=int(fields[5]);write_sectors=int(fields[9]);io_ms=int(fields[12])
        except ValueError:continue
        record={"readBytes":read_sectors*512,"writeBytes":write_sectors*512,"ioTimeMs":io_ms}
        old=previous.get(key)
        if old and elapsed>0:
            record.update(readBytesPerSecond=max(0,int((record["readBytes"]-old["readBytes"])/elapsed)),writeBytesPerSecond=max(0,int((record["writeBytes"]-old["writeBytes"])/elapsed)),ioTimePercent=round(max(0,min(100,(io_ms-old["ioTimeMs"])/(elapsed*10))),2))
        result[key]=record
    return result

def normalize_smart(payload):
    if not isinstance(payload,dict):return {"available":False}
    health=payload.get("smart_status") or {};temperature=payload.get("temperature") or {};nvme=payload.get("nvme_smart_health_information_log") or {}
    support=payload.get("smart_support") or {}
    if support.get("available") is False or not (support.get("available") is True or health or temperature or nvme or payload.get("power_on_time")):return {"available":False}
    errors=payload.get("ata_smart_error_log",{}).get("summary",{}).get("count",nvme.get("media_errors",0))
    return {"available":True,"passed":health.get("passed") if isinstance(health.get("passed"),bool) else None,
            "temperatureCelsius":temperature.get("current"),"powerOnHours":payload.get("power_on_time",{}).get("hours"),
            "errorCount":errors,"percentageUsed":nvme.get("percentage_used")}

def smart_inventory(devices,runner=subprocess.run):
    candidates=[item for item in devices if item["type"]=="disk" and item["path"]][:16]
    def inspect(item):
        try:
            completed=runner(["smartctl","--json=c","--health","--attributes","--log=error",item["path"]],stdin=subprocess.DEVNULL,text=True,capture_output=True,timeout=5,check=False)
            return item["deviceId"],normalize_smart(json.loads(completed.stdout))
        except (OSError,subprocess.SubprocessError,json.JSONDecodeError):return item["deviceId"],{"available":False}
    with ThreadPoolExecutor(max_workers=4,thread_name_prefix="appmage-smart") as executor:return dict(executor.map(inspect,candidates))


def refused(reason,message):
    """A refusal the page has words for: it goes by the name, never by this text."""
    return dbus.exceptions.DBusException(message,name=f"org.appmage.Root1.Error.{reason}")


class DiskOperations:
    def __init__(self,service,runner=None):
        self.service=service;self.runner=runner or subprocess.run;self._lock=threading.Lock();self._state=None

    def _collect(self):
        observed=int(time.time()*1000)
        completed=self.runner(["lsblk","--json","--bytes","--output",LSBLK_FIELDS],text=True,capture_output=True,timeout=10,check=False)
        if completed.returncode:raise RuntimeError("disk-inventory-lsblk-failed")
        devices=read_members(normalize_lsblk(json.loads(completed.stdout)))
        smart=smart_inventory(devices,self.runner)
        filesystems=[]
        for path in ("/var","/home"):
            try:filesystems.append(filesystem_usage(path))
            except OSError:pass
        try:diskstats_text=pathlib.Path("/proc/diskstats").read_text()
        except OSError:diskstats_text=""
        previous_stats=(self._state or {}).get("diskstats",{});previous_at=int((self._state or {}).get("observedAt",observed));elapsed=max(0,(observed-previous_at)/1000)
        diskstats=parse_diskstats(diskstats_text,previous_stats,elapsed)
        for device in devices:device["io"]=diskstats.get(device["majorMinor"],{});device["health"]=smart.get(whole_drive({"devices":devices},device)["deviceId"],{"available":False})
        pools=btrfs_inventory();system=self._system_pool({"devices":devices,"btrfs":pools})
        for pool in pools:pool["system"]=pool is system
        for device in devices:device.update(content=content({"devices":devices},device),system=system_on({"devices":devices},device),mayHoldSystem=may_hold_system({"devices":devices},device))
        return {"schemaVersion":1,"generation":int((self._state or {}).get("generation",0))+1,
                "observedAt":observed,"devices":devices,"filesystems":filesystems,"btrfs":pools,"diskstats":diskstats}

    def refresh(self):
        with self._lock:self._state=self._collect();return self._state

    def get(self):
        with self._lock:
            if self._state is None:self._state=self._collect()
            return json.dumps(self._state,separators=(",",":"))

    def _acknowledged(self,generation):
        with self._lock:
            if self._state is None:self._state=self._collect()
            if isinstance(generation,bool) or int(generation)!=self._state["generation"]:raise refused("DiskChanged","Disk inventory changed; refresh before continuing.")
            return self._state

    @staticmethod
    def _device(state,identity):
        matches=[item for item in state["devices"] if item["deviceId"]==str(identity)]
        if len(matches)!=1:raise refused("DiskChanged","Disk device is unavailable.")
        return matches[0]

    @staticmethod
    def _family(state,device):
        return family(state,device)

    @classmethod
    def _protected(cls,state,device):
        names=cls._family(state,device)
        protected={"/","/var","/home","/usr","/boot","/efi","/boot/efi"}
        return any(protected.intersection(item["mountpoints"]) for item in state["devices"] if item["kernelName"] in names)

    @classmethod
    def _system_pool(cls,state):
        """The pool these jobs work on: the one /var is on, never a plugged-in drive that has Btrfs too."""
        on_var={item["kernelName"] for item in state["devices"] if "/var" in item["mountpoints"]}
        return next((fs for fs in state.get("btrfs",[]) if on_var&{item.get("kernelName") for item in fs.get("kernelDevices",[])}),None)

    @classmethod
    def _may_join(cls,state,device):
        """Refuses a drive that is in use, is not blank (joining never erases one), or would take the files of an
        encrypted computer without encryption."""
        family=cls._family(state,device);items=[item for item in state["devices"] if item["kernelName"] in family]
        reason=why_not_erase(state,device)
        if reason=="DiskInUse" or cls._protected(state,device):raise refused("DiskInUse","Device is mounted, protected, read-only or in a pool.")
        members={item.get("kernelName") for item in (cls._system_pool(state) or {}).get("kernelDevices",[])}
        if any(item["type"]=="crypt" for item in state["devices"] if item["kernelName"] in members):
            raise refused("DiskNotEncrypted","This computer is encrypted, and the drive is not.")
        if len(items)>1 or device["filesystem"]["type"]:raise refused("DiskNotEmpty","The drive is not empty.")
        if reason:raise refused(reason,"The drive can't join.")

    def _start(self,kind,owner,title,message,metadata):
        active=[job for job in self.service.jobs.store.list() if job.get("kind","").startswith("disk.") and job["state"] not in {"cancelled","succeeded","failed"}]
        if active:raise refused("DiskJobRunning","Another disk operation is already active.")
        return json.dumps(self.service.jobs.public(self.service.jobs.start(kind=kind,owner_uid=owner,title=title,message=message,metadata=metadata)),separators=(",",":"))

    def format(self,payload_json,sender):
        try:
            payload=json.loads(str(payload_json));allowed={"deviceId","inventoryGeneration","filesystem","label","content","erase"}
            if not isinstance(payload,dict) or set(payload)-allowed or payload.get("erase") is not True:raise ValueError
            filesystem=str(payload.get("filesystem",""));label=str(payload.get("label",""));state=self._acknowledged(payload.get("inventoryGeneration"));device=self._device(state,payload.get("deviceId"))
            if filesystem not in FILESYSTEMS or not LABEL.fullmatch(label) or len(label)>LABEL_LENGTH.get(filesystem,32):raise ValueError
        except (ValueError,TypeError,json.JSONDecodeError):raise dbus.exceptions.DBusException("Invalid disk format request.",name="org.appmage.Root1.Error.InvalidArgument")
        seen=content(state,device)
        if payload.get("content")!=seen:raise refused("DiskChanged","The drive is not as it was shown.")
        reason=why_not_erase(state,device) or ("DiskInUse" if self._protected(state,device) else None)
        if reason:raise refused(reason,"The drive is in use, protected, read-only, or part of a storage pool or a group of drives.")
        metadata={"deviceId":device["deviceId"],"deviceMajorMinor":device["majorMinor"],"deviceContent":seen,"filesystem":filesystem,"label":label,"inventoryGeneration":state["generation"]}
        return self._start("disk.format",self.service.sender_uid(sender),"Format disk",f"Creating {filesystem} filesystem.",metadata)

    def btrfs(self,payload_json,sender):
        try:
            payload=json.loads(str(payload_json));allowed={"action","deviceId","sourceDeviceId","targetDeviceId","deviceNumber","inventoryGeneration","usagePercent","confirm"}
            if not isinstance(payload,dict) or set(payload)-allowed or payload.get("confirm") is not True:raise ValueError
            action=str(payload.get("action",""));state=self._acknowledged(payload.get("inventoryGeneration"));metadata={"inventoryGeneration":state["generation"]}
            pool=self._system_pool(state);members={item.get("majorMinor") for item in (pool or {}).get("kernelDevices",[])}
            if pool is None:raise refused("NoStoragePool","This computer's data is not on a storage pool.")
            if action in {"add","remove"}:
                device=self._device(state,payload.get("deviceId"));metadata.update(deviceId=device["deviceId"],deviceMajorMinor=device["majorMinor"],deviceContent=content(state,device))
                if action=="add":self._may_join(state,device)
                if action=="remove" and device["majorMinor"] not in members:raise ValueError
            elif action=="replace":
                source=self._device(state,payload.get("sourceDeviceId"));target=self._device(state,payload.get("targetDeviceId"));metadata.update(sourceId=source["deviceId"],sourceMajorMinor=source["majorMinor"],targetId=target["deviceId"],targetMajorMinor=target["majorMinor"],targetContent=content(state,target))
                if source["majorMinor"] not in members or target["sizeBytes"]<source["sizeBytes"]:raise ValueError
                self._may_join(state,target)
            elif action=="balance":
                usage=int(payload.get("usagePercent",50))
                if not 0<=usage<=90:raise ValueError
                metadata["usagePercent"]=usage
            elif action=="grow":
                known=[item["deviceNumber"] for item in (pool or {}).get("deviceHealth",[]) if not item.get("missing")]
                numbers=[int(payload["deviceNumber"])] if payload.get("deviceNumber") is not None else known
                if not numbers or not set(numbers)<=set(known):raise ValueError
                metadata["deviceNumbers"]=numbers  # without a number: every drive of the pool
            elif action!="scrub":raise ValueError
        except (ValueError,TypeError,json.JSONDecodeError):raise dbus.exceptions.DBusException("Invalid Btrfs operation request.",name="org.appmage.Root1.Error.InvalidArgument")
        names={"add":"Add Btrfs device","remove":"Remove Btrfs device","replace":"Replace Btrfs device","scrub":"Scrub Btrfs filesystem","balance":"Balance Btrfs filesystem","grow":"Grow Btrfs filesystem"}
        return self._start(f"disk.btrfs.{action}",self.service.sender_uid(sender),names[action],f"{names[action]} queued.",metadata)
