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


LSBLK_FIELDS="NAME,KNAME,PATH,TYPE,MAJ:MIN,SIZE,FSTYPE,FSVER,LABEL,UUID,MOUNTPOINTS,RM,RO,HOTPLUG,TRAN,MODEL,SERIAL,WWN,PKNAME"
SYS_BTRFS=pathlib.Path("/sys/fs/btrfs")
LABEL=re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$")
FILESYSTEMS={"ext4","btrfs","xfs","vfat","exfat","ntfs"}


def _text(value,limit=256):
    value=str(value or "").strip()
    return value[:limit]


def _stable_id(device):
    for kind,key in (("wwn","wwn"),("serial","serial"),("filesystem","uuid")):
        value=_text(device.get(key))
        if value:return f"{kind}:{value}"
    material=f"{_text(device.get('maj:min'))}|{_text(device.get('kname'))}|{int(device.get('size') or 0)}"
    return "kernel:"+hashlib.sha256(material.encode()).hexdigest()[:24]


def normalize_lsblk(payload):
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
        mounts=[_text(item,4096) for item in mounts if item and str(item).startswith("/")][:64]
        record={
            "deviceId":_stable_id(raw),"name":_text(raw.get("name")),"kernelName":_text(raw.get("kname")),
            "path":path,"type":_text(raw.get("type")),"majorMinor":_text(raw.get("maj:min")),"sizeBytes":int(size),
            "filesystem":{"type":_text(raw.get("fstype")),"version":_text(raw.get("fsver")),"label":_text(raw.get("label")),"uuid":_text(raw.get("uuid"))},
            "mountpoints":mounts,"removable":bool(raw.get("rm")),"readOnly":bool(raw.get("ro")),"hotplug":bool(raw.get("hotplug")),
            "transport":_text(raw.get("tran")),"model":_text(raw.get("model")),"parentKernelName":_text(raw.get("pkname")) or parent,
        }
        result.append(record)
        children=raw.get("children") or []
        if isinstance(children,list):
            for child in children:visit(child,record["kernelName"])
    for device in payload["blockdevices"]:visit(device)
    return result[:1024]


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


