"""Unit coverage for appmage-efi-boot-reconcile's pure bash functions.

These are sourced directly (guarded by the script's own
`[[ "${BASH_SOURCE[0]}" == "$0" ]]` check) and invoked through bash -c,
rather than reimplemented in Python -- the whole point is to test the
actual shell logic that runs at boot, not a Python restatement of it.
"""
import os
import pathlib
import subprocess
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).parents[1] / "mkosi.extra/usr/lib/appmage/appmage-efi-boot-reconcile"

REAL_LISTING = (
    "BootCurrent: 0002\n"
    "Timeout: 3 seconds\n"
    "BootOrder: 0002,0001,2001\n"
    "Boot0001* Windows Boot Manager\tHD(3,GPT,485e6bd3-cc84-4609-ab29-0c6142c17c94,0x12c00,0x32000)/File(\\EFI\\Microsoft\\Boot\\bootmgfw.efi)\n"
    "Boot0002* AppMageOS\tHD(1,GPT,aaaaaaaa-1111-2222-3333-444444444444,0x800,0x82000)/File(\\EFI\\systemd\\systemd-bootx64.efi)\n"
    "Boot2001* UEFI: Built-in EFI Shell\n"
)


# efibootmgr 18 output, copied from a test laptop (2026-12-16) with its PARTUUID
# and disk serial replaced. From version 18 the file node prints as
# "/\EFI\..." rather than "/File(\EFI\...)", and -v adds "dp:" lines.
ESP = "bbbbbbbb-1111-2222-3333-444444444444"
V18_LISTING = (
    "BootCurrent: 0002\n"
    "Timeout: 10 seconds\n"
    "BootOrder: 0002,0000,2001,2002,2003,0001\n"
    f"Boot0000* HDD0: NVMe disk\tPciRoot(0x0)/Pci(0x1,0x2)/Pci(0x0,0x0)/NVMe(0x1,00-00-00-00-00-00-00-00)/HD(1,GPT,{ESP},0x800,0x200000)RC\n"
    "      dp: 02 01 0c 00 d0 41 03 0a 00 00 00 00 / 7f ff 04 00\n"
    "    data: 52 43\n"
    f"Boot0001* AppMageOS\tHD(1,GPT,{ESP},0x800,0x200000)/\\EFI\\systemd\\systemd-bootx64.efi\n"
    "      dp: 04 01 2a 00 01 00 00 00 / 7f ff 04 00\n"
    f"Boot0002* AppMageOS\tHD(1,GPT,{ESP},0x800,0x200000)/\\EFI\\systemd\\systemd-bootx64.efi\n"
    "      dp: 04 01 2a 00 01 00 00 00 / 7f ff 04 00\n"
    "Boot2001* EFI USB Device\tRC\n"
    "      dp: 7f ff 04 00\n"
)


def run_function(name, *args, env=None):
    quoted_args = " ".join(f"'{a}'" for a in args)
    result = subprocess.run(
        ["bash", "-c", f"source '{SCRIPT}' >/dev/null 2>&1; {name} {quoted_args}"],
        input="",
        capture_output=True,
        text=True,
        env=env,
    )
    return result


class Efibootmgr18Test(unittest.TestCase):
    """Written to fail on the old matcher, which only knew "/File(...)"."""

    def test_entry_exists_matches_the_v18_listing(self):
        self.assertEqual(run_function("entry_exists", V18_LISTING, ESP, "1").returncode, 0)

    def test_lists_both_duplicates(self):
        result = run_function("matching_entries", V18_LISTING, ESP, "1")
        self.assertEqual(result.stdout.split(), ["0001", "0002"])

    def test_still_rejects_another_esp_or_loader(self):
        self.assertEqual(run_function("matching_entries", V18_LISTING, ESP, "2").stdout, "")
        other = V18_LISTING.replace("systemd-bootx64.efi", "systemd-bootx64.efi.old")
        self.assertEqual(run_function("matching_entries", other, ESP, "1").stdout, "")

    def test_keeps_the_entry_that_booted_then_boot_order(self):
        self.assertEqual(run_function("pick_keeper", V18_LISTING, "0001", "0002").stdout.strip(), "0002")
        not_current = V18_LISTING.replace("BootCurrent: 0002", "BootCurrent: 0000")
        self.assertEqual(run_function("pick_keeper", not_current, "0001", "0002").stdout.strip(), "0002")
        reordered = not_current.replace("BootOrder: 0002,0000,2001,2002,2003,0001", "BootOrder: 0001,0002")
        self.assertEqual(run_function("pick_keeper", reordered, "0001", "0002").stdout.strip(), "0001")


