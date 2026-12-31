"""Sync and backup work in a person's folders as that person. What needs root sees only its folders."""
import contextlib
import json
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_storage_server import secrets, store, sync, tool_unit, worker_handlers as worker  # noqa: E402

POLICY = "00000000-0000-0000-0000-000000000001"
RAVI = types.SimpleNamespace(pw_name="ravi", pw_uid=1000, pw_gid=1000, pw_dir="/home/ravi")
DEE = types.SimpleNamespace(pw_name="dee", pw_uid=1001, pw_gid=1001, pw_dir="/home/dee")


def options(command, name):
    return [value.split("=", 1)[1] for value in command if value.startswith(name + "=")]


class SyncTests(unittest.TestCase):
    def sync(self, source="/home/ravi/Documents", state_uid=1000, **policy):
        """The commands one run starts, and the folders that changed hands."""
        policy = {"policyId": POLICY, "revision": 1, "accountId": POLICY, "ownerUid": 1000, "sourceKind": "user-home",
                  "assignedUid": 1000, "relativePath": "Documents", "mode": "two-way", **policy}
        started, handed = [], []

        class Process:
            returncode, stderr = 0, open(os.devnull)

            def __init__(self, command, **_streams):
                started.append(command)
                self.poll = lambda: 0

        account = {"accountId": POLICY, "health": "usable", "ownerUid": 1000, "provider": "s3", "bucket": "b", "endpoint": "https://e",
                   "region": "r"}
        real = pathlib.Path
        with tempfile.TemporaryDirectory() as folder, contextlib.ExitStack() as stack:
            place = lambda value: real(folder) / str(value).lstrip("/") if str(value).startswith(("/run/", "/var/lib/appmage/storage")) else real(value)
            for item in (mock.patch.object(worker.pathlib, "Path", side_effect=place),
                         mock.patch.object(real, "stat", lambda _self, **_k: types.SimpleNamespace(st_uid=state_uid, st_mode=0o40700)),
                         mock.patch.object(sync, "SyncPolicyStore", return_value=mock.Mock(get=lambda _id: policy)),
                         mock.patch.object(sync, "resolve_source", return_value=real(source)),
                         mock.patch.object(store, "AccountStore"), mock.patch.object(store, "account_for", return_value=account),
                         mock.patch.object(secrets, "SecretStore", return_value=mock.Mock(get=lambda _id: {"accessKeyId": "KEYID", "secretAccessKey": "SECRET"})),
                         mock.patch.object(worker.pwd, "getpwuid", side_effect={1000: RAVI, 1001: DEE}.__getitem__),
                         mock.patch.object(tool_unit, "hand_over", side_effect=lambda path, account: handed.append((str(path).removeprefix(folder), account.pw_uid))),
                         mock.patch.object(worker.subprocess, "Popen", Process)):
                stack.enter_context(item)
            (real(folder) / "var/lib/appmage/storage/sync").mkdir(parents=True)
            self.assertTrue(worker.sync_policy({"jobId": POLICY, "metadata": {"policyId": POLICY, "policyRevision": 1}}, lambda **_: None, lambda: False))
        return started, handed

    def test_a_persons_own_folder_is_synced_as_that_person(self):
        for mode in ("two-way", "upload-replica", "download-replica"):
            started, _ = self.sync(mode=mode)
            touching = [command for command in started if any("/home/ravi" in part for part in command)]
            self.assertEqual(1, len(touching))
            self.assertEqual("systemd-run", touching[0][0])
            self.assertEqual(["1000"], options(touching[0], "--uid"))
            self.assertNotIn("SECRET", json.dumps(started))
            config = touching[0][touching[0].index("--config") + 1]
            self.assertRegex(config, r"^/run/credentials/appmage-rclone-[0-9a-f-]+\.service/rclone$")

    def test_what_root_downloaded_before_changes_hands_once(self):
        state = f"/var/lib/appmage/storage/sync/{POLICY}"
        self.assertEqual([("/home/ravi/Documents", 1000), (state, 1000)], self.sync(state_uid=0)[1])
        self.assertEqual([], self.sync(state_uid=1000)[1])

    def test_root_sees_only_the_shared_or_other_persons_folder(self):
        for policy, folder, handed in (({"sourceKind": "shared-data", "assignedUid": None, "source": "/var/lib/appmage/shared/music"}, "/var/lib/appmage/shared", []),
                                       ({"assignedUid": 1001, "source": "/home/dee/Documents"}, "/home/dee", [("/home/dee/Documents", 1001)])):
            started, changed = self.sync(**policy)
            [command] = [item for item in started if item[0] == "systemd-run"]
            self.assertEqual([], options(command, "--uid"))
            self.assertIn("TemporaryFileSystem=/:ro", command)
            self.assertIn(f"BindPaths={folder}", command)
            self.assertEqual(2, sum(part.startswith("BindPaths=") for part in command))
            self.assertEqual(handed, changed)
            # What lands in the shared folder is for every account to read; what lands in a home is not.
            self.assertEqual(["UMask=0022" if "sourceKind" in policy else "UMask=0077"], [part for part in command if part.startswith("UMask=")])
            started, _ = self.sync(mode="upload-replica", **policy)
            [command] = [item for item in started if item[0] == "systemd-run"]
            self.assertIn(f"BindReadOnlyPaths={folder}", command)
            self.assertNotIn(f"BindPaths={folder}", command)


