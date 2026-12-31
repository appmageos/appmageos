"""Our signed text of an account record is systemd's own (user-home-persistence.md "Signed account records")."""
import ctypes
import itertools
import json
import os
import pathlib
import random
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import homed_record, users  # noqa: E402

GROUPS = ["render", "users", "audio", "video", "kvm", "wheel", "incus-admin"]


def systemd_json():
    """libsystemd with the JSON calls (257 or newer): the image's own next to the sources, else this computer's."""
    for name in (str(ROOT / "mkosi.tools/usr/lib/libsystemd.so.0"), "libsystemd.so.0"):
        try:
            library = ctypes.CDLL(name)
        except OSError:
            continue
        if hasattr(library, "sd_json_variant_normalize"):
            return library
    return None


def systemd_form(library, text):
    """TEXT as homed signs it: parsed, copied into a new object, normalized, formatted."""
    parsed, copy, out = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_char_p()
    if library.sd_json_parse(text, 0, ctypes.byref(parsed), None, None) < 0:
        raise ValueError("not parsed")
    count = library.sd_json_variant_elements(parsed)
    library.sd_json_variant_by_index.restype = ctypes.c_void_p
    items = (ctypes.c_void_p * count)(*[library.sd_json_variant_by_index(parsed, ctypes.c_size_t(i)) for i in range(count)])
    if library.sd_json_variant_new_object(ctypes.byref(copy), items, ctypes.c_size_t(count)) < 0:
        raise ValueError("not copied")
    if library.sd_json_variant_normalize(ctypes.byref(copy)) < 0:
        raise ValueError("not normalized")
    if library.sd_json_variant_format(copy, 0, ctypes.byref(out)) < 0:
        raise ValueError("not formatted")
    return out.value