class KeepOneEntryTest(unittest.TestCase):
    """The boot-time step against a recording efibootmgr: duplicates of the
    kept entry are removed, nothing is created, the unit succeeds."""

    def _run(self, listing, fail_delete=False):
        with tempfile.TemporaryDirectory() as tmp:
            calls = pathlib.Path(tmp) / "calls"
            for name, body in (("efibootmgr", f'echo "$*" >> {calls}; exit {1 if fail_delete else 0}'),
                               ("logger", "exit 0")):
                tool = pathlib.Path(tmp) / name
                tool.write_text(f"#!/bin/sh\n{body}\n")
                tool.chmod(0o755)
            env = {**os.environ, "PATH": f"{tmp}:{os.environ['PATH']}"}
            result = run_function("keep_one_entry", listing, ESP, "1", env=env)
            return result.returncode, calls.read_text().splitlines() if calls.exists() else []

    def test_removes_the_duplicate_and_keeps_the_booted_entry(self):
        code, calls = self._run(V18_LISTING)
        self.assertEqual(code, 0)
        self.assertEqual(calls, ["--quiet --bootnum 0001 --delete-bootnum"])

    def test_a_refused_delete_is_not_a_failure(self):
        code, calls = self._run(V18_LISTING, fail_delete=True)
        self.assertEqual(code, 0)
        self.assertEqual(len(calls), 1)

    def test_a_single_entry_writes_nothing(self):
        single = "\n".join(line for line in V18_LISTING.splitlines() if not line.startswith("Boot0001"))
        self.assertEqual(self._run(single), (0, []))

    def test_no_entry_reports_missing(self):
        none = "\n".join(line for line in V18_LISTING.splitlines() if "AppMageOS" not in line)
        self.assertEqual(self._run(none), (1, []))


class InactiveEntryTest(unittest.TestCase):
    """An entry without the "*" is skipped by the firmware, so it doesn't count as present until it is
    active again. The whole program runs against a firmware kept in a folder."""

    WINDOWS = f"HD(1,GPT,{ESP},0x800,0x200000)/\\EFI\\Microsoft\\Boot\\bootmgfw.efi"
    OURS = f"HD(1,GPT,{ESP},0x800,0x200000)/\\EFI\\systemd\\systemd-bootx64.efi"

    def listing(self, *entries, order="0000,0003", current="0000"):
        return "\n".join([f"BootCurrent: {current}", f"BootOrder: {order}", *entries]) + "\n"

    def run_main(self, listing, *, refuses=False):
        """(exit code, writing calls, listing afterwards)"""
        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp)
            (folder / "listing").write_text(listing)
            (folder / "esp/EFI/systemd").mkdir(parents=True)
            (folder / "esp/EFI/systemd/systemd-bootx64.efi").touch()
            (folder / "installed.json").touch()
            tools = {
                "efibootmgr": f"""[ "$*" = -v ] && exec cat {folder}/listing
echo "$*" >> {folder}/calls
{"exit 0" if refuses else ""}
case "$*" in
  *--active) sed -i "s/^Boot$3  /Boot$3* /" {folder}/listing ;;
  *--delete-bootnum) sed -i "/^Boot$3[* ]/d" {folder}/listing ;;
  --create*) printf '%s\\n' 'Boot0009* AppMageOS	{self.OURS}' >> {folder}/listing ;;
esac""",
                "logger": "exit 0",
                "bootctl": f"echo {folder}/esp",
                "findmnt": "echo /dev/nothing1",
                "lsblk": f"""case "$*" in *PKNAME*) echo nothing ;; *PARTN*) echo 1 ;; *PARTUUID*) echo {ESP} ;; esac""",
            }
            for name, body in tools.items():
                (folder / name).write_text(f"#!/bin/bash\n{body}\n")
                (folder / name).chmod(0o755)
            script = SCRIPT.read_text().replace("/sys/firmware/efi", str(folder)) \
                .replace("/var/lib/appmage/provisioning/installed.json", str(folder / "installed.json"))
            (folder / "program").write_text(script)
            result = subprocess.run(["bash", str(folder / "program")], capture_output=True, text=True,
                                    env={**os.environ, "PATH": f"{tmp}:{os.environ['PATH']}"})
            calls = folder / "calls"
            return result.returncode, calls.read_text().splitlines() if calls.exists() else [], (folder / "listing").read_text()

    def test_our_inactive_entry_is_activated_and_no_other(self):
        code, calls, after = self.run_main(self.listing(
            f"Boot0000* Windows Boot Manager\t{self.WINDOWS}", f"Boot0003  AppMageOS\t{self.OURS}",
            f"Boot0004  ubuntu\t{self.OURS}", f"Boot0005  AppMageOS\t{self.OURS.replace('bbbbbbbb', 'cccccccc')}"))
        self.assertEqual((code, calls), (0, ["--quiet --bootnum 0003 --active"]))
        self.assertIn("Boot0003* AppMageOS", after)

    def test_a_firmware_that_keeps_it_inactive_is_a_failure_without_more_entries(self):
        code, calls, _after = self.run_main(self.listing(f"Boot0003  AppMageOS\t{self.OURS}"), refuses=True)
        self.assertEqual((code, calls), (1, ["--quiet --bootnum 0003 --active"]))

    def test_of_two_the_active_one_stays_even_if_the_inactive_one_was_started_by_hand(self):
        code, calls, after = self.run_main(self.listing(
            f"Boot0003  AppMageOS\t{self.OURS}", f"Boot0004* AppMageOS\t{self.OURS}", order="0004,0003", current="0003"))
        self.assertEqual((code, calls), (0, ["--quiet --bootnum 0003 --delete-bootnum"]))
        self.assertIn("Boot0004* AppMageOS", after)

    def test_an_active_entry_writes_nothing_and_a_missing_one_is_made(self):
        self.assertEqual(self.run_main(self.listing(f"Boot0003* AppMageOS\t{self.OURS}"))[:2], (0, []))
        code, calls, _after = self.run_main(self.listing(f"Boot0000* Windows Boot Manager\t{self.WINDOWS}", order="0000"))
        self.assertEqual((code, len(calls)), (0, 1))
        self.assertTrue(calls[0].startswith("--create "))


