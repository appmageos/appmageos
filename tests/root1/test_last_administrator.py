"""This computer always keeps an administrator who can sign in, whoever asks and by whatever way.

The computer of test_account_removal.py: directories, locks and records are real, homed is simulated.
"""
from __future__ import annotations

import importlib
import json
import pathlib
import subprocess
import threading
import time
import types
import unittest
from unittest import mock

import test_account_removal as removal
from test_account_removal import FakeDBusException, account_journal, done, owner_identity, users

ROOT = removal.ROOT
LAST = "org.appmage.Root1.Error.LastAdministrator"
DAY = 86400


def setUpModule():
    removal.setUpModule()


def tearDownModule():
    removal.tearDownModule()


class Administrators(removal.Computer):
    """alice and ben are administrators, dee is not."""

    def setUp(self):
        super().setUp()
        self.shadow = pathlib.Path(self.enterContext(removal.memory_folder())) / "shadow"
        self.shadow.write_text("root:!:1::::::\nlive:!:1::::::\n")
        self.classic, self.pause = [], 0
        for patch in (mock.patch.object(owner_identity, "homed_names", side_effect=self.names, create=True),
                      mock.patch.object(users, "HOME_STATE", str(self.var / "no-keys")),  # homectl update writes the record
                      mock.patch.object(users.pwd, "getpwall", side_effect=lambda: self.classic)):
            self.enterContext(patch)
        if administrators := getattr(users, "administrators", None):
            self.enterContext(mock.patch.object(administrators, "SHADOW", self.shadow))
            self.enterContext(mock.patch.object(administrators.authorization, "is_administrator", return_value=True))
        self.accounts.clear()
        for number, (name, groups) in enumerate((("alice", ["users", "wheel"]), ("ben", ["users", "wheel"]), ("dee", ["users"]))):
            home = self.var / f"home/{name}.homedir"
            if home.exists():
                removal.shutil.rmtree(home)
            self.account(name, self.uid + number).update(memberOf=groups, shell="/bin/bash", privileged={"hashedPassword": ["$y$hash"]})

    def names(self):
        if not self.answers:
            raise owner_identity.IdentityUnavailable("no answer")
        return list(self.accounts)

    def command(self, args, *, input_text=None, timeout=120, check=True):
        if args[:2] == ["homectl", "update"]:
            self.commands.append(list(args))
            self.accounts[args[2]].update(json.loads(input_text))
            return done()
        if args[:2] == ["homectl", "inspect"] and "--export-format=minimal" in args:
            record = {key: value for key, value in self.view(args[2]).items() if key != "status"}
            time.sleep(self.pause)  # a second change reads its record meanwhile, unless it waits
            return done(0, json.dumps(record))
        return super().command(args, input_text=input_text, timeout=timeout, check=check)

    def administrators(self):
        return sorted(name for name, record in self.accounts.items() if "wheel" in record["memberOf"])

    WAYS = {
        "standard user": lambda ops, name: ops.update_privileges(name, {"isAdmin": False}),
        "out of the group": lambda ops, name: ops.update_membership(name, {"group": "wheel", "enabled": False}),
        "removed": lambda ops, name: ops.remove(name, {}),
        "removed and erased": lambda ops, name: ops.remove(name, {"erase": True}),
    }

    def refused(self, way, name="alice", error=LAST):
        before = json.dumps(self.accounts, sort_keys=True)
        with self.assertRaises(FakeDBusException) as caught:
            self.WAYS[way](self.ops, name)
        self.assertEqual(caught.exception.name, error, caught.exception)
        self.assertEqual(json.dumps(self.accounts, sort_keys=True), before, "nothing was changed")
        self.assertEqual(self.pending(), [])