class HomedRecordTests(unittest.TestCase):
    def test_a_list_is_signed_sorted_in_pairs(self):
        # Measured with systemd-homed 262: it refused these records when their list was signed as written.
        self.assertEqual(["audio", "video", "kvm", "wheel", "render", "users", "incus-admin"],
                         homed_record.normal_form(GROUPS))
        # And accepted these.
        for groups in (["input", *GROUPS], GROUPS[1:], GROUPS[:3], sorted(GROUPS)):
            self.assertEqual(sorted(groups), sorted(homed_record.normal_form(groups)))
        self.assertEqual(GROUPS[1:], homed_record.normal_form(GROUPS[1:]))
        self.assertEqual(GROUPS[:3], homed_record.normal_form(GROUPS[:3]))

    def test_the_text_is_the_one_the_real_systemd_library_makes(self):
        library = systemd_json()
        if library is None:
            self.assertFalse(os.environ.get("APPMAGE_RELEASE_TESTS"), "a release needs this comparison")
            self.skipTest("needs libsystemd 257 or newer")
        lists = [GROUPS[:i] + GROUPS[i + 1:] for i in range(len(GROUPS))] + [GROUPS[:n] for n in range(len(GROUPS) + 1)]
        lists += [list(order) for order in itertools.permutations(["a", "b", "c", "d"])]
        shuffle = random.Random(31)
        lists += [shuffle.sample([*GROUPS, "input", "family", "Zoë", "திரு"], 9) for _ in range(200)]
        for groups in lists:
            record = {"userName": "alice", "uid": 1000, "memberOf": groups, "realName": "கார்த்திக் \"Å\"\t\\/\u0001",
                      "privileged": {"hashedPassword": ["$6$x", "$6$b", "$6$a", "$6$0"]}, "enforcePasswordPolicy": False,
                      "perMachine": [{"matchMachineId": "m", "storage": "directory"}], "lastChangeUSec": 1798070826914442}
            self.assertEqual(systemd_form(library, json.dumps(record).encode()), homed_record.canonical(record), groups)

    def test_a_signed_record_is_written_in_the_signed_form(self):
        with tempfile.TemporaryDirectory() as folder:
            private, public = pathlib.Path(folder) / "local.private", pathlib.Path(folder) / "local.public"
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private)], check=True)
            subprocess.run(["openssl", "pkey", "-in", str(private), "-pubout", "-out", str(public)], check=True)
            record = homed_record.signed({"userName": "a", "memberOf": GROUPS, "binding": {"m": {"uid": 1000}}}, private, public)
            self.assertTrue(homed_record.verify(homed_record.canonical(record), record["signature"][0]["data"], public))
            # Also right for a homed that would not sort lists.
            plain = json.dumps({k: v for k, v in record.items() if k not in homed_record.UNSIGNED},
                               sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
            self.assertTrue(homed_record.verify(plain, record["signature"][0]["data"], public))
            self.assertEqual({"m": {"uid": 1000}}, record["binding"])


class ChangedInSettingsTests(unittest.TestCase):
    """UserOperations.update_record: name, shell, groups and an administrator's password reset."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state, self.homes = pathlib.Path(temp.name) / "state", pathlib.Path(temp.name) / "home"
        self.state.mkdir()
        self.inside = self.homes / "asha.homedir/.identity"
        self.inside.parent.mkdir(parents=True)
        self.private, self.public = self.state / "local.private", self.state / "local.public"
        subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(self.private)], check=True)
        subprocess.run(["openssl", "pkey", "-in", str(self.private), "-pubout", "-out", str(self.public)], check=True)
        self.record = {"userName": "asha", "uid": 1000, "realName": "ஆஷா", "memberOf": GROUPS}
        self.host = self.state / "asha.identity"
        self.host.write_text(json.dumps({**self.record, "binding": {"m": {"uid": 1000}}}))
        self.inside.write_text("{}" + " " * 4000)
        self.commands, real = [], subprocess.run

        def run(args, **options):
            if args[0] == "openssl":
                return real(args, **options)
            self.commands.append(args[0])
            if args[0] == "systemctl":
                self.homed = json.loads(self.host.read_text())
        self.homed = {**self.record, "lastChangeUSec": 1}
        self.enterContext(mock.patch.object(users.owner_identity, "homed_record", side_effect=lambda _name: self.homed))
        self.enterContext(mock.patch.multiple(users, HOME_STATE=str(self.state), HOMES=str(self.homes)))
        self.enterContext(mock.patch.object(users.subprocess, "run", run))
        self.ops = users.UserOperations.__new__(users.UserOperations)

    def test_both_records_are_signed_the_way_homed_reads_them(self):
        self.ops.update_record("asha", self.record)
        host, inside = json.loads(self.host.read_text()), json.loads(self.inside.read_text())
        self.assertEqual({"m": {"uid": 1000}}, host.pop("binding"))
        self.assertEqual(host, inside)
        self.assertEqual("ஆஷா", host["realName"])
        library = systemd_json()
        text = homed_record.canonical(host)
        if library is not None:
            text = systemd_form(library, json.dumps({k: v for k, v in host.items() if k != "signature"}).encode())
        self.assertTrue(homed_record.verify(text, host["signature"][0]["data"], self.public))

    def test_only_a_new_password_is_dated_and_forgets_the_wrong_ones(self):
        record = {**self.record, "privileged": {"hashedPassword": ["$y$old"]}, "lastPasswordChangeUSec": 5}
        self.ops.update_record("asha", record)
        self.assertEqual((5, ["systemctl"]), (json.loads(self.host.read_text())["lastPasswordChangeUSec"], self.commands))
        self.ops.update_record("asha", record, new_password=True)
        self.assertGreater(json.loads(self.host.read_text())["lastPasswordChangeUSec"], 5)
        self.assertEqual(["systemctl", "systemctl", "faillock"], self.commands)

    def test_nothing_after_the_written_record_makes_the_change_a_failure(self):
        real = users.subprocess.run

        def run(args, **options):
            done = real(args, **options)
            if args[0] == "systemctl":
                raise OSError("no more processes")
            return done
        with mock.patch.object(users.subprocess, "run", run), self.assertLogs(users.LOG, "WARNING"):
            self.ops.update_record("asha", self.record)

    def test_the_change_ends_only_when_homed_shows_it(self):
        answers = [users.owner_identity.IdentityUnavailable("starting"), {**self.record, "lastChangeUSec": 1}]

        def homed(_name):
            if not answers:
                return self.homed
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        with mock.patch.object(users.owner_identity, "homed_record", side_effect=homed), mock.patch.object(users.time, "sleep"):
            self.ops.update_record("asha", self.record)
        self.assertEqual([], answers)

    def test_a_newer_change_of_the_person_ends_the_wait_too(self):
        with mock.patch.object(users.owner_identity, "homed_record", return_value={"lastChangeUSec": 1 << 60}) as homed:
            self.ops.update_record("asha", self.record)
        homed.assert_called_once()

    def test_a_change_homed_never_shows_is_not_called_done(self):
        old = {**self.record, "lastChangeUSec": 1}
        with mock.patch.object(users.owner_identity, "homed_record", return_value=old), mock.patch.object(users.time, "sleep"), \
                mock.patch.object(users.time, "monotonic", side_effect=iter(range(0, 1000, 10))):
            with self.assertRaisesRegex(Exception, "not confirmed"):
                self.ops.update_record("asha", self.record)

    def test_a_record_that_cannot_be_read_stops_the_change(self):
        self.host.write_text("{ broken")
        with self.assertRaises(ValueError):
            self.ops.update_record("asha", self.record)
        self.assertEqual("{ broken", self.host.read_text())

    def test_the_record_in_the_home_folder_is_never_written_through_a_link(self):
        other = self.state / "other"
        for place in (lambda: self.inside.symlink_to(other), lambda: os.link(other, self.inside)):
            other.write_text("mine")
            self.inside.unlink()
            place()
            with self.assertLogs(users.LOG, "WARNING"):
                self.ops.update_record("asha", self.record)
            self.assertEqual("mine", other.read_text())
            self.assertTrue(json.loads(self.host.read_text())["signature"])


if __name__ == "__main__":
    unittest.main()