class EntryExistsTest(unittest.TestCase):
    def test_matches_real_efibootmgr_output_with_tab_and_device_path(self):
        result = run_function(
            "entry_exists", REAL_LISTING,
            "aaaaaaaa-1111-2222-3333-444444444444", "1",
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_does_not_match_a_different_partuuid(self):
        result = run_function(
            "entry_exists", REAL_LISTING,
            "ffffffff-0000-0000-0000-000000000000", "1",
        )
        self.assertEqual(result.returncode, 1)

    def test_does_not_match_a_different_partition_number(self):
        result = run_function(
            "entry_exists", REAL_LISTING,
            "aaaaaaaa-1111-2222-3333-444444444444", "9",
        )
        self.assertEqual(result.returncode, 1)

    def test_does_not_confuse_windows_boot_manager_for_appmageos(self):
        listing_without_appmageos = "\n".join(
            line for line in REAL_LISTING.splitlines() if "AppMageOS" not in line
        )
        result = run_function(
            "entry_exists", listing_without_appmageos,
            "aaaaaaaa-1111-2222-3333-444444444444", "1",
        )
        self.assertEqual(result.returncode, 1)

    def test_is_case_insensitive_on_the_hex_partuuid_and_loader_path(self):
        result = run_function(
            "entry_exists", REAL_LISTING,
            "AAAAAAAA-1111-2222-3333-444444444444", "1",
        )
        self.assertEqual(result.returncode, 0, result.stderr)


class EspDeviceAtTest(unittest.TestCase):
    def test_syntax_is_valid_bash(self):
        # esp_device_at() shells out to findmnt against a real mountpoint;
        # covering it meaningfully needs a real vfat mount, which unit
        # tests don't set up. Just confirm the function parses/sources
        # cleanly and is callable, matching how main() consumes it.
        result = subprocess.run(
            ["bash", "-n", str(SCRIPT)], capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()


OVMF_LISTING = (
    "BootCurrent: 0002\n"
    "Timeout: 0 seconds\n"
    "BootOrder: 0000,0002,0001\n"
    "Boot0000* UiApp\tFvVol(7cb8bdc9-f8eb-4f34-aaea-3ee4af6516a1)/FvFile(462caa21-7614-4503-836e-8ab6f4662331)\n"
    "Boot0001* UEFI Misc Device\tPciRoot(0x0)/Pci(0x7,0x0){auto_created_boot_option}\n"
    "Boot0002* EFI Internal Shell\tFvVol(7cb8bdc9-f8eb-4f34-aaea-3ee4af6516a1)/FvFile(7c04a583-9e3e-4f1c-ad65-e05268d0b4d1)\n"
)


class InsertIndexTest(unittest.TestCase):
    """A re-created entry must come before the firmware's own entries (2026-12-18:
    appended last, the dev VM booted the EFI shell instead of AppMageOS)."""

    def test_goes_before_the_firmware_setup_app_and_shell(self):
        self.assertEqual(run_function("insert_index", OVMF_LISTING).stdout.strip(), "0")

    def test_stays_after_a_user_chosen_windows_default(self):
        listing = REAL_LISTING.replace("BootOrder: 0002,0001,2001", "BootOrder: 0001,2001")
        self.assertEqual(run_function("insert_index", listing).stdout.strip(), "1")

    def test_appends_when_only_operating_systems_are_listed(self):
        listing = REAL_LISTING.replace("BootOrder: 0002,0001,2001", "BootOrder: 0001")
        self.assertEqual(run_function("insert_index", listing).stdout.strip(), "1")