class LastAdministratorTests(Administrators):
    def test_with_another_administrator_every_way_works(self):
        for way, change in self.WAYS.items():
            with self.subTest(way=way):
                self.setUp()
                change(self.ops, "alice")
                self.assertEqual(self.administrators(), ["ben"])

    def test_the_last_one_stays_on_every_way(self):
        self.accounts["ben"]["memberOf"] = ["users"]
        for way in self.WAYS:
            with self.subTest(way=way):
                self.refused(way)

    def test_another_administrator_counts_only_when_they_can_sign_in(self):
        now = int(time.time() * 1_000_000)
        for change in ({"locked": True}, {"notAfterUSec": now - 1}, {"notBeforeUSec": now + 10**9}, {"state": "absent"},
                       {"shell": "/usr/bin/nologin"}, {"privileged": {}}, {"privileged": {"hashedPassword": ["!$y$hash"]}},
                       {"privileged": {"hashedPassword": [""]}}, {"disposition": "system"}):
            with self.subTest(change=change):
                before = dict(self.accounts["ben"])
                self.accounts["ben"].update(change)
                for way in self.WAYS:
                    self.refused(way)
                self.accounts["ben"].clear()
                self.accounts["ben"].update(before)

    def test_an_account_that_is_being_made_or_removed_does_not_count(self):
        for phase in ("creating", "cleared", "undoing", "moving"):
            with self.subTest(phase=phase):
                change = account_journal.new(phase, "ben", uid=self.accounts["ben"]["uid"])
                account_journal.write(self.var, change)
                with self.assertRaises(FakeDBusException) as caught:
                    self.ops.update_privileges("alice", {"isAdmin": False})
                self.assertEqual(caught.exception.name, LAST)
                account_journal.remove(self.var, change)

    def test_no_answer_is_not_a_yes(self):
        self.answers = False
        for way in ("standard user", "out of the group"):
            self.refused(way, error=removal.REFUSED)
        self.assertIn("alice", self.administrators())

    def test_an_account_in_etc_passwd_counts_when_its_password_is_not_locked(self):
        self.accounts["ben"]["memberOf"] = ["users"]
        self.classic = [types.SimpleNamespace(pw_name="old", pw_uid=1500, pw_shell="/bin/bash")]
        for line in ("old:!$y$h:1::::::", "old:*:1::::::", "old::1::::::", f"old:$y$h:1:::::{int(time.time() // DAY)}:", ""):
            with self.subTest(line=line):
                self.shadow.write_text(line + "\n")
                self.refused("standard user")
        self.shadow.write_text("old:$y$h:1::::::\n")
        self.ops.update_privileges("alice", {"isAdmin": False})
        self.assertEqual(self.administrators(), [])

    def test_everything_else_about_the_last_one_can_change(self):
        self.accounts["ben"]["memberOf"] = ["users"]
        self.ops.update_membership("alice", {"group": "family", "enabled": True})
        self.ops.update_membership("alice", {"group": "family", "enabled": False})
        self.ops.update_privileges("alice", {"isAdmin": True})
        self.ops.update_privileges("dee", {"isAdmin": False})
        self.ops.remove("dee", {})
        self.assertEqual(self.administrators(), ["alice"])

    def at_once(self, *changes):
        """Start the changes together; returns how each one ended."""
        ended, start = {}, threading.Barrier(len(changes))

        def run(number, change):
            start.wait()
            try:
                change(users.UserOperations(service=None))
                ended[number] = None
            except FakeDBusException as error:
                ended[number] = error.name
        threads = [threading.Thread(target=run, args=pair) for pair in enumerate(changes)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        return [ended[number] for number in range(len(changes))]

    def test_two_changes_at_the_same_time_leave_one(self):
        self.enterContext(mock.patch.object(removal.account_storage, "LOCK_WAIT", 20))
        for first in self.WAYS:
            for second in self.WAYS:
                with self.subTest(first=first, second=second):
                    self.setUp()
                    self.pause = 0.05
                    with mock.patch.object(removal.account_storage, "LOCK_WAIT", 20):
                        ended = self.at_once(lambda ops: self.WAYS[first](ops, "alice"), lambda ops: self.WAYS[second](ops, "ben"))
                    self.assertEqual(sorted(ended, key=str), [None, LAST])
                    self.assertEqual(len(self.administrators()), 1)

    def test_a_change_of_a_name_does_not_write_back_an_older_role(self):
        for change in (lambda ops: ops.update_profile("dee", {"realName": "Dee D"}),
                       lambda ops: ops.update_password("dee", {"password": "typed"})):
            self.setUp()
            self.pause = 0.05
            with mock.patch.object(removal.account_storage, "LOCK_WAIT", 20), \
                    mock.patch.object(users, "generate_password_hash", return_value="$y$new"):
                self.assertEqual(self.at_once(change, lambda ops: ops.update_privileges("dee", {"isAdmin": True})), [None, None])
            self.assertIn("dee", self.administrators())


class RoutesTests(Administrators):
    def test_the_root_command_line_uses_the_same_rule(self):
        self.accounts["ben"]["memberOf"] = ["users"]
        for action, payload in (("privilege", {"isAdmin": False}), ("membership", {"group": "wheel", "enabled": False})):
            with mock.patch.object(users.sys, "stderr") as stderr:
                self.assertEqual(users.cli_change(action, "alice", json.dumps(payload)), 1)
            self.assertIn("at least one administrator", "".join(call.args[0] for call in stderr.write.call_args_list))
        self.assertEqual(users.cli_change("privilege", "dee", json.dumps({"isAdmin": True})), 0)
        self.assertEqual(self.administrators(), ["alice", "dee"])

    def test_who_waits_for_another_account_change_never_waits_on_the_main_loop(self):
        lanes = importlib.import_module("appmage_dbus_server.authorization").LANES
        self.assertEqual({name: lanes.get(name) for name in ("UsersSetHomeLimit", "DiskRecoveryPasswordReset")},
                         {"UsersSetHomeLimit": "accounts", "DiskRecoveryPasswordReset": "drive-keys"})
        source = (ROOT / "mkosi.extra/usr/lib/appmage/appmage-dbus-server.py").read_text()
        body = source[source.index("    def UserManage("):source.index("    def settle_accounts(")]
        self.assertIn("self.mesh.run_detached(work,", body)
        self.assertNotIn("work()", body)

    def test_a_group_of_the_system_is_not_deleted(self):
        ops, ran = users.UserOperations(service=None), []
        ops.run = lambda args, **_options: ran.append(args)
        groups = {"video": 985, "family": 1004}
        with mock.patch.object(users.grp, "getgrnam", side_effect=lambda name: types.SimpleNamespace(gr_gid=groups[name])):
            for name in ("video", "wheel"):
                with self.assertRaises(FakeDBusException) as caught:
                    ops.manage_group("remove", name, ":1.5")
                self.assertEqual(caught.exception.name, "org.appmage.Root1.Error.NotAuthorized")
            ops.manage_group("remove", "family", ":1.5")
        self.assertEqual(ran, [["groupdel", "family"]])

    def test_the_root_command_line_says_no_secret(self):
        with mock.patch.object(users.UserOperations, "update_password", side_effect=ValueError("s3cret")), \
                mock.patch.object(users.sys, "stderr") as stderr:
            self.assertEqual(users.cli_change("password", "alice", json.dumps({"password": "s3cret"})), 1)
        self.assertNotIn("s3cret", str(stderr.write.call_args_list))

    def test_nothing_else_in_the_image_takes_an_administrator_away(self):
        gate = ROOT / "scripts/check-account-groups.py"
        self.assertEqual(subprocess.run(["python3", str(gate)], capture_output=True, timeout=120).returncode, 0)
        for line in ('homectl update "$u" --identity=-', "homectl remove bob", 'run(["homectl", "update", name])', "userdel bob",
                     "usermod -L bob", "usermod -G users bob", 'run(["usermod", "--lock", name])', "gpasswd -d bob wheel", "passwd -l bob"):
            with self.subTest(line=line):
                tree = pathlib.Path(self.enterContext(removal.memory_folder()))
                folder = tree / "mkosi.extra/usr/lib/appmage"
                folder.mkdir(parents=True)
                (folder / "helper").write_text(line + "\n")
                found = subprocess.run(["python3", str(gate), str(tree)], capture_output=True, text=True, timeout=120)
                self.assertIn("helper:1: changes or removes an account outside", found.stdout)


if __name__ == "__main__":
    unittest.main()
