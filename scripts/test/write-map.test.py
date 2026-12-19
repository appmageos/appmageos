"""Parser of write-map-guest.py, on lines as the kernel prints them."""
import importlib.util, pathlib, unittest
SPEC = importlib.util.spec_from_file_location("write_map", pathlib.Path(__file__).parents[1] / "perf/write-map-guest.py")
write_map = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(write_map)
ADD = "  kworker/u8:2-77  [001] .....  {ts}: btrfs_ordered_extent_add: 1-2-3: root={root} ino=9 file_offset=0 start=1 len=8192 disk_len={disk} truncated_len=18446744073709551615 bytes_left=8192 flags={flags} compress_type=0 refs=2"


class WriteMap(unittest.TestCase):
    def setUp(self):
        self.map = write_map.Map("8,0")

    def test_new_space_in_place_and_compressed_are_told_apart(self):
        for flags, disk in (("REGULAR", 8192), ("REGULAR|COMPRESSED", 4096), ("NOCOW", 8192), ("PREALLOC|DIRECT", 8192)):
            self.map.feed(ADD.format(ts="10.5", root="259(-)", disk=disk, flags=flags))
        entry = self.map.files[(259, 9)]
        self.assertEqual((entry["newSpace"], entry["inPlace"], entry["compressed"], entry["writes"]), (12288, 16384, 4096, 4))

    def test_the_fsync_wait_belongs_to_its_file_and_program(self):
        self.map.feed(" Web Content-T-12 [000] ..... 10.000000: btrfs_sync_file_enter: 1-2: root=5(FS_TREE) ino=9 type=REG parent=4 datasync=1")
        self.map.feed(" other-13 [000] ..... 10.100000: btrfs_sync_file_exit: 1-2: ret=0")
        self.map.feed(" Web Content-T-12 [000] ..... 12.500000: btrfs_sync_file_exit: 1-2: ret=0")
        entry = self.map.files[(5, 9)]
        self.assertEqual((entry["fsyncs"], round(entry["fsyncMaxMs"]), list(entry["by"])), (1, 2500, ["Web Content-T"]))

    def test_disk_and_metadata_writes_of_this_disk_only(self):
        for text in ("8,0 WSM 16384 () 1 + 32 none,0,0 [x]", "8,0 W 4096 () 1 + 8 none,0,0 [x]", "8,0 RM 4096 () 1 + 8 none,0,0 [x]", "8,16 WM 4096 () 1 + 8 none,0,0 [x]"):
            self.map.feed(f" x-1 [000] ..... 1.000000: block_rq_issue: {text}")
        self.assertEqual((self.map.disk, self.map.metadata), (20480, 16384))

    def test_dropped_events_are_counted(self):
        self.map.feed("CPU:1 [LOST 42 EVENTS]")
        self.assertEqual(self.map.lost, 42)


if __name__ == "__main__":
    unittest.main()
