import contextlib,importlib.util,json,os,pathlib,sys,tempfile,unittest
from unittest.mock import Mock,patch

ROOT=pathlib.Path(__file__).resolve().parents[2]
LIB=ROOT/"mkosi.extra/usr/lib/appmage"
sys.path.insert(0,str(LIB))
from appmage_dbus_server.disks import DiskOperations,LSBLK_FIELDS,btrfs_inventory,content,may_hold_system,normalize_lsblk,normalize_smart,parse_diskstats,read_members,system_on,why_not_erase
from appmage_dbus_server.removable_media import Disks,Refused


class DiskInventoryTests(unittest.TestCase):
    def test_smart_and_nvme_health_is_bounded_to_typed_fields(self):
        value=normalize_smart({"smart_support":{"available":True},"smart_status":{"passed":True},"temperature":{"current":42},"power_on_time":{"hours":12},"nvme_smart_health_information_log":{"media_errors":3,"percentage_used":7},"untrusted":"ignored"})
        self.assertEqual({"available":True,"passed":True,"temperatureCelsius":42,"powerOnHours":12,"errorCount":3,"percentageUsed":7},value)
        self.assertEqual({"available":False},normalize_smart({"smart_support":{"available":False}}))
    def test_diskstats_rates_are_bounded_and_keyed_by_major_minor(self):
        before={"8:0":{"readBytes":512,"writeBytes":1024,"ioTimeMs":10}}
        current=parse_diskstats("8 0 sda 0 0 4 0 0 0 5 0 0 30 0 0 0 0",before,2)
        self.assertEqual(768,current["8:0"]["readBytesPerSecond"]);self.assertEqual(768,current["8:0"]["writeBytesPerSecond"]);self.assertEqual(1.0,current["8:0"]["ioTimePercent"])

    def test_btrfs_sysfs_inventory_captures_allocation_and_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            fs=pathlib.Path(directory)/"12345678-1234-1234-1234-123456789abc";(fs/"allocation/data").mkdir(parents=True);(fs/"devinfo/1").mkdir(parents=True)
            (fs/"allocation/data/total_bytes").write_text("4096\n");(fs/"allocation/data/bytes_used").write_text("2048\n");(fs/"devinfo/1/error_stats").write_text("write_errs 2\nread_errs 0\n");(fs/"exclusive_operation").write_text("none\n")
            result=btrfs_inventory(directory);self.assertEqual(4096,result[0]["allocation"]["data"]["total_bytes"]);self.assertEqual(2,result[0]["deviceHealth"][0]["errors"]["write_errs"])

    def test_normalizes_nested_devices_and_stable_identity(self):
        devices=normalize_lsblk({"blockdevices":[{"name":"sda","kname":"sda","path":"/dev/sda","type":"disk","maj:min":"8:0","size":1000,"serial":"SERIAL","rm":False,"children":[{"name":"sda1","kname":"sda1","path":"/dev/sda1","type":"part","maj:min":"8:1","size":900,"fstype":"btrfs","uuid":"FS-ID","mountpoints":["/var"]}]}]})
        self.assertEqual("serial:SERIAL",devices[0]["deviceId"])
        self.assertEqual("serial:SERIAL/sda1",devices[1]["deviceId"])
        self.assertEqual("sda",devices[1]["parentKernelName"])

    def test_malformed_paths_mounts_and_sizes_are_bounded(self):
        devices=normalize_lsblk({"blockdevices":[{"path":"relative","name":"bad"},{"path":"/dev/sdb","name":"sdb","kname":"sdb","size":-1,"mountpoints":["relative","/media/test"]}]})
        self.assertEqual(1,len(devices));self.assertEqual(0,devices[0]["sizeBytes"])
        self.assertEqual(["/media/test"],devices[0]["mountpoints"])

    def test_system_disk_is_protected_through_descendants(self):
        state={"devices":[{"kernelName":"vda","parentKernelName":None,"mountpoints":[]},{"kernelName":"vda2","parentKernelName":"vda","mountpoints":["/"]}]}
        self.assertTrue(DiskOperations._protected(state,state["devices"][0]))

    @staticmethod
    def drive(name,parent=None,fs="",kind="disk",uuid="",ptype="",boot=False,**more):
        return {"deviceId":name,"kernelName":name,"parentKernelName":parent,"mountpoints":[],"swap":False,"readOnly":False,"majorMinor":"8:16","sizeBytes":100,"type":kind,"filesystem":{"type":fs,"uuid":uuid},"partition":{"type":ptype,"boot":boot},"twice":False,"alone":True,"pluggedIn":False,"hardware":True,**more}

    # What a drive holds, and why it is never erased. None: it may be.
    CASES={"mounted":([("a1","a","ext4","part","",{"mountpoints":["/media/x"]})],"DiskInUse"),
        "the drive the computer started from":([("a1","a","vfat","part","",{"mountpoints":["/run/initramfs/live"]})],"DiskInUse"),
        "mounted deep inside":([("a1","a","crypto_LUKS","part","",{}),("m","a1","ext4","crypt","",{"mountpoints":["/media/x"]})],"DiskInUse"),
        "swap":([("a1","a","swap","part","",{"swap":True})],"DiskInUse"),
        "an opened encrypted volume":([("a1","a","crypto_LUKS","part","",{}),("m","a1","ext4","crypt","",{})],"DiskInUse"),
        "LVM at work":([("a1","a","LVM2_member","part","",{}),("m","a1","ext4","lvm","",{})],"DiskInUse"),
        "RAID at work":([("a1","a","linux_raid_member","part","",{}),("m","a1","ext4","raid1","",{})],"DiskInUse"),
        "read-only":([("a1","a","ext4","part","",{"readOnly":True})],"DiskInUse"),
        "LVM":([("a1","a","LVM2_member","part","",{})],"DiskInGroup"),
        "RAID":([("a1","a","linux_raid_member","part","",{})],"DiskInGroup"),
        "ZFS":([("a1","a","zfs_member","part","",{})],"DiskInGroup"),
        "another RAID":([("a1","a","isw_raid_member","part","",{})],"DiskInGroup"),
        "a member of a kind nobody listed":([("a1","a","VMFS_volume_member","part","",{})],"DiskInGroup"),
        "Stratis":([("a1","a","stratis","part","",{})],"DiskInGroup"),
        "Ceph":([("a1","a","ceph_bluestore","part","",{})],"DiskInGroup"),
        "a dynamic volume of Windows":([("a1","a","","part","",{"ptype":"af9b60a0-1431-4f62-bc68-3311714a69ad"})],"DiskInGroup"),
        "Btrfs whose partner isn't connected":([("a1","a","btrfs","part","U",{"alone":False})],"DiskInGroup"),
        "Btrfs over two drives":([("a1","a","btrfs","part","U",{}),("b",None,"btrfs","disk","U",{})],"DiskInGroup"),
        "a closed encrypted volume":([("a1","a","crypto_LUKS","part","",{})],None),
        "files":([("a1","a","ext4","part","V",{})],None)}

    def held(self,case,**more):
        return {"generation":3,"btrfs":[],"devices":[self.drive("a",**more),*(self.drive(n,p,f,k,u,**extra) for n,p,f,k,u,extra in self.CASES[case][0])]}

    def ask_format(self,state,name="a",seen=None):
        ops=DiskOperations(Mock(),runner=Mock());ops._state=state
        device=next(item for item in state["devices"] if item["kernelName"]==name)
        with patch.object(ops,"_start",side_effect=lambda _kind,_owner,_title,_message,metadata:metadata):
            try:return ops.format(json.dumps({"deviceId":name,"inventoryGeneration":3,"filesystem":"ext4","label":"Data","content":seen or content(state,device),"erase":True}),":1.5")
            except Exception as error:return error.get_dbus_name().rsplit(".",1)[-1]

    def test_what_is_never_erased(self):
        for case,(_items,reason) in self.CASES.items():
            with self.subTest(case):
                answer=self.ask_format(self.held(case))
                self.assertEqual(reason,None if isinstance(answer,dict) else answer)
        self.assertEqual("DiskInUse",self.ask_format(self.held("files",sizeBytes=0)),"a drive that can't be read")
        self.assertEqual("DiskInUse",self.ask_format(self.held("files",hardware=False)),"a volume of a pool, or a file")
        pool=self.held("files");pool["btrfs"]=[{"kernelDevices":[{"kernelName":"a1"}]}]
        self.assertEqual("DiskInUse",self.ask_format(pool))

    def test_a_disk_that_another_program_made_is_never_erased(self):
        # A made-up listing: a USB drive, a memory card, a built-in drive, a volume of a ZFS pool, a drive over the network.
        places={"sdx":"pci0/usb2/2-1/block/sdx","mmcblk7":"platform/mmc1/block/mmcblk7","sdy":"pci0/ata1/block/sdy","zd16":"virtual/block/zd16","nbd0":"virtual/block/nbd0",
            "sdi":"platform/host3/session1/target3:0:0/3:0:0:1/block/sdi","sdv":"platform/vhci_hcd.0/usb3/3-1/block/sdv","mmcblk0boot0":"platform/mmc0/block/mmcblk0/mmcblk0boot0","nvme0n1":"pci0/nvme/nvme0/nvme0n1","nvme1n1":"virtual/nvme-fabrics/ctl/nvme1/nvme1n1","nvme2n1":"virtual/nvme-subsystem/nvme-subsys2/nvme2n1"}
        with tempfile.TemporaryDirectory() as directory:
            sys=pathlib.Path(directory);(sys/"class/block").mkdir(parents=True)
            for name,place in places.items():
                (sys/"devices"/place).mkdir(parents=True);(sys/"class/block"/name).symlink_to(sys/"devices"/place)
                if not place.startswith("virtual"):(sys/"devices"/place/"device").mkdir()
                elif name.startswith("nvme"):(sys/"devices"/place/"device/nvme2").mkdir(parents=True);(sys/"devices"/place/"device/nvme2/transport").write_text("tcp\n")
            (sys/"devices"/places["mmcblk7"]/"device/type").write_text("SD\n");(sys/"devices"/places["nvme0n1"]/"device/transport").write_text("pcie\n")
            devices=normalize_lsblk({"blockdevices":[{"name":name,"kname":name,"path":f"/dev/{name}","type":"disk","maj:min":f"8:{number}","size":1000} for number,name in enumerate(places)]},sys)
        state={"devices":devices,"btrfs":[]}
        self.assertEqual({"sdx":None,"mmcblk7":None,"sdy":None,"nvme0n1":None,**dict.fromkeys(("zd16","nbd0","sdi","sdv","mmcblk0boot0","nvme1n1","nvme2n1"),"DiskInUse")},{item["kernelName"]:why_not_erase(state,item) for item in devices})
        self.assertEqual(["sdx","mmcblk7"],[item["kernelName"] for item in devices if item["pluggedIn"] and item["hardware"]])

    def test_another_system_is_erased_only_on_a_plugged_in_drive(self):
        efi=("a1","a","vfat","part","",{"ptype":"c12a7328-f81f-11d2-ba4b-00a0c93ec93b"})
        held={"bitlocker":[("a1","a","BitLocker","part","",{})],"windows":[efi,("a2","a","ntfs","part","",{})],"linux":[efi,("a2","a","ext4","part","",{})],"other":[efi],
              None:[("a1","a","ntfs","part","",{})]}
        root,part=("a2","a","ext4","part","",{}),lambda kind,fs="":("a1","a",fs,"part","",{"ptype":kind})
        marks=[("linux",[part("21686148-6449-6e6f-744e-656564454649"),root]),("linux",[part("bc13c2ff-59e6-4262-a352-b275fd6f7172"),root]),("linux",[part("8484680c-9521-48c6-9c11-b0720656f69e","ext4")]),
            ("linux",[part("0657fd6d-a4ab-43c4-84e5-0933c84b4f4f"),root]),("linux",[part("","swap"),root]),("other",[part("7c3457ef-0000-11aa-aa11-00306543ecac")]),("other",[part("","apfs")]),("other",[part("21686148-6449-6e6f-744e-656564454649")])]
        old={"windows":[("a1","a","ntfs","part","",{"boot":True})],"linux":[("a1","a","btrfs","part","",{"ptype":"4f68bce3-e8cd-4db1-96e7-fbcaf984b709"})]}
        for system,items in [*held.items(),*old.items(),*marks,("windows",[("a1","a","ntfs","part","",{"ptype":"de94bba4-06d1-4d40-a16a-bfd50179d6ac"})])]:
            with self.subTest(system):
                state=lambda plugged:{"generation":3,"btrfs":[],"devices":[self.drive("a",pluggedIn=plugged),*(self.drive(n,p,f,k,u,**extra) for n,p,f,k,u,extra in items)]}
                self.assertEqual(system,system_on(state(False),state(False)["devices"][0]))
                built_in=self.ask_format(state(False))
                self.assertEqual("DiskHasSystem" if system else None,None if isinstance(built_in,dict) else built_in)
                self.assertIsInstance(self.ask_format(state(True)),dict)
                self.assertEqual([system is None,False],[may_hold_system(state(plugged),state(plugged)["devices"][0]) for plugged in (False,True)])

    def test_only_the_drive_that_was_shown_with_what_it_held_then(self):
        state=self.held("files");shown=content(state,state["devices"][0])
        self.assertIsInstance(self.ask_format(state,seen=shown),dict)
        for key,value in (("uuid","other"),("type","ntfs"),("label","Photos")):
            now=self.held("files");now["devices"][1]["filesystem"][key]=value
            self.assertEqual("DiskChanged",self.ask_format(now,seen=shown),key)
        now=self.held("files",sizeBytes=99);self.assertEqual("DiskChanged",self.ask_format(now,seen=shown))
        self.assertEqual("DiskChanged",self.ask_format(state,seen="missing"))
        opened,closed=self.held("an opened encrypted volume"),self.held("a closed encrypted volume")
        self.assertIsInstance(self.ask_format(closed,seen=content(opened,opened["devices"][0])),dict,"closing it first is part of the work")

    def test_the_worker_looks_again_before_the_first_write(self):
        from appmage_disk_server import worker_handlers as worker
        def work(state,shown,claim=None,number=(8,16),sequence=("77","77")):
            ran=[];record={"metadata":{"deviceId":"a","deviceMajorMinor":"8:16","deviceContent":shown,"filesystem":"ext4","label":"Data"}}
            with tempfile.TemporaryDirectory() as directory:
                image=pathlib.Path(directory)/"77";image.write_bytes(b"x"*4096);held=os.open(image,os.O_RDONLY);real=os.open
                media=Mock(hold=Mock(return_value=held),node=Mock(return_value=str(image)),sequence=Mock(side_effect=sequence))
                def run(arguments,*_rest,**_named):
                    os.lseek(held,0,os.SEEK_CUR)  # still open while the programs work
                    self.assertEqual(str(image),arguments[-1]);ran.append(arguments[0]);return True
                with patch.object(worker,"Disks",return_value=media),patch.object(worker,"_resolve",return_value=(state["devices"][0],pathlib.Path("/dev/a"))),patch.object(worker,"_inventory",return_value=state["devices"]),\
                     patch.object(worker,"read_members",side_effect=lambda devices,_media:devices),patch.object(worker,"btrfs_inventory",return_value=[]),patch.object(worker,"_run",side_effect=run),\
                     patch.object(worker.os,"fstat",return_value=Mock(st_rdev=os.makedev(*number))),patch.object(worker.os,"open",side_effect=claim or real):
                    try:worker.format_device(record,Mock(),Mock())
                    except RuntimeError as error:return ran,str(error)
                    finally:
                        with self.assertRaises(OSError):os.lseek(held,0,os.SEEK_CUR)  # closed at the end, whatever happened
            return ran,None
        free=self.held("files");shown=content(free,free["devices"][0])
        self.assertEqual((["wipefs","mkfs.ext4"],None),work(free,shown))
        self.assertEqual(([],"disk-in-use"),work(free,shown,OSError(16,"busy")),"the kernel says it has an owner")
        self.assertEqual(([],"disk-content-changed"),work(free,"what was shown before"))
        self.assertEqual(([],"disk-identity-changed"),work(free,shown,number=(8,32)),"the name went to another drive")
        self.assertEqual(([],"disk-identity-changed"),work(free,shown,sequence=("78","78")),"the file by number is of another drive")
        self.assertEqual(([],"disk-identity-changed"),work(free,shown,sequence=("76","77")),"another card since the reader was opened")
        self.assertEqual(([],"disk-identity-changed"),work(free,shown,sequence=("77","78")),"another card since it was looked at")
        for case,(_items,reason) in self.CASES.items():
            if reason:
                state=self.held(case)
                with self.subTest(case):self.assertEqual(([],"disk-in-use"),work(state,content(state,state["devices"][0])))

    def test_a_partition_is_never_erased_alone(self):
        # The system on a plugged-in drive: only the whole drive shows it.
        state={"generation":3,"btrfs":[],"devices":[self.drive("a",pluggedIn=True),self.drive("a1","a","ext4","part",mountpoints=["/"]),self.drive("a2","a","ext4","part")]}
        self.assertEqual("DiskInUse",self.ask_format(state,"a2"));self.assertEqual("DiskInUse",self.ask_format(self.held("files"),"a1"))

    def test_a_drive_and_its_partitions_have_their_own_identities(self):
        # A made-up listing: lsblk gives a partition the WWN and serial number of its drive; two cheap sticks share one.
        disk=lambda name,number,count,**same:{"name":name,"kname":name,"path":f"/dev/{name}","type":"disk","maj:min":f"8:{number}","size":1000,**same,
            "children":[{"name":f"{name}{part}","kname":f"{name}{part}","path":f"/dev/{name}{part}","type":"part","maj:min":f"8:{number+part}","size":400,"fstype":"ext4","uuid":"SAME",**same} for part in range(1,count+1)]}
        with tempfile.TemporaryDirectory() as directory:
            devices=normalize_lsblk({"blockdevices":[disk("sda",0,2,wwn="0x5000000000000001",serial="MADE-UP-1"),disk("sdb",16,1,serial="0123456789"),disk("sdc",32,1,serial="0123456789")]},pathlib.Path(directory))
        self.assertEqual(len(devices),len({item["deviceId"] for item in devices}));self.assertEqual("wwn:0x5000000000000001",devices[0]["deviceId"])
        state={"devices":devices,"generation":3}
        for item in devices:self.assertIs(item,DiskOperations._device(state,item["deviceId"]))

    def test_one_drive_over_two_paths_is_never_erased(self):
        # Made-up listings: the same WWN twice may be one drive; the same serial number twice is common on cheap sticks.
        def listing(**same):
            disk=lambda name,number:{"name":name,"kname":name,"path":f"/dev/{name}","type":"disk","maj:min":f"8:{number}","size":1000,**same}
            with tempfile.TemporaryDirectory() as directory:devices=normalize_lsblk({"blockdevices":[disk("sda",0),disk("sdb",16)]},pathlib.Path(directory))
            for item in devices:item["hardware"]=True
            return {"generation":3,"devices":devices,"btrfs":[]}
        for item in (twice:=listing(wwn="0x5000000000000001",serial="MADE-UP-1"))["devices"]:
            self.assertEqual("DiskInGroup",why_not_erase(twice,item))
            with self.assertRaises(Exception) as raised:DiskOperations._may_join(twice,item)
            self.assertTrue(raised.exception.get_dbus_name().endswith(".DiskInGroup"),"and it joins no pool")
        for item in (sticks:=listing(serial="0123456789"))["devices"]:self.assertIsNone(why_not_erase(sticks,item))

    def test_a_drive_that_never_answers_holds_nobody_up(self):
        import threading,time
        end=threading.Event();asked=[]
        def alone(name,_kind):
            asked.append(name)
            if name=="dying":end.wait(20)
        media=Mock(assert_alone=Mock(side_effect=alone))
        try:
            for _again in range(2):
                devices=[self.drive("dying",None,"btrfs"),self.drive("well",None,"ext4")];start=time.monotonic()
                read_members(devices,media,seconds=0.3)
                self.assertLess(time.monotonic()-start,5);self.assertEqual([False,True],[item["alone"] for item in devices])
            self.assertEqual(1,asked.count("dying"),"asked again while the first question waits")
        finally:end.set()
        time.sleep(0.1);self.assertFalse(devices[0]["alone"],"a late answer changes nothing")

    def test_a_unit_that_opens_drives_may_open_them(self):
        # ProtectClock= adds a device rule, and with one rule systemd closes every device that has none.
        units=sorted((ROOT/"mkosi.extra/usr/lib/systemd/system").glob("*.service"));closed=[]
        for unit in units:
            lines=unit.read_text().splitlines()
            if "PrivateDevices=no" in lines and "ProtectClock=yes" in lines and not any(line.startswith("DeviceAllow=") for line in lines):closed.append(unit.name)
        self.assertEqual([],closed)
        job=(ROOT/"mkosi.extra/usr/lib/systemd/system/appmage-disk-job@.service").read_text().splitlines()
        self.assertIn("DeviceAllow=block-* rw",job);self.assertIn("DeviceAllow=/dev/btrfs-control rw",job)

    def test_the_file_system_itself_says_whether_it_has_partners(self):
        def block(drives):
            data=bytearray(0x100);data[0x40:0x48]=b"_BHRfS_M";data[0x88]=drives;return bytes(0x10000)+bytes(data)
        with tempfile.TemporaryDirectory() as directory:
            files={name:pathlib.Path(directory)/name for name in ("one","two","empty")}
            files["one"].write_bytes(block(1));files["two"].write_bytes(block(2));files["empty"].write_bytes(b"")
            media=Disks();devices=[self.drive(name,None,"btrfs") for name in (*files,"gone")]+[self.drive("fat",None,"vfat")]
            def node(name):
                if name not in files:raise Refused("GONE")
                return str(files[name])
            with patch.object(media,"node",side_effect=node):read_members(devices,media)
        self.assertEqual({"one":True,"two":False,"empty":False,"gone":False,"fat":True},{item["kernelName"]:item["alone"] for item in devices})
        unread=normalize_lsblk({"blockdevices":[{"name":"sdz","kname":"sdz","path":"/dev/sdz","type":"disk","fstype":"btrfs","size":1000}]})
        self.assertFalse(unread[0]["alone"],"not asked is a no")

    @staticmethod
    def pool_state(crypt=False):
        def device(name,parent=None,mounts=(),fs="",kind="disk",removable=False,number=0):
            return {"deviceId":name,"kernelName":name,"parentKernelName":parent,"mountpoints":list(mounts),"readOnly":False,"majorMinor":f"8:{number}","swap":False,"filesystem":{"type":fs,"uuid":""},"partition":{"type":"","boot":False},"twice":False,"alone":True,"pluggedIn":False,"hardware":True,"type":kind,"sizeBytes":100}
        devices=[device("vda"),device("vda3","vda",() if crypt else ("/var",),"crypto_LUKS" if crypt else "btrfs","part",number=3),
                 device("vdb",number=16),device("vdc",fs="ext4",number=32),device("vdd",number=48),device("vdd1","vdd",fs="ntfs",kind="part",number=49),
                 device("vde",number=64),device("vde1","vde",("/run/media/x",),"vfat","part",number=65),device("vdf",fs="btrfs",number=80)]
        if crypt:devices.append(device("dm-0","vda3",("/var",),"btrfs","crypt",number=99))
        member="dm-0" if crypt else "vda3";major="8:99" if crypt else "8:3"
        # The plugged-in drive's file system sorts first.
        return {"generation":3,"devices":devices,"btrfs":[{"kernelDevices":[{"kernelName":"vdf","majorMinor":"8:80"}],"deviceHealth":[{"deviceNumber":1},{"deviceNumber":7}]},
                {"kernelDevices":[{"kernelName":member,"majorMinor":major}],"deviceHealth":[{"deviceNumber":1},{"deviceNumber":2},{"deviceNumber":3,"missing":True}]}]}

    def ask(self,state,**payload):
        ops=DiskOperations(Mock(),runner=Mock());ops._state=state
        with patch.object(ops,"_start",side_effect=lambda kind,_owner,_title,_message,metadata:metadata):
            return ops.btrfs(json.dumps({"inventoryGeneration":3,"confirm":True,**payload}),":1.5")

    def refusal(self,state,**payload):
        with self.assertRaises(Exception) as raised:self.ask(state,**payload)
        return raised.exception.get_dbus_name().rsplit(".",1)[-1]

    def test_only_a_blank_drive_joins_the_pool_and_none_is_ever_erased_for_it(self):
        state=self.pool_state()
        self.assertEqual("vdb",self.ask(state,action="add",deviceId="vdb")["deviceId"])
        for used in ("vdc","vdd"):self.assertEqual("DiskNotEmpty",self.refusal(state,action="add",deviceId=used))
        for busy in ("vda","vde","vdf"):self.assertEqual("DiskInUse",self.refusal(state,action="add",deviceId=busy))
        self.assertEqual("InvalidArgument",self.refusal(state,action="add",deviceId="vdb",erase=True))
        self.assertEqual("DiskChanged",self.refusal({**state,"generation":4},action="add",deviceId="vdb"))

    def test_an_encrypted_computer_takes_no_drive_that_is_not_encrypted(self):
        self.assertEqual("DiskNotEncrypted",self.refusal(self.pool_state(crypt=True),action="add",deviceId="vdb"))

    def test_pool_work_is_for_the_pool_of_var_and_grow_means_every_drive_of_it(self):
        state=self.pool_state()
        self.assertEqual([1,2],self.ask(state,action="grow")["deviceNumbers"])
        self.assertEqual([2],self.ask(state,action="grow",deviceNumber=2)["deviceNumbers"])
        self.assertEqual("InvalidArgument",self.refusal(state,action="grow",deviceNumber=7))
        self.assertEqual("InvalidArgument",self.refusal(state,action="remove",deviceId="vdf"))
        state["btrfs"].pop();self.assertEqual("NoStoragePool",self.refusal(state,action="scrub"))

    def test_the_worker_never_erases_a_drive_for_the_pool_and_grows_every_drive(self):
        from appmage_disk_server import worker_handlers as worker
        ran=[];device={"mountpoints":[],"readOnly":False,"filesystem":{"type":"ext4"}}
        with patch.object(worker,"_free_to_write",return_value=contextlib.nullcontext((device,"/dev/vdc"))),patch.object(worker,"_run",side_effect=lambda arguments,*_rest,**_named:ran.append(arguments) or True):
            with self.assertRaisesRegex(RuntimeError,"preflight"):worker.btrfs_add({"metadata":{}},Mock(),Mock())
            self.assertEqual([],ran)
            device["filesystem"]["type"]="";self.assertTrue(worker.btrfs_add({"metadata":{}},Mock(),Mock()))
            self.assertEqual([["btrfs","device","add","--nodiscard","/dev/vdc","/var"]],ran)
            ran.clear();self.assertTrue(worker.btrfs_grow({"metadata":{"deviceNumbers":[1,2]}},Mock(),Mock()))
            self.assertEqual(["1:max","2:max"],[arguments[3] for arguments in ran])

    @patch("appmage_dbus_server.disks.filesystem_usage",return_value={"path":"/var"})
    def test_refresh_uses_fixed_lsblk_argv(self,_usage):
        completed=Mock(returncode=0,stdout=json.dumps({"blockdevices":[]}))
        runner=Mock(return_value=completed);ops=DiskOperations(Mock(),runner=runner)
        state=ops.refresh();self.assertEqual(1,state["generation"])
        self.assertIn(["lsblk","--json","--bytes","--output",LSBLK_FIELDS],[call.args[0] for call in runner.call_args_list])

if __name__=="__main__":unittest.main()
