import importlib.util,json,pathlib,sys,tempfile,unittest
from unittest.mock import Mock,patch

ROOT=pathlib.Path(__file__).resolve().parents[2]
LIB=ROOT/"mkosi.extra/usr/lib/appmage"
sys.path.insert(0,str(LIB))
from appmage_dbus_server.disks import DiskOperations,LSBLK_FIELDS,btrfs_inventory,normalize_lsblk,normalize_smart,parse_diskstats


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
        self.assertEqual("filesystem:FS-ID",devices[1]["deviceId"])
        self.assertEqual("sda",devices[1]["parentKernelName"])

    def test_malformed_paths_mounts_and_sizes_are_bounded(self):
        devices=normalize_lsblk({"blockdevices":[{"path":"relative","name":"bad"},{"path":"/dev/sdb","name":"sdb","kname":"sdb","size":-1,"mountpoints":["relative","/media/test"]}]})
        self.assertEqual(1,len(devices));self.assertEqual(0,devices[0]["sizeBytes"])
        self.assertEqual(["/media/test"],devices[0]["mountpoints"])

    def test_system_disk_is_protected_through_descendants(self):
        state={"devices":[{"kernelName":"vda","parentKernelName":None,"mountpoints":[]},{"kernelName":"vda2","parentKernelName":"vda","mountpoints":["/"]}]}
        self.assertTrue(DiskOperations._protected(state,state["devices"][0]))

    @patch("appmage_dbus_server.disks.filesystem_usage",return_value={"path":"/var"})
    def test_refresh_uses_fixed_lsblk_argv(self,_usage):
        completed=Mock(returncode=0,stdout=json.dumps({"blockdevices":[]}))
        runner=Mock(return_value=completed);ops=DiskOperations(Mock(),runner=runner)
        state=ops.refresh();self.assertEqual(1,state["generation"])
        self.assertIn(["lsblk","--json","--bytes","--output",LSBLK_FIELDS],[call.args[0] for call in runner.call_args_list])

if __name__=="__main__":unittest.main()
