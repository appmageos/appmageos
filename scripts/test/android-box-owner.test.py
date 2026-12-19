"""Device ownership checks using disposable private data directories."""

import os
import json
from contextlib import ExitStack, nullcontext
import socket
import uuid
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server.android_storage import directory, folder_sources, guest_target, mount_id, parse_folders, source_fd
from appmage_dbus_server.android_box import AndroidBoxOperations, AndroidDataMismatch, android_data_guard, delete_android_data, owned_android_session, verify_data


class AndroidOwnerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.guest = self.home / "waydroid"
        (self.guest / "data").mkdir(parents=True)
        self.uid = os.getuid()

    def test_folder_requests_are_bounded_relative_and_distinct(self):
        grant = dict(id="Share", mode="ro", device="1", inode="2")
        self.assertEqual(parse_folders(json.dumps([grant])), [grant])
        for invalid in ([], [grant] * 33, [dict(grant, uid=1000)], [dict(grant, mode="exec")],
                        [dict(grant, inode=2)], [dict(grant, device="-1")],
                        [grant, dict(grant, id="share/child")]):
            with self.assertRaises(ValueError):
                parse_folders(json.dumps(invalid))
        for name in ("../Outside", "/etc", ".ssh", "Desktop/files", "a//b", "a/.config", "a" * 241):
            with self.assertRaises(ValueError):
                parse_folders(json.dumps([dict(grant, id=name)]))

    def test_mount_id_works_without_guest_procfs(self):
        with ExitStack() as stack:
            home = directory(stack, None, self.home)
            proc = directory(stack, None, "/proc")
            with open(f"/proc/self/fdinfo/{home}") as info:
                expected = next(int(line.split()[1]) for line in info if line.startswith("mnt_id:"))
            with patch("builtins.open", side_effect=FileNotFoundError):
                self.assertEqual(mount_id(home), expected)
                self.assertNotEqual(mount_id(proc), expected)

    def test_pin_owner_and_identity_without_following_links_or_mounts(self):
        folder = self.home / "Share"
        folder.mkdir()
        (self.home / "Alias").symlink_to(folder)
        grant = dict(id="Share", device=str(folder.stat().st_dev), inode=str(folder.stat().st_ino))
        with ExitStack() as stack:
            home = directory(stack, None, self.home)
            pinned = source_fd(stack, home, self.uid, grant)
            with self.assertRaises(OSError):
                source_fd(stack, home, self.uid, dict(grant, id="Alias"))
            with self.assertRaises(PermissionError):
                source_fd(stack, home, self.uid + 1, grant)
            with patch("appmage_dbus_server.android_storage.mount_id", side_effect=[1, 2]):
                with self.assertRaises(PermissionError):
                    source_fd(stack, home, self.uid, grant)
            folder.rename(self.home / "Old")
            folder.mkdir()
            with self.assertRaisesRegex(PermissionError, "changed"):
                source_fd(stack, home, self.uid, grant)
            self.assertEqual(os.fstat(pinned).st_ino, int(grant["inode"]))

    def test_unrelated_backing_directory_cannot_supply_shares(self):
        path = self.home / "account"
        path.mkdir()
        share = path / "Share"
        share.mkdir()
        grant = dict(id="Share", device=str(share.stat().st_dev), inode=str(share.stat().st_ino))
        with ExitStack() as stack:
            self.assertEqual(len(folder_sources(stack, str(path), self.uid, [grant])), 1)
            (self.home / "account.homedir").mkdir()
            with self.assertRaisesRegex(PermissionError, "identity mismatch"):
                folder_sources(stack, str(path), self.uid, [grant])

    def test_prepare_before_namespace_switch_and_attach_only_missing_grants(self):
        from appmage_dbus_server import android_storage as storage
        events = []
        os_api = Mock()
        os_api.setns.side_effect = lambda *args: events.append("guest")
        libc = Mock()
        libc.move_mount.side_effect = lambda tree, _, target, *args: events.append((tree, target))
        def prepare(source, userns, readonly):
            events.append((source, userns, readonly))
            return nullcontext(source + 10)
        with patch.object(storage, "os", os_api), patch.object(storage, "media_ids", return_value=nullcontext(42)) as mapping, \
                patch.object(storage, "prepared_folder", side_effect=prepare), patch.object(storage.ctypes, "CDLL", return_value=libc), \
                patch.object(storage, "guest_target", side_effect=[20, None]):
            storage.project_folders(1000, 1000, 10121, 5, 6, [7, 8],
                                    [dict(id="One", mode="ro"), dict(id="Two", mode="rw")])
        mapping.assert_called_once_with(1000, 1000, 10121, 10121)
        self.assertEqual(events, [(7, 42, True), (8, 42, False), "guest", (17, 20)])

    def test_guest_folder_never_covers_files_or_follows_links(self):
        with ExitStack() as stack:
            media = directory(stack, None, self.guest)
            target = guest_target(stack, media, {"id": "Test"}, self.uid, media, True)
            self.assertIsInstance(target, int)
            (self.guest / "AppMage/Test/keep").touch()
            with self.assertRaisesRegex(PermissionError, "not empty"):
                guest_target(stack, media, {"id": "Test"}, self.uid, media, True)
            (self.guest / "AppMage/Link").symlink_to(self.home)
            with self.assertRaises(OSError):
                guest_target(stack, media, {"id": "Link"}, self.uid, media, True)

    def test_guest_folder_with_only_androids_thumbnails_is_covered(self):
        # A fresh Android Box has Pictures/.thumbnails (with .nomedia) before the first share.
        thumbs = self.guest / "AppMage/Fresh/.thumbnails"
        thumbs.mkdir(parents=True)
        (thumbs / ".nomedia").touch()
        with ExitStack() as stack:
            media = directory(stack, None, self.guest)
            self.assertIsInstance(guest_target(stack, media, {"id": "Fresh"}, self.uid, media, True), int)
        self.assertFalse(thumbs.exists())
        thumbs.mkdir()
        (self.guest / "AppMage/Fresh/photo.jpg").touch()
        with ExitStack() as stack:
            media = directory(stack, None, self.guest)
            with self.assertRaisesRegex(PermissionError, "not empty"):
                guest_target(stack, media, {"id": "Fresh"}, self.uid, media, True)
        self.assertTrue(thumbs.exists())

    def test_standard_grants_cover_androids_own_folders_only(self):
        from appmage_dbus_server import android_storage as storage
        grant = dict(id="Downloads", mode="rw", device="1", inode="2", standard=True)
        self.assertEqual(parse_folders(json.dumps([grant])), [grant])
        for invalid in (dict(grant, id="Projects"), dict(grant, standard=False), dict(grant, standard="yes")):
            with self.assertRaises(ValueError):
                parse_folders(json.dumps([invalid]))
        with ExitStack() as stack:
            media = directory(stack, None, self.guest)
            target = guest_target(stack, media, dict(id="Videos", standard=True), self.uid, media, False)
            self.assertIsInstance(target, int)
            self.assertTrue((self.guest / "Movies").is_dir())
            self.assertFalse((self.guest / "AppMage").exists())
            (self.guest / "Movies/clip.mp4").touch()
            with self.assertRaises(storage.TargetNotEmpty):
                guest_target(stack, media, dict(id="Videos", standard=True), self.uid, media, False)

    def test_moving_android_files_into_home_never_overwrites_or_loses_files(self):
        from appmage_dbus_server import android_storage as storage
        android = self.home / "android"
        (android / "Camera").mkdir(parents=True)
        (android / ".thumbnails").mkdir()
        (android / ".thumbnails/cache.jpg").write_bytes(b"x")
        (android / "photo.jpg").write_bytes(b"from android")
        (android / "Camera/one.jpg").write_bytes(b"camera")
        os.symlink("/etc/passwd", android / "link")
        home = self.home / "Pictures"
        (home / "Camera").mkdir(parents=True)
        (home / "photo.jpg").write_bytes(b"already in home")
        with ExitStack() as stack, patch.object(storage, "as_owner", lambda uid, gid, action: action()):
            source = os.open(android, os.O_RDONLY | os.O_DIRECTORY)
            target = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
            stack.callback(os.close, source)
            stack.callback(os.close, target)
            moved, kept = storage.move_tree(source, target, self.uid, os.getgid())
        self.assertEqual((moved, kept), (2, 1))
        self.assertEqual((home / "photo.jpg").read_bytes(), b"already in home")
        self.assertEqual((home / "photo (Android).jpg").read_bytes(), b"from android")
        self.assertEqual((home / "Camera/one.jpg").read_bytes(), b"camera")
        self.assertFalse((home / ".thumbnails").exists())
        self.assertFalse((home / "link").exists(), "links are never followed or moved")
        self.assertEqual(sorted(p.name for p in android.iterdir()), ["link"])

    def test_cleanup_is_scoped_and_retryable(self):
        keep = self.home / "keep"
        keep.mkdir()
        (keep / "file").touch()
        (self.guest / "data/link").symlink_to(keep)
        with self.assertRaises(PermissionError):
            delete_android_data(self.uid + 1, self.home)
        with patch("appmage_dbus_server.android_box.mount_id", side_effect=[1, 2]):
            with self.assertRaises(PermissionError):
                delete_android_data(self.uid, self.home)
        delete_android_data(self.uid, self.home)
        delete_android_data(self.uid, self.home)
        self.assertFalse(self.guest.exists())
        self.guest.symlink_to(keep)
        with self.assertRaises(OSError):
            delete_android_data(self.uid, self.home)
        self.assertTrue((keep / "file").exists())

    def test_backup_does_not_race_claim_or_block_another_uid(self):
        if self.uid < 1000:
            self.skipTest("normal desktop user required")
        display = self.home / "user" / str(self.uid) / "wayland-0"
        display.parent.mkdir(parents=True)
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(display))
            service = Mock()
            service.run_command.return_value = "inactive"
            lease = AndroidBoxOperations(service, self.home)
            box = str(uuid.uuid4())
            with android_data_guard(self.uid, self.home, backup=True):
                with self.assertRaisesRegex(RuntimeError, "busy"):
                    lease.transition(self.uid, "claim", box, display.name, "caller")
                with android_data_guard(self.uid + 1, self.home, backup=True):
                    pass
            self.assertTrue(lease.transition(self.uid, "claim", box, display.name, "caller")["fresh"])
            with self.assertRaisesRegex(RuntimeError, "Stop the Android Box"):
                with android_data_guard(self.uid, self.home, backup=True):
                    self.fail("claimed data entered backup")
            with android_data_guard(self.uid + 1, self.home, backup=True):
                lease.transition(self.uid, "release", box, display.name, "caller")
            with android_data_guard(self.uid, self.home, backup=True):
                pass

    def test_cold_data_check_never_grants_ownership_for_a_pending_mount(self):
        if self.uid < 1000:
            self.skipTest("normal desktop user required")
        service = Mock()
        service.run_command.return_value = "inactive"
        display = self.home / "user" / str(self.uid) / "wayland-0"
        display.parent.mkdir(parents=True)
        box = str(uuid.uuid4())
        lease = AndroidBoxOperations(service, self.home)
        def request(action, target=box):
            return lease.transition(self.uid, action, target, display.name, "caller")
        with socket.socket(socket.AF_UNIX) as listener, patch("appmage_dbus_server.android_box.owned_android_session") as owned:
            listener.bind(str(display))
            request("claim")
            with self.assertRaises(PermissionError):
                request("check-data", str(uuid.uuid4()))
            owned.assert_not_called()
            owned.side_effect = AndroidDataMismatch("pending")
            self.assertEqual(request("check-data"), {"ready": False})
            with self.assertRaises(AndroidDataMismatch):
                request("verify")
            owned.side_effect = PermissionError("session changed")
            with self.assertRaisesRegex(PermissionError, "changed"):
                request("check-data")
            owned.side_effect = None
            self.assertEqual(request("check-data"), {"ready": True})

    def test_lease_survives_restart_and_rejects_wrong_owner_or_display(self):
        if self.uid < 1000:
            self.skipTest("normal desktop user required")
        service = Mock()
        service.run_command.return_value = "inactive"
        display = self.home / "user" / str(self.uid) / "wayland-0"
        display.parent.mkdir(parents=True)
        listener = socket.socket(socket.AF_UNIX)
        self.addCleanup(listener.close)
        listener.bind(str(display))
        box = str(uuid.uuid4())
        lease = AndroidBoxOperations(service, self.home)
        lease.transition(self.uid, "claim", box, display.name, "caller")
        lease = AndroidBoxOperations(service, self.home)
        service.run_command.return_value = "active"
        self.assertTrue(lease.transition(self.uid, "check", box, display.name, "caller")["owned"])
        with self.assertRaises(PermissionError):
            lease.transition(self.uid+1, "claim", box, display.name, "other")
        with self.assertRaises(PermissionError):
            lease.transition(self.uid, "release", str(uuid.uuid4()), display.name, "caller")
        with self.assertRaises(ValueError):
            lease.transition(self.uid, "claim", box, "../wayland-0", "caller")
        service.run_command.return_value = "activating"
        transfer = {"downloadedBytes": 1024, "totalBytes": 4096}
        with patch("android_box_images.transfer_progress", return_value=transfer) as progress:
            with self.assertRaises(PermissionError):
                lease.transition(self.uid+1, "check", box, display.name, "other")
            progress.assert_not_called()
            state = lease.transition(self.uid, "check", box, display.name, "caller")
            self.assertEqual(state, {"owned":True, "ready":False, "transfer":transfer})
            progress.assert_called_once()
        with self.assertRaises(RuntimeError):
            lease.transition(self.uid, "release", box, display.name, "caller")
        with self.assertRaises(RuntimeError):
            lease.transition(self.uid, "delete-data", box, display.name, "caller")
        display.unlink()
        second = socket.socket(socket.AF_UNIX)
        self.addCleanup(second.close)
        second.bind(str(display))
        with self.assertRaises(PermissionError):
            lease.transition(self.uid, "claim", box, display.name, "caller")
        service.run_command.return_value = "inactive"
        self.assertFalse(lease.transition(self.uid, "release", box, display.name, "caller")["owned"])

    def test_stale_claim_requires_session_exit_and_display_removal(self):
        if self.uid < 1000:
            self.skipTest("normal desktop user required")
        service = Mock()
        service.run_command.return_value = "inactive"
        lease = AndroidBoxOperations(service, self.home)
        display = self.home / "user" / str(self.uid) / "wayland-0"
        display.parent.mkdir(parents=True)
        listener = socket.socket(socket.AF_UNIX)
        self.addCleanup(listener.close)
        listener.bind(str(display))
        box = str(uuid.uuid4())
        self.assertTrue(lease.transition(self.uid, "claim", box, display.name, "caller")["fresh"])
        new = str(uuid.uuid4())
        with self.assertRaises(PermissionError):
            lease.transition(self.uid, "claim", new, display.name, "caller")
        other = display.with_name("wayland-1")
        next_socket = socket.socket(socket.AF_UNIX)
        self.addCleanup(next_socket.close)
        next_socket.bind(str(other))
        display.unlink()
        service.run_command.return_value = "active"
        with self.assertRaises(PermissionError):
            lease.transition(self.uid, "claim", new, other.name, "caller")
        service.run_command.return_value = "inactive"
        self.assertTrue(lease.transition(self.uid, "claim", new, other.name, "caller")["fresh"])

    def test_versions_reject_partial_or_ambiguous_inventory(self):
        service = Mock()
        lease = AndroidBoxOperations(service, self.home)
        service.run_command.return_value = ""
        self.assertEqual(lease.guest_action("versions", Mock()), {"versions": {}})
        entry = "package:org.example.App versionCode:8"
        for line in ("Error: package manager unavailable", entry, entry + "bad"):
            service.run_command.return_value = entry + "\n" + line
            with self.assertRaisesRegex(RuntimeError, "Invalid Android package inventory"):
                lease.guest_action("versions", Mock())

    def test_guest_actions_check_owner_and_restrict_packages(self):
        service = Mock()
        lease = AndroidBoxOperations(service, self.home)
        check = Mock()
        service.run_command.return_value = "package:org.demo.App versionCode:123"
        self.assertEqual(lease.guest_action("versions", check), {"versions": {"org.demo.App": 123}})
        check.assert_called_once()
        service.run_command.return_value = "package:/system/app/Test.apk"
        with self.assertRaises(PermissionError):
            lease.guest_action("remove:org.demo.App", check)
        service.run_command.return_value = "package:/data/app/x/base.apk"
        changed = Mock(side_effect=[None, PermissionError("owner changed")])
        with self.assertRaises(PermissionError):
            lease.guest_action("remove:org.demo.App", changed)
        self.assertFalse(any("uninstall" in call.args[0] for call in service.run_command.call_args_list))
        service.run_command.side_effect = ["package:/data/app/x/base.apk", "Success"]
        self.assertEqual(lease.guest_action("remove:org.demo.App", check), {"removed": "org.demo.App"})
        self.assertEqual(service.run_command.call_args.args[0][-4:], ["uninstall", "--user", "0", "org.demo.App"])

    def test_theme_uses_fixed_guest_commands_with_owner_recheck_and_readback(self):
        service = Mock()
        lease = AndroidBoxOperations(service, self.home)
        for theme, value in (("dark", "yes"), ("light", "no")):
            check = Mock()
            service.run_command.side_effect = ["", "Night mode: " + value + "\n"]
            self.assertEqual(lease.guest_action("theme-" + theme, check), {"theme": theme})
            self.assertEqual(check.call_count, 2)
            change, read = service.run_command.call_args_list[-2:]
            self.assertEqual(change.args[0][-4:], ["/system/bin/cmd", "uimode", "night", value])
            self.assertEqual(read.args[0][-3:], ["/system/bin/cmd", "uimode", "night"])
        service.run_command.side_effect = ["", "Night mode: yes"]
        with self.assertRaisesRegex(RuntimeError, "did not confirm"):
            lease.guest_action("theme-light", Mock())
        with self.assertRaises(PermissionError):
            lease.guest_action("theme-dark", Mock(side_effect=PermissionError("owner changed")))

    def test_untyped_actions_rejected_before_claim(self):
        lease = AndroidBoxOperations(Mock(), self.home)
        for action in ("theme-dark extra", "theme-auto", "shell", "remove:--user", "remove:org..App", "remove:org.example/App", "remove:org.foo bar"):
            with self.assertRaises(ValueError):
                lease.transition(1000, action, str(uuid.uuid4()), "wayland-0", "caller")

    def test_only_bound_directory_is_accepted(self):
        if self.uid < 1000:
            self.skipTest("normal user required for positive case")
        verify_data(self.uid, self.home, self.guest)
        (self.home / "data").mkdir()
        with self.assertRaises(PermissionError):
            verify_data(self.uid, self.home, self.home)
        with self.assertRaises(PermissionError):
            verify_data(self.uid + 1, self.home, self.guest)

    def test_rejects_redirected_data(self):
        (self.guest / "data").rmdir()
        (self.guest / "data").symlink_to(self.home)
        with self.assertRaises(OSError):
            verify_data(self.uid, self.home, self.guest)

    def test_rechecks_live_instance_before_removal(self):
        service = Mock()
        service.sender_uid.return_value = self.uid
        service.run_command.side_effect = [str(os.getpid()), str(os.getpid()), str(os.getpid() + 1)]
        with patch("appmage_dbus_server.android_box.verify_data") as verify:
            with owned_android_session(service, "caller") as check:
                verify.assert_called_once()
                with self.assertRaises(PermissionError):
                    check()


