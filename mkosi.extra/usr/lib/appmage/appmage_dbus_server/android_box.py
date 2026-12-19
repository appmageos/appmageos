"""Verify the active Android Box from the kernel's view of its private data."""

from contextlib import contextmanager, nullcontext
import fcntl
import json
import os
import pathlib
import re
import select

from .android_storage import TargetNotEmpty, mount_folders, mount_id, parse_folders
import appmage_user_dirs


@contextmanager
def android_data_guard(uid, run, *, backup=False):
    """Serialize a stopped Box backup with claims for that UID only.

    The storage worker can write its own private run directory and only
    read the device lease. A claim publishes the lease before unlocking.
    """
    if type(uid) is not int or uid < 1000:
        raise ValueError("Invalid Android data owner")
    directory = run / "appmage/storage"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / f"android-{uid}.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("Android data is busy. Retry after backup or startup finishes.") from None
        if backup:
            try:
                owner = json.loads((run / "appmage-android-box/owner.json").read_text())
            except FileNotFoundError:
                pass
            else:
                if type(owner["uid"]) is not int or owner["uid"] == uid:
                    raise RuntimeError("Stop the Android Box before backing up its data.")
        yield lock


@contextmanager
def open_directory(path):
    """Open every directory without following caller-controlled symlinks."""
    path = pathlib.Path(path)
    if not path.is_absolute() or ".." in path.parts:
        raise PermissionError("Invalid Android data directory")
    flags = os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for name in path.parts[1:]:
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def directory_identity(path):
    with open_directory(path) as fd:
        info = os.fstat(fd)
        return info.st_dev, info.st_ino


def delete_android_data(uid, home):
    """Only descend into the stopped caller's tree. Guest files have mixed UIDs."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC | os.O_NOFOLLOW

    def remove(parent, name, mount):
        fd = os.open(name, flags, dir_fd=parent)
        try:
            if mount_id(fd) != mount:
                raise PermissionError("Android data is still mounted")
            with os.scandir(fd) as entries:
                for entry in entries:
                    if entry.is_dir(follow_symlinks=False):
                        remove(fd, entry.name, mount)
                    else:
                        os.unlink(entry.name, dir_fd=fd)
        finally:
            os.close(fd)
        os.rmdir(name, dir_fd=parent)

    with open_directory(home) as base:
        if uid < 1000 or os.fstat(base).st_uid != uid:
            raise PermissionError("Android home ownership mismatch")
        try:
            os.stat("waydroid", dir_fd=base, follow_symlinks=False)
        except FileNotFoundError:
            return
        remove(base, "waydroid", mount_id(base))


class AndroidDataMismatch(PermissionError):
    """The selected guest has not presented this owner's data mount."""


def verify_data(uid, data_home, root):
    if uid < 1000 or not data_home or data_home == "/":
        raise PermissionError("A user-owned Android Box is required")
    base = pathlib.Path(data_home)
    directory_identity(base)
    if base.stat().st_uid != uid:
        raise PermissionError("Android home ownership mismatch")
    expected = directory_identity(base / "waydroid/data")
    # /proc/<init>/root is a kernel handle to the guest mount namespace.
    try:
        actual = (pathlib.Path(root) / "data").lstat()
    except FileNotFoundError as error:
        raise AndroidDataMismatch("Android data mount is missing") from error
    if (actual.st_dev, actual.st_ino) != expected:
        raise AndroidDataMismatch("Android data mount does not match the active user")


@contextmanager
def owned_android_session(service, sender):
    uid = service.sender_uid(sender)
    # Waydroid's data home is the account's /var store (appmage_user_dirs.py; it stays in /var for
    # every account: Android UIDs cannot be chowned in an idmapped home). Never trust a caller path.
    data_home = pathlib.Path(appmage_user_dirs.resolve(uid)["waydroid"]).parent

    def init_pid():
        value = service.run_command(
            ["/usr/bin/lxc-info", "-P", "/var/lib/waydroid/lxc", "-n", "waydroid", "-pH"],
            timeout=5,
        )
        if not value.isdecimal() or int(value) <= 1:
            raise PermissionError("Android is not running")
        return int(value)

    pid = init_pid()
    handle = os.pidfd_open(pid)
    try:
        def check():
            if select.select([handle], [], [], 0)[0] or init_pid() != pid:
                raise PermissionError("Android session changed")
            verify_data(uid, data_home, pathlib.Path("/proc") / str(pid) / "root")
            return pid

        check()
        yield check
    finally:
        os.close(handle)