class BackupTests(unittest.TestCase):
    def place(self, sources, paths, owner=1000):
        with tempfile.TemporaryDirectory() as folder:
            directory = pathlib.Path(folder)
            for name in ("repository", "password", "aws"):
                (directory / name).write_text("x")
            uid, reason, place = worker._backup_place({"ownerUid": owner}, sources, paths, directory, None)
            with mock.patch.object(tool_unit.pwd, "getpwuid", return_value=RAVI):
                return uid, tool_unit.command(["restic", "--password-file", str(directory / "password"), "backup", *paths], place,
                                              unit="u", as_uid=uid, reason=reason, environment={"RESTIC_PASSWORD_FILE": str(directory / "password"), "PATH": "/x"})

    def test_ones_own_home_is_read_as_that_person(self):
        uid, command = self.place([{"classId": "user-home", "assignedUid": 1000}], ["/home/ravi"])
        self.assertEqual((1000, ["1000"]), (uid, options(command, "--uid")))
        self.assertIn("RESTIC_PASSWORD_FILE=/run/credentials/u.service/password", command)
        self.assertEqual("/run/credentials/u.service/password", command[command.index("--password-file") + 1])
        self.assertFalse(any(part.startswith("PATH=") for part in command))

    def test_the_system_and_other_homes_are_read_by_a_root_that_sees_only_them(self):
        uid, command = self.place([{"classId": "user-home", "assignedUid": 1000}, {"classId": "user-home", "assignedUid": 1001},
                                   {"classId": "machine-config"}], ["/home/ravi", "/home/dee/Documents", "/var/lib/appmage/etc"])
        self.assertEqual(0, uid)
        self.assertIn("CapabilityBoundingSet=CAP_DAC_READ_SEARCH", command)
        shown = [part.split("=", 1)[1] for part in command if part.startswith("BindReadOnlyPaths=/home") or part.startswith("BindReadOnlyPaths=/var")]
        self.assertEqual(["/home/dee", "/home/ravi", "/var/lib/appmage/etc"], shown)
        self.assertFalse(any(part.startswith("BindPaths=") for part in command))

    def test_a_folder_outside_the_known_places_is_refused(self):
        for path in ("/", "/home", "/etc", "/var/lib/appmage/storage/secrets", "/var/lib/appmage/users"):
            with self.assertRaises(ValueError):
                worker.base_folder(path)

    def test_unreadable_files_are_counted_not_a_failure(self):
        script = "import sys;[print('{\"message_type\":\"error\",\"item\":\"/home/ravi/%d\"}'%n,file=sys.stderr) for n in (1,2,2)];sys.exit(3)"
        with mock.patch.object(tool_unit, "command", lambda args, place, **_k: args):
            result = worker._restic([sys.executable, "-c", script, "backup"], None, lambda: False, as_uid=1000, place=worker.Place())
        self.assertEqual(2, result.files)
        with self.assertRaises(RuntimeError):
            worker._restic([sys.executable, "-c", script, "check"], None, lambda: False, as_uid=0, reason="test")


class ToolUnitTests(unittest.TestCase):
    def test_root_needs_a_reason_and_a_missing_account_never_becomes_root(self):
        with self.assertRaises(ValueError):
            tool_unit.command(["true"], tool_unit.Place(), unit="u", as_uid=0)
        with mock.patch.object(tool_unit.pwd, "getpwuid", side_effect=KeyError), self.assertRaises(KeyError):
            tool_unit.command(["true"], tool_unit.Place(), unit="u", as_uid=1000)
        for words in ({"as_uid": 1000}, {"as_uid": 0}):
            with self.assertRaises(ValueError):
                worker._run(["true"], lambda: False, **words)

    def test_only_files_of_root_change_hands_and_links_are_not_followed(self):
        with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryDirectory() as outside:
            root, other = pathlib.Path(folder), pathlib.Path(outside)
            (root / "sub").mkdir()
            for name in ("sub/downloaded", "own", "twice"):
                (root / name).write_text("x")
            os.link(root / "twice", root / "again")
            (other / "secret").write_text("x")
            (root / "link").symlink_to(other)
            real, changed = os.stat, []

            def stat(path, **where):
                found = real(path, **where)
                return types.SimpleNamespace(st_uid=1000 if path == "own" else 0, st_dev=found.st_dev, st_ino=found.st_ino, st_mode=found.st_mode, st_nlink=found.st_nlink)
            with mock.patch.object(tool_unit.os, "stat", stat), \
                    mock.patch.object(tool_unit.os, "chown", lambda name, *_ids, **where: changed.append((name, where["follow_symlinks"]))), \
                    mock.patch.object(tool_unit.os, "fchown", lambda *_: None):
                tool_unit.hand_over(root, RAVI)
            self.assertEqual({("downloaded", False), ("sub", False)}, set(changed))


if __name__ == "__main__":
    unittest.main()