class DiskOperations:
    def __init__(self,service,runner=None):
        self.service=service;self.runner=runner or subprocess.run;self._lock=threading.Lock();self._state=None

    def _collect(self):
        observed=int(time.time()*1000)
        completed=self.runner(["lsblk","--json","--bytes","--output",LSBLK_FIELDS],text=True,capture_output=True,timeout=10,check=False)
        if completed.returncode:raise RuntimeError("disk-inventory-lsblk-failed")
        devices=normalize_lsblk(json.loads(completed.stdout))
        smart=smart_inventory(devices,self.runner)
        filesystems=[]
        for path in ("/var","/home"):
            try:filesystems.append(filesystem_usage(path))
            except OSError:pass
        try:diskstats_text=pathlib.Path("/proc/diskstats").read_text()
        except OSError:diskstats_text=""
        previous_stats=(self._state or {}).get("diskstats",{});previous_at=int((self._state or {}).get("observedAt",observed));elapsed=max(0,(observed-previous_at)/1000)
        diskstats=parse_diskstats(diskstats_text,previous_stats,elapsed)
        for device in devices:device["io"]=diskstats.get(device["majorMinor"],{});device["health"]=smart.get(device["deviceId"],{"available":False})
        return {"schemaVersion":1,"generation":int((self._state or {}).get("generation",0))+1,
                "observedAt":observed,"devices":devices,"filesystems":filesystems,"btrfs":btrfs_inventory(),"diskstats":diskstats}

    def refresh(self):
        with self._lock:self._state=self._collect();return self._state

    def get(self):
        with self._lock:
            if self._state is None:self._state=self._collect()
            return json.dumps(self._state,separators=(",",":"))

    def _acknowledged(self,generation):
        with self._lock:
            if self._state is None:self._state=self._collect()
            if isinstance(generation,bool) or int(generation)!=self._state["generation"]:raise dbus.exceptions.DBusException("Disk inventory changed; refresh before continuing.",name="org.appmage.Root1.Error.InvalidArgument")
            return self._state

    @staticmethod
    def _device(state,identity):
        matches=[item for item in state["devices"] if item["deviceId"]==str(identity)]
        if len(matches)!=1:raise dbus.exceptions.DBusException("Disk device is unavailable.",name="org.appmage.Root1.Error.InvalidArgument")
        return matches[0]

    @staticmethod
    def _protected(state,device):
        names={device["kernelName"]};changed=True
        while changed:
            changed=False
            for item in state["devices"]:
                if item["parentKernelName"] in names and item["kernelName"] not in names:names.add(item["kernelName"]);changed=True
        protected={"/","/var","/home","/usr","/boot","/efi","/boot/efi"}
        return any(protected.intersection(item["mountpoints"]) for item in state["devices"] if item["kernelName"] in names)

    def _start(self,kind,owner,title,message,metadata):
        active=[job for job in self.service.jobs.store.list() if job.get("kind","").startswith("disk.") and job["state"] not in {"cancelled","succeeded","failed"}]
        if active:raise dbus.exceptions.DBusException("Another disk operation is already active.",name="org.appmage.Root1.Error.OperationFailed")
        return json.dumps(self.service.jobs.public(self.service.jobs.start(kind=kind,owner_uid=owner,title=title,message=message,metadata=metadata)),separators=(",",":"))

    def removable(self,action,identity,generation,sender):
        self.service.authorize(sender,"org.appmage.disk.manage",session_agent=True);state=self._acknowledged(generation);device=self._device(state,identity)
        if not (device["removable"] or device["hotplug"]) or self._protected(state,device):raise dbus.exceptions.DBusException("Device is not safe removable media.",name="org.appmage.Root1.Error.OperationFailed")
        if action not in {"mount","unmount","eject"}:raise dbus.exceptions.DBusException("Invalid removable-media action.",name="org.appmage.Root1.Error.InvalidArgument")
        metadata={"deviceId":device["deviceId"],"deviceMajorMinor":device["majorMinor"]};owner=self.service.sender_uid(sender)
        return self._start(f"disk.removable.{action}",owner,f"{action.title()} removable media",f"Removable-media {action} queued.",metadata)

    def format(self,payload_json,sender):
        self.service.authorize(sender,"org.appmage.disk.manage",session_agent=True)
        try:
            payload=json.loads(str(payload_json));allowed={"deviceId","inventoryGeneration","filesystem","label","erase"}
            if not isinstance(payload,dict) or set(payload)-allowed or payload.get("erase") is not True:raise ValueError
            filesystem=str(payload.get("filesystem",""));label=str(payload.get("label",""));state=self._acknowledged(payload.get("inventoryGeneration"));device=self._device(state,payload.get("deviceId"))
            if filesystem not in FILESYSTEMS or not LABEL.fullmatch(label):raise ValueError
        except (ValueError,TypeError,json.JSONDecodeError):raise dbus.exceptions.DBusException("Invalid disk format request.",name="org.appmage.Root1.Error.InvalidArgument")
        children=[item for item in state["devices"] if item["parentKernelName"]==device["kernelName"]]
        if self._protected(state,device) or device["mountpoints"] or any(item["mountpoints"] for item in children) or device["readOnly"]:raise dbus.exceptions.DBusException("Device is mounted, protected, or read-only.",name="org.appmage.Root1.Error.OperationFailed")
        metadata={"deviceId":device["deviceId"],"deviceMajorMinor":device["majorMinor"],"filesystem":filesystem,"label":label,"inventoryGeneration":state["generation"]}
        return self._start("disk.format",self.service.sender_uid(sender),"Format disk",f"Creating {filesystem} filesystem.",metadata)

    def btrfs(self,payload_json,sender):
        self.service.authorize(sender,"org.appmage.disk.manage",session_agent=True)
        try:
            payload=json.loads(str(payload_json));allowed={"action","deviceId","sourceDeviceId","targetDeviceId","deviceNumber","inventoryGeneration","usagePercent","confirm"}
            if not isinstance(payload,dict) or set(payload)-allowed or payload.get("confirm") is not True:raise ValueError
            action=str(payload.get("action",""));state=self._acknowledged(payload.get("inventoryGeneration"));metadata={"inventoryGeneration":state["generation"]}
            if action in {"add","remove"}:
                device=self._device(state,payload.get("deviceId"));metadata.update(deviceId=device["deviceId"],deviceMajorMinor=device["majorMinor"])
                members={item.get("majorMinor") for fs in state.get("btrfs",[]) for item in fs.get("kernelDevices",[])}
                if action=="add" and (self._protected(state,device) or device["mountpoints"] or device["filesystem"]["type"] or device["readOnly"]):raise ValueError
                if action=="remove" and device["majorMinor"] not in members:raise ValueError
            elif action=="replace":
                source=self._device(state,payload.get("sourceDeviceId"));target=self._device(state,payload.get("targetDeviceId"));metadata.update(sourceId=source["deviceId"],sourceMajorMinor=source["majorMinor"],targetId=target["deviceId"],targetMajorMinor=target["majorMinor"])
                members={item.get("majorMinor") for fs in state.get("btrfs",[]) for item in fs.get("kernelDevices",[])}
                if source["majorMinor"] not in members or self._protected(state,target) or target["mountpoints"] or target["filesystem"]["type"] or target["readOnly"] or target["sizeBytes"]<source["sizeBytes"]:raise ValueError
            elif action=="balance":
                usage=int(payload.get("usagePercent",50))
                if not 0<=usage<=90:raise ValueError
                metadata["usagePercent"]=usage
            elif action=="grow":
                number=int(payload.get("deviceNumber",0))
                if number<1 or not any(number==item.get("deviceNumber") for fs in state.get("btrfs",[]) for item in fs.get("deviceHealth",[])):raise ValueError
                metadata["deviceNumber"]=number
            elif action!="scrub":raise ValueError
        except (ValueError,TypeError,json.JSONDecodeError):raise dbus.exceptions.DBusException("Invalid Btrfs operation request.",name="org.appmage.Root1.Error.InvalidArgument")
        names={"add":"Add Btrfs device","remove":"Remove Btrfs device","replace":"Replace Btrfs device","scrub":"Scrub Btrfs filesystem","balance":"Balance Btrfs filesystem","grow":"Grow Btrfs filesystem"}
        return self._start(f"disk.btrfs.{action}",self.service.sender_uid(sender),names[action],f"{names[action]} queued.",metadata)