class AndroidBoxOperations:
    """One device owner. A daemon restart keeps the lease, a reboot drops it."""

    THEMES = {"theme-dark": "yes", "theme-light": "no"}
    ACTIONS = set(THEMES) | {"claim", "check", "check-data", "release", "verify", "configure", "versions", "start-vanilla", "start-gapps",
                             "start-vanilla-camera", "start-gapps-camera", "delete-data", "stop", "freeze", "unfreeze"}

    def __init__(self, service, run=pathlib.Path("/run")):
        self.service = service
        self.run = run
        self.base = run / "appmage-android-box"

    def request(self, action, box_id, display, sender):
        import dbus
        import json
        self.service.authorize(sender, "org.appmage.android.use", session_agent=True)
        try:
            uid = self.service.sender_uid(sender)
            return json.dumps(self.transition(uid, str(action), str(box_id), str(display), sender))
        except TargetNotEmpty as error:
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.AndroidFilesWaiting"
            ) from error
        except (OSError, ValueError, KeyError, RuntimeError) as error:
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.AndroidUnavailable"
            ) from error

    def unit_state(self, unit):
        return self.service.run_command(
            ["/usr/bin/systemctl", "show", "-p", "ActiveState", "--value", unit], timeout=5
        )

    def idle(self):
        return all(self.unit_state(unit) in ("inactive", "failed") for unit in (
            "appmage-android-bootstrap.service", "waydroid-container.service"
        ))

    def stop_units(self):
        for unit in ("appmage-android-bootstrap.service", "waydroid-container.service"):
            if self.unit_state(unit) not in ("inactive", "failed"):
                self.service.run_command(["/usr/bin/systemctl", "stop", unit], timeout=60)

    def former_session_ended(self, owner):
        # Never reclaim on timeouts, a busy session or a daemon restart alone.
        if self.unit_state(f"user-session-server@{owner['uid']}.service") not in ("inactive", "failed"):
            return False
        try:
            (self.run / "user" / str(owner["uid"]) / owner["display"]).lstat()
            return False
        except FileNotFoundError:
            return True

    def transition(self, uid, action, box_id, display, sender):
        import stat
        import uuid
        package = action.removeprefix("remove:")
        removal = action.startswith("remove:") and len(package) <= 255 and re.fullmatch(
            r"[A-Za-z][A-Za-z0-9_]*(?:[.][A-Za-z][A-Za-z0-9_]*)+", package
        )
        move = action.startswith("move-folders:")
        folders = parse_folders(action[8:]) if action.startswith("folders:") else \
            parse_folders(action[13:]) if move else None
        if uid < 1000 or (action not in self.ACTIONS and not removal and not folders) or str(uuid.UUID(box_id)) != box_id:
            raise ValueError("Invalid Android Box request")
        if not re.fullmatch(r"wayland-[0-9]{1,6}", display):
            raise ValueError("Invalid Wayland display")
        self.base.mkdir(mode=0o700, exist_ok=True)
        lease = self.base / "owner.json"
        guard = android_data_guard(uid, self.run) if action == "claim" else nullcontext()
        with guard, (self.base / "lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            owner = json.loads(lease.read_text()) if lease.exists() else None
            foreign = owner is not None and (owner["uid"] != uid or owner["box"] != box_id)
            if foreign and (action != "claim" or not self.former_session_ended(owner)):
                raise PermissionError("Android is in use by another session")
            if action == "release":
                if not self.idle():
                    raise RuntimeError("Stop Android before releasing its owner")
                lease.unlink(missing_ok=True)
                return {"owned": False}
            socket = (self.run / "user" / str(uid) / display).lstat()
            if socket.st_uid != uid or not stat.S_ISSOCK(socket.st_mode):
                raise PermissionError("The active display does not belong to this user")
            identity = {"uid": uid, "box": box_id, "display": display,
                        "device": socket.st_dev, "inode": socket.st_ino}
            if foreign:
                self.stop_units()
            if owner != identity:
                if action != "claim" or not self.idle():
                    raise PermissionError("Android has no matching display lease")
                pending = lease.with_suffix(".pending")
                pending.write_text(json.dumps(identity))
                os.replace(pending, lease)
                return {"owned": True, "fresh": True}
            if action == "delete-data":
                if not self.idle():
                    raise RuntimeError("Stop Android before deleting its data")
                delete_android_data(uid, pathlib.Path(appmage_user_dirs.resolve(uid)["waydroid"]).parent)
                return {"deleted": True}
            if action == "check":
                ready = self.unit_state("waydroid-container.service") == "active"
                if not ready and self.idle():
                    raise RuntimeError("Android bootstrap did not start the container")
                from android_box_images import transfer_progress
                result = {"owned": True, "ready": ready}
                if not ready:
                    transfer = transfer_progress(pathlib.Path("/var/lib/waydroid/runtime"))
                    if transfer:
                        result["transfer"] = transfer
                return result
            if action == "check-data":
                # The device lease and display were validated above. A pending
                # mount is never authorization for any guest operation.
                try:
                    with owned_android_session(self.service, sender):
                        return {"ready": True}
                except AndroidDataMismatch:
                    return {"ready": False}
            if folders:
                with owned_android_session(self.service, sender) as check:
                    check()
                    listing = self.service.run_command([
                        "/usr/bin/lxc-attach", "-P", "/var/lib/waydroid/lxc", "-n", "waydroid",
                        "--clear-env", "--", "/system/bin/cmd", "package", "list", "packages",
                        "-U", "--user", "0", "com.android.providers.media.module",
                    ], timeout=10)
                    media = re.fullmatch(r"package:com[.]android[.]providers[.]media[.]module uid:(1[0-9]{4})", listing.strip())
                    if not media:
                        raise PermissionError("Cannot verify Android media provider")
                    if move:
                        result = mount_folders(uid, int(media[1]), folders, check, mode="move")
                        # Android's media index still lists the moved files at
                        # their old place; rescan once the folders are attached.
                        return {"moved": int(result.get("moved", 0)), "kept": int(result.get("kept", 0))}
                    mount_folders(uid, int(media[1]), folders, check)
                    if any(grant.get("standard") for grant in folders):
                        self.rescan_media(check)
                return {"folders": len(folders)}
            if removal or action in self.THEMES or action in ("configure", "versions"):
                with owned_android_session(self.service, sender) as check:
                    return self.guest_action(action, check)
            if action in ("verify", "freeze", "unfreeze"):
                with owned_android_session(self.service, sender):
                    if action != "verify":
                        self.service.run_command(["/usr/bin/waydroid", "container", action], timeout=20)
            elif action.startswith("start-") and self.idle():
                from .system_config import resolve_portal_url
                mirror = resolve_portal_url().rstrip("/") + "/artifacts/subsystems/ota"
                self.service.run_command([
                    "/usr/bin/systemd-run", "--no-block", "--collect",
                    "--unit=appmage-android-bootstrap.service", "--property=Type=exec",
                    "/usr/lib/appmage/appmage-android-box", action.split("-")[1].upper(), mirror,
                    "on" if action.endswith("-camera") else "off",
                ], timeout=10)
            elif action == "stop" and not self.idle():
                self.stop_units()
            return {"owned": True}

    def rescan_media(self, check):
        """Ask Android's media provider to index the shared folders. A failed
        scan never fails sharing: Android also indexes files as apps open them."""
        check()
        try:
            self.service.run_command([
                "/usr/bin/lxc-attach", "-P", "/var/lib/waydroid/lxc", "-n", "waydroid", "--clear-env", "--",
                "/system/bin/content", "call", "--uri", "content://media", "--method", "scan_volume",
                "--arg", "external_primary",
            ], timeout=120)
        except Exception as error:  # Best effort only.
            self.service.log.warning("Android media rescan failed: %s", type(error).__name__)

    def guest_action(self, action, check):
        """Fixed guest commands only. Recheck the guest identity for each attach."""
        def cmd(*arguments):
            check()
            return self.service.run_command([
                "/usr/bin/lxc-attach", "-P", "/var/lib/waydroid/lxc", "-n", "waydroid",
                "--clear-env", "--", "/system/bin/cmd", *arguments,
            ], timeout=30)

        if action in self.THEMES:
            mode = self.THEMES[action]
            cmd("uimode", "night", mode)
            if cmd("uimode", "night").strip() != "Night mode: " + mode:
                raise RuntimeError("Android did not confirm the requested appearance")
            return {"theme": action.removeprefix("theme-")}
        if action == "versions":
            listing = cmd("package", "list", "packages", "-3", "--show-versioncode", "--user", "0")
            # A partial parse would turn a guest error into apparent uninstallation.
            versions = {}
            for line in listing.splitlines():
                match = re.fullmatch(r"package:([A-Za-z0-9._]+)\s+versionCode:([0-9]{1,18})", line.strip())
                if not match or match[1] in versions:
                    raise RuntimeError("Invalid Android package inventory")
                versions[match[1]] = int(match[2])
            return {"versions": versions}
        if action == "configure":
            cmd("settings", "put", "secure", "show_ime_with_hard_keyboard", "0")
            for stream in range(1, 6):
                cmd("media_session", "volume", "--stream", str(stream), "--set", "15")
            return {"configured": True}
        if not action.startswith("remove:"):
            raise ValueError("Unsupported Android operation")
        package = action.removeprefix("remove:")
        paths = [line.removeprefix("package:").strip()
                 for line in cmd("package", "path", package).splitlines() if line.startswith("package:")]
        if not paths or any(not item.startswith("/data/app/") for item in paths):
            raise PermissionError("Only user-installed Android packages can be removed")
        result = cmd("package", "uninstall", "--user", "0", package)
        if result.strip() != "Success":
            raise RuntimeError("Android package removal failed")
        return {"removed": package}