class AndroidFolderHelperTests(unittest.TestCase):
    def test_helper_starts_in_its_isolated_interpreter(self):
        # mount_folders runs this file as "python3 -I -S <file> mount"; a module-level import from
        # /usr/lib/appmage made every Android start fail with "could not attach the shared folders".
        import subprocess
        helper = Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage/appmage_dbus_server/android_storage.py"
        result = subprocess.run([sys.executable, "-I", "-S", str(helper), "mount"], input=b"{}", capture_output=True, cwd="/")
        self.assertNotIn(b"ModuleNotFoundError", result.stderr)
        self.assertIn(b"TypeError", result.stderr)  # Reached project_folders with an empty request.


class AndroidCameraTests(unittest.TestCase):
    """Waydroid binds every /dev/video* at init; the Box's Camera setting must decide (test laptop, qual-03)."""

    NODES = ("lxc.mount.entry = tmpfs dev tmpfs nosuid 0 0\n"
             "lxc.mount.entry = /dev/video1 dev/video1 none bind,create=file,optional 0 0\n"
             "lxc.mount.entry = /dev/dri/renderD128 dev/dri/renderD128 none bind,create=file,optional 0 0\n"
             "lxc.mount.entry = /dev/video0 dev/video0 none bind,create=file,optional 0 0\n")

    def test_camera_off_removes_every_video_node_and_keeps_the_rest(self):
        from android_camera_nodes import apply
        with tempfile.TemporaryDirectory() as temp:
            nodes = Path(temp) / "config_nodes"
            nodes.write_text(self.NODES)
            self.assertTrue(apply(False, str(nodes), ["/dev/video0", "/dev/video1"]))
            text = nodes.read_text()
            self.assertNotIn("/dev/video", text)
            self.assertIn("renderD128", text)
            self.assertIn("tmpfs dev tmpfs", text)
            self.assertFalse(apply(False, str(nodes), ["/dev/video0"]))
            self.assertTrue(apply(True, str(nodes), ["/dev/video1", "/dev/video0", "/dev/../etc/x"]))
            lines = nodes.read_text().splitlines()
            self.assertEqual([line for line in lines if "/dev/video" in line], [
                "lxc.mount.entry = /dev/video0 dev/video0 none bind,create=file,optional 0 0",
                "lxc.mount.entry = /dev/video1 dev/video1 none bind,create=file,optional 0 0"])
            self.assertEqual(oct(nodes.stat().st_mode & 0o777), "0o644")

    def test_the_bootstrap_applies_the_setting_right_before_the_container_starts(self):
        script = (Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage/appmage-android-box").read_text()
        apply_at = script.index("android_camera_nodes.py \"$camera\"")
        self.assertLess(script.index("waydroid upgrade -o"), apply_at)
        self.assertLess(apply_at, script.index("systemctl start waydroid-container.service"))
        self.assertIn('camera="${3:-off}"', script)

    def test_root1_passes_the_camera_setting_only_from_the_camera_start_action(self):
        if self.uid < 1000:
            self.skipTest("normal desktop user required")
        service = Mock()
        service.run_command.return_value = "inactive"
        display = self.home / "user" / str(self.uid) / "wayland-0"
        display.parent.mkdir(parents=True)
        box = str(uuid.uuid4())
        lease = AndroidBoxOperations(service, self.home)
        with socket.socket(socket.AF_UNIX) as listener, \
                patch("appmage_dbus_server.system_config.resolve_portal_url", return_value="https://portal.invalid"):
            listener.bind(str(display))
            lease.transition(self.uid, "claim", box, display.name, "caller")
            for action, camera in (("start-vanilla", "off"), ("start-gapps-camera", "on")):
                service.run_command.reset_mock(return_value=False)
                service.run_command.return_value = "inactive"
                lease.transition(self.uid, action, box, display.name, "caller")
                started = [call.args[0] for call in service.run_command.call_args_list if "/usr/lib/appmage/appmage-android-box" in call.args[0]]
                self.assertEqual(started[0][-3:], [action.split("-")[1].upper(), "https://portal.invalid/artifacts/subsystems/ota", camera])
            with self.assertRaises(ValueError):
                lease.transition(self.uid, "start-vanilla-camera-x", box, display.name, "caller")

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.uid = os.getuid()

if __name__ == "__main__":
    unittest.main()
