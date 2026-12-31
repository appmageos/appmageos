import fcntl
import grp
import hashlib
import json
import stat
import tempfile
import logging
import os
import pathlib
import pwd
import re
import shutil
import subprocess
import sys
import time
import ctypes
import uuid
from contextlib import ExitStack, contextmanager

import appmage_modes
import dbus

from . import (account_erase, account_fs, account_groups, account_journal, account_runtime, account_storage, administrators, agent_jobs,
                authorization, homed_record, owner_identity, password_check, removable_media_end, system_config)
from .android_box import android_data_guard
from appmage_storage_server import app_content

LOG = logging.getLogger("appmage-dbus-server.users")
FAILED = "org.appmage.Root1.Error.OperationFailed"
# homed states of an account nobody is using. "absent": its home folder has been set aside.
RESTING = {"inactive", "absent", "dirty"}
# How long a removal waits for a small erase to finish, so that it can say "erased".
ERASE_WAIT = 20
# systemd's range for home accounts (HOME_UID_MIN, HOME_UID_MAX).
HOMED_UIDS = range(60001, 60514)


def failed(message, name=FAILED):
    return dbus.exceptions.DBusException(message, name=name)


# As SystemRpc.js's DISPLAY_NAME: every account sees it, on the sign-in screen too.
NOT_IN_A_NAME = re.compile(r'[<>"\x00-\x1f\x7f-\x9f]')


def display_name(value):
    name = str(value or "")
    if len(name) > 256 or NOT_IN_A_NAME.search(name):
        raise failed('A name can\'t contain <, >, " or line breaks, or be longer than 256 characters.', "org.appmage.Root1.Error.InvalidArgument")
    return name


def error_name(error):
    return getattr(error, "name", None) or getattr(error, "get_dbus_name", lambda: None)()


def generate_password_hash(password):
    try:
        libcrypt = ctypes.CDLL("libcrypt.so.2")
        libcrypt.crypt_gensalt_ra.restype = ctypes.c_char_p
        libcrypt.crypt_gensalt_ra.argtypes = [ctypes.c_char_p, ctypes.c_ulong, ctypes.c_char_p, ctypes.c_int]
        s = libcrypt.crypt_gensalt_ra(None, 0, None, 0)
        libcrypt.crypt_ra.restype = ctypes.c_char_p
        libcrypt.crypt_ra.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_int)]
        cd_ptr = ctypes.c_void_p()
        cd_sz = ctypes.c_int(0)
        h = libcrypt.crypt_ra(password.encode(), s, ctypes.byref(cd_ptr), ctypes.byref(cd_sz))
        if h:
            return h.decode()
    except Exception:
        pass
    return subprocess.check_output(
        ["openssl", "passwd", "-6", "-stdin"], input=password, text=True
    ).strip()


USERNAME = re.compile(r"^[a-z_][a-z0-9_-]{0,30}$")
GROUPNAME = USERNAME
ALLOWED_SHELLS = {"/bin/bash", "/bin/sh", "/bin/zsh", "/usr/bin/zsh"}
PROTECTED_USERS = {"appmage", "root"}
UNCONFIRMED = homed_record.UNCONFIRMED
PROTECTED_GROUPS = {"wheel", "users", "root"}

# Home storage a new account may ask for (disk-encryption-and-home-storage.md §4, §5.5). Every
# new home is a systemd-homed "subvolume" home: a btrfs subvolume /home/<user>.homedir on /var's
# file system, sharing all of the drive's space with no fixed size. "directory" is what 0.2 made
# and stays valid for those homes. Data at rest is protected by the encrypted var partition on a
# protected install, not per home. An administrator may limit a home (set_home_limit, §5.7).
HOME_STORAGES = {"directory", "subvolume"}
DEFAULT_HOME_STORAGE = "subvolume"
GIB = 1024 ** 3
HOME_STATE = "/var/lib/systemd/home"
HOMES = "/home"
# A home folder limit (§5.7): at least 1 GiB, at most 64 TiB; homed applies it as a btrfs qgroup
# limit on the subvolume. Off (no diskSize) by default.
HOME_LIMIT_MIN_BYTES = 1 * GIB
HOME_LIMIT_MAX_BYTES = 64 * 1024 * GIB


# The installer's second, transient systemd-homed for the target disk
# (machine-groups-and-sync.md §22.5). homectl and homed both read
# SYSTEMD_HOME_DEBUG_SUFFIX to talk to org.freedesktop.home1.<suffix>; only
# root may own that name (org.appmage.installer-homed.conf).
INSTALLER_HOMED_SUFFIX = "appmageinstall"


# The live session's AppMage Account, carried into the
# installer's first person. Same path as the session reads it
# (system-ui-server helpers/account-carry-over.js CARRY_OVER_RELATIVE); keep the two the same.
CARRY_OVER_RELATIVE = ".config/appmage/pending/appmage-account.json"
SKELETON_SOURCE = "/etc/skel"
# tmpfs: the carried sign-in is never written to a disk outside the new home. Under /run/appmage,
# not /run itself (disk-encryption-and-home-storage.md §5.9): the installer daemon runs userctl with
# ProtectSystem=strict and ReadWritePaths=/etc /var /run/appmage, so /run is read-only there
# (mkdtemp failed with EROFS and every first home failed as internal-error, live 2026-12-17). The
# installer's own homed (another unit) and Root1 see the same host /run/appmage.
SKELETON_PARENT = "/run/appmage/home-skeletons"


# Files and portable settings saved while trying AppMageOS (installer step "What comes with you"):
# the folders below of the live home, and the settings file the session reads at first login
# (system-ui-server helpers/portable-settings-carry-over.js CARRIED_SETTINGS_RELATIVE; keep the two
# the same). The installer daemon checks the folder names, the source and the size
# (appmage-installerd carried_files); this only copies what it was given.
CARRY_FOLDERS = ("Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos")
CARRIED_SETTINGS_RELATIVE = ".config/appmage/pending/portable-settings.json"
CARRIED_SETTINGS_MAX_BYTES = 256 * 1024
TMPFS_MAGIC_NAME = "tmpfs"


def filesystem_type(path):
    """The file system type of PATH's mount (from /proc/self/mountinfo, matched by st_dev), or ""."""
    try:
        dev = os.stat(path).st_dev
        wanted = f"{os.major(dev)}:{os.minor(dev)}"
        with open("/proc/self/mountinfo", encoding="utf-8") as handle:
            for line in handle:
                fields = line.split()
                if len(fields) > 3 and fields[2] == wanted and " - " in line:
                    return line.split(" - ", 1)[1].split()[0]
    except OSError:
        pass
    return ""


def skeleton_parent_for(carry, default_parent):
    """Where the private skeleton goes. Files saved while trying live in the live home on the
    in-memory /var: the skeleton is made on that same file system so they are hard-linked, not
    copied (no second copy in RAM), and it is still memory only. A source on a disk (development
    images) gets the default tmpfs parent and plain copies, so the carried sign-in never lands
    on a disk outside the new home."""
    source = (carry or {}).get("home")
    folders = (carry or {}).get("folders") or []
    if not source or not folders or filesystem_type(source) != TMPFS_MAGIC_NAME:
        return default_parent
    for candidate in ("/var/lib/appmage", "/var/tmp"):
        try:
            if os.path.isdir(candidate) and os.stat(candidate).st_dev == os.stat(source).st_dev:
                return candidate
        except OSError:
            continue
    return default_parent


def _link_or_copy(source, target):
    try:
        os.link(source, target, follow_symlinks=False)
    except OSError:
        shutil.copy2(source, target, follow_symlinks=False)


def carry_tree(source, target):
    """Directories, regular files and symlinks (kept as links) of SOURCE under TARGET; sockets,
    pipes and devices are skipped. Returns the bytes taken over."""
    total = 0
    for directory, dirnames, filenames in os.walk(source, followlinks=False):
        relative = os.path.relpath(directory, source)
        destination = target if relative == "." else target / relative
        destination.mkdir(mode=0o700, parents=True, exist_ok=True)
        for name in list(dirnames):
            entry = pathlib.Path(directory) / name
            if entry.is_symlink():
                dirnames.remove(name)
                os.symlink(os.readlink(entry), destination / name)
        for name in filenames:
            entry = pathlib.Path(directory) / name
            info = entry.lstat()
            if stat.S_ISLNK(info.st_mode):
                os.symlink(os.readlink(entry), destination / name)
            elif stat.S_ISREG(info.st_mode):
                _link_or_copy(entry, destination / name)
                total += info.st_size
    return total


def carry_over_skeleton(account=None, *, carry=None, source=None, parent=None):
    """A private copy of the skeleton directory (root-only, on tmpfs) that also holds what the
    installer carries into the first person's home: the AppMage Account file, and (installer step
    "What comes with you") the folders saved while trying and the portable settings file, all
    0600/0700 or under a 0700 root. homed copies a skeleton into a new home while the home is
    open, chowned to the person (homework.c copy_skel: copy_tree_at(..., h->uid, gid, ...), then
    chown_recursive_directory), so it all exists only inside the home. No secret other than the
    carried sign-in ever goes in: the machine recovery key never enters a home
    (disk-encryption-and-home-storage.md §5.5). The caller removes the copy afterwards."""
    source = SKELETON_SOURCE if source is None else source
    default_parent = SKELETON_PARENT if parent is None else parent
    if parent is None and default_parent == SKELETON_PARENT:
        os.makedirs(SKELETON_PARENT, mode=0o700, exist_ok=True)
    root = pathlib.Path(tempfile.mkdtemp(prefix="appmage-first-home-skel-",
                                         dir=skeleton_parent_for(carry, default_parent) if parent is None else parent))
    try:
        if os.path.isdir(source):
            shutil.copytree(source, root, symlinks=True, dirs_exist_ok=True)
        os.chmod(root, 0o700)

        def private_file(relative, text):
            pending = root / pathlib.Path(relative).parent
            pending.mkdir(mode=0o700, parents=True, exist_ok=True)
            for directory in (pending.parent, pending):
                os.chmod(directory, 0o700)
            fd = os.open(root / relative, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as handle:
                handle.write(text)

        if isinstance(account, dict):
            data = {
                "schemaVersion": 1,
                "portalUrl": str(account.get("portalUrl") or "")[:300],
                "account": {key: str(account.get(key) or "")[:200] for key in ("email", "name", "subscriptionId")},
            }
            token = account.get("refreshToken")
            if isinstance(token, str) and token:
                data["refreshToken"] = token
                # "Join the computer you install": the first login joins it (account-carry-over.js).
                if account.get("joinAtInstall") is True:
                    data["joinAtInstall"] = True
            private_file(CARRY_OVER_RELATIVE, json.dumps(data) + "\n")
        carry = carry if isinstance(carry, dict) else {}
        home = carry.get("home")
        for name in carry.get("folders") or []:
            if name not in CARRY_FOLDERS or not home:
                continue
            folder = pathlib.Path(home) / name
            if folder.is_dir() and not folder.is_symlink():
                carry_tree(folder, root / name)
        settings = carry.get("settings")
        if isinstance(settings, dict) and settings:
            text = json.dumps({"schemaVersion": 1, "settings": settings}) + "\n"
            if len(text.encode()) <= CARRIED_SETTINGS_MAX_BYTES:
                private_file(CARRIED_SETTINGS_RELATIVE, text)
        return root
    except BaseException:
        shutil.rmtree(root, ignore_errors=True)
        raise


class UserOperations:
    def __init__(self, service, *, target_var=None):
        """target_var: the installer's mount of the target's /var. Only the
        root CLI sets it, and only while the installer homed (whose mount
        namespace maps that /var's home, record and key directories onto
        the usual paths) is the homed homectl talks to."""
        self.service = service
        self.target_var = pathlib.Path(target_var) if target_var else None

    def host_path(self, path):
        """PATH (an absolute path on the system that owns the account) as
        seen from here: under target_var in installer target mode."""
        path = pathlib.Path(path)
        if self.target_var is None:
            return path
        if path.is_relative_to("/home"):  # /home is a bind of /var/home
            return self.target_var / "home" / path.relative_to("/home")
        return self.target_var / path.relative_to("/var")

    @staticmethod
    def validate_username(value):
        username = str(value)
        if not USERNAME.fullmatch(username):
            raise dbus.exceptions.DBusException(
                "Invalid username.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        return username

    @staticmethod
    def validate_group(value):
        group = str(value)
        if not GROUPNAME.fullmatch(group):
            raise dbus.exceptions.DBusException(
                "Invalid group name.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        return group

    @staticmethod
    def parse_payload(raw_payload):
        try:
            payload = json.loads(str(raw_payload) or "{}")
        except Exception:
            raise dbus.exceptions.DBusException(
                "User operation payload must be JSON.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if not isinstance(payload, dict):
            raise dbus.exceptions.DBusException(
                "User operation payload must be an object.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        return payload

    @staticmethod
    def run(args, *, input_text=None, timeout=120, check=True):
        """Run a tool. Errors name the tool and its exit code only: child
        stdout/stderr and exception text never reach a caller or a log
        (they may echo a payload that holds a password)."""
        tool = pathlib.Path(str(args[0])).name
        try:
            completed = subprocess.run(
                args,
                input=input_text,
                text=True,
                capture_output=True,
                timeout=timeout,
                check=False,
            )
        except subprocess.TimeoutExpired:
            LOG.error("%s timed out after %ss", tool, timeout)
            raise dbus.exceptions.DBusException(
                f"{tool} timed out", name="org.appmage.Root1.Error.Timeout"
            ) from None
        if check and completed.returncode != 0:
            LOG.error("%s failed (exit %s)", tool, completed.returncode)
            raise dbus.exceptions.DBusException(
                f"{tool} failed (exit {completed.returncode})",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        return completed

    # These wait on homed, units and disks, so Root1 runs them outside its main loop.
    SLOW = ("create", "remove")

    def manage(self, action, username, raw_payload, sender):
        return self.begin(action, username, raw_payload, sender)()

    def begin(self, action, username, raw_payload, sender):
        """Check the request now; the returned call does the work. Who may ask was decided by
        authorization.user_manage, for this action and this account."""
        action = str(action)
        payload = self.parse_payload(raw_payload)
        username = self.validate_username(username)
        own = authorization.is_own_account(username, self.service.sender_uid(sender))
        operations = {
            "create": self.create,
            "remove": self.remove,
            "profile": self.update_profile,
            "privilege": self.update_privileges,
            "membership": self.update_membership,
            "password": self.change_own_password if own else self.update_password,
        }
        operation = operations.get(action)
        if operation is None:
            raise dbus.exceptions.DBusException(
                "Unsupported user operation.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        # A staged-identity resume and what the installer carries into the first person are for
        # the root-only installer CLI only.
        payload.pop("staged", None)
        payload.pop("appmageAccount", None)  # installer target mode only (create)
        payload.pop("carry", None)  # installer target mode only (create)
        return lambda: json.dumps({"success": True, "username": username, **operation(username, payload)})

    @staticmethod
    def is_system_group(group):
        """Groups of the system (render, video, ...) have a number below 1000; a person's own start there."""
        try:
            return grp.getgrnam(group).gr_gid < 1000
        except KeyError:
            return False

    def manage_group(self, action, group, sender):
        action = str(action)
        group = self.validate_group(group)
        if action == "create":
            self.run(["groupadd", "-f", group], timeout=30)
        elif action == "remove":
            if group in PROTECTED_GROUPS or self.is_system_group(group):
                raise dbus.exceptions.DBusException(
                    "Protected system groups cannot be deleted.",
                    name="org.appmage.Root1.Error.NotAuthorized",
                )
            self.run(["groupdel", group], timeout=30)
        else:
            raise dbus.exceptions.DBusException(
                "Unsupported group operation.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        return json.dumps({"success": True, "groupName": group})

    def create(self, username, payload, *, first_home=False):
        """Create a homed account: a subvolume home sharing the drive, with no size
        (disk-encryption-and-home-storage.md §4, §5.5). first_home is only for the local root CLI
        (appmage-userctl, run by the installer for the first person): it lets the carried AppMage
        Account into the new home."""
        if username in account_storage.RESERVED_GRAPHS:
            raise dbus.exceptions.DBusException(
                "That name belongs to a container storage pool.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        password = str(payload.get("password") or "")
        if not password or len(password) > 4096:
            raise dbus.exceptions.DBusException(
                "A valid password is required.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        shell = str(payload.get("shell") or "/bin/bash")
        if shell not in ALLOWED_SHELLS:
            raise dbus.exceptions.DBusException(
                "Unsupported login shell.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        real_name = display_name(payload.get("realName"))
        uid = payload.get("uid")
        if uid is not None and (not isinstance(uid, int) or uid < 1 or uid >= 65534):
            raise dbus.exceptions.DBusException(
                "Invalid user id.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        storage = self.storage_for(payload)
        password_hash = self.run(
            ["openssl", "passwd", "-6", "-stdin"], input_text=password, timeout=30
        ).stdout.strip()
        members = account_groups.groups_for(bool(payload.get("isAdmin")))
        # A new homed account gets a fresh identity even when its name and
        # numeric UID are reused. Never import the UUID from a caller.
        record = {
            "uuid": str(uuid.uuid4()),
            "userName": username,
            "realName": real_name,
            "shell": shell,
            "disposition": "regular",
            "storage": storage,
            "imagePath": self.image_path(username),
            "memberOf": members,
            "privileged": {"hashedPassword": [password_hash]},
            "secret": {"password": [password]},
        }
        if uid is not None:
            record["uid"] = uid

        # Never replace an existing account or home (found in review, 2026-12-13).
        # An existing record is resumed only when it is the one this caller
        # staged; otherwise the request is refused.
        existing = self.existing_record(username)
        if existing is not None:
            staged = payload.get("staged")
            if isinstance(staged, dict) and self.matches_staged(existing, staged, username):
                LOG.info("account %s already created by this provisioning; resuming", username)
                if self.target_var is None:
                    self.provision_user_storage(username)
                return {"resumed": True}
            raise dbus.exceptions.DBusException(
                f"An account named {username} already exists; it is left untouched.",
                name="org.appmage.Root1.Error.AlreadyExists",
            )
        # The installer's first person (target mode, or the portable USB's first home: both only
        # through the root CLI, manage() drops the field for Root1 callers): the live session's
        # AppMage Account goes into the home while homed creates it (carry_over_skeleton), and
        # nowhere else.
        account = payload.get("appmageAccount") if (self.target_var is not None or first_home) else None
        account = account if isinstance(account, dict) else None
        # And what comes with them from the live session (files saved while trying, portable
        # settings), checked by the installer daemon against the target's real free space. The
        # home shares the drive, so there is no home size to fit into.
        carry = payload.get("carry") if self.target_var is not None else None
        carry = dict(carry) if isinstance(carry, dict) else None
        skeleton = carry_over_skeleton(account, carry=carry) if (account or carry) else None
        if skeleton is not None:
            record["skeletonDirectory"] = str(skeleton)
        def make():
            try:
                self.run(
                    ["homectl", "create", "--identity=-", "--no-ask-password"],
                    input_text=json.dumps(record),
                    timeout=180,
                )
            finally:
                if skeleton is not None:
                    shutil.rmtree(skeleton, ignore_errors=True)

        if self.target_var is None and not first_home:
            self.create_empty(username, record, make)
            return {}
        # The first person of a new system: nobody was removed from it. A home homed does not
        # know (an earlier try that failed) is moved aside, never deleted.
        stamp = int(time.time())
        for leftover in (
            self.host_path(f"/home/{username}.homedir"),
            self.host_path(f"/var/lib/systemd/home/{username}.identity"),
        ):
            if leftover.exists():
                target = leftover.with_name(f".{leftover.name}.stale-{stamp}")
                LOG.warning("moving unregistered %s aside to %s", leftover, target)
                leftover.rename(target)
        make()
        if self.target_var is None:
            # In target mode the account is not in this system's user
            # database; the first boot runs this step (no secret needed).
            self.provision_user_storage(username)
        return {}

    def create_empty(self, username, record, make):
        """Create an account that gets nothing an earlier one left under its name or UID.

        The UID is chosen here, and it and the name are cleared before homed is asked: no account
        ever exists, not even for a moment, that could reach an earlier one's data. The "cleared"
        record says so, and nothing is cleared again after it: from then on, whatever has the
        name or the UID is the new person's own."""
        with self.account_change():
            self.settle_pending(username)
            uid = record["uid"] = self.free_uid(username, record.get("uid"))
            change = account_journal.new("creating", username, uid=uid, identity=uuid.UUID(record["uuid"]),
                                         real_name=record["realName"], leftover=True)
            self.save(change)
            try:
                self.clear_name(change)
                self.clear_uid(change)
                change["phase"] = "cleared"
                self.save(change)
                make()
                if pwd.getpwnam(username).pw_uid != uid:
                    raise ValueError("The new account has another UID")
                self.provision_user_storage(username)
            except Exception as error:
                LOG.error("The new account %s was not finished (%s)", username, type(error).__name__)
                change["phase"] = "undoing"
                self.save(change)
                # After a timeout homed may still be making it: looked at again later.
                if error_name(error) == "org.appmage.Root1.Error.Timeout" or not self.settle(change):
                    raise failed("The account could not be finished, and it could not be removed again yet. "
                                 "The computer removes it by itself.") from None
                if isinstance(error, dbus.exceptions.DBusException):
                    raise
                raise failed("The account was not created, because data of an earlier account could not "
                             "be set aside.") from None
            self.conclude(change)

    def free_uid(self, username, wanted=None):
        """A UID nobody has: homed and the user database both say so, and no open change names it.

        What is under it is cleared next, so anything short of a clear no counts as taken."""
        if wanted is not None:
            self.settle_pending(uid=wanted)
            if self._uid_is_free(wanted):
                return wanted
            raise failed("That user number is already used.", "org.appmage.Root1.Error.AlreadyExists")
        self.settle_pending()
        open_changes = {change.get("uid") for change in account_journal.pending(account_storage.VAR)}
        first = int.from_bytes(hashlib.sha256(username.encode()).digest()[:8], "big")
        for step in range(len(HOMED_UIDS)):
            uid = HOMED_UIDS[(first + step) % len(HOMED_UIDS)]
            if uid not in open_changes and self._uid_is_free(uid):
                return uid
        raise failed("This computer has no room for another account.")

    @staticmethod
    def _uid_is_free(uid):
        for lookup in (pwd.getpwuid, grp.getgrgid):
            try:
                lookup(uid)
                return False
            except KeyError:
                pass
        try:
            if owner_identity.homed_record_of(uid) is not None:
                return False
            account_storage.idle(uid)
        except owner_identity.IdentityUnavailable:
            raise failed("The account service doesn't answer. Try again in a moment.") from None
        except PermissionError:
            return False
        return True

    def clear_name(self, change):
        username = change["username"]
        system_config.drop_autologin(username, self.run)
        if account_storage.isolate(change, username=username, unregistered=True, save=self.save):
            change["leftoverName"] = username
            self.save(change)
        account_storage.forget_linger(username)

    def clear_uid(self, change):
        uid, username = change["uid"], change["username"]
        account_storage.idle(uid)
        with account_storage.account_use(uid, retiring=True):
            self._stop(uid, username)
            account_storage.isolate(change, uid=uid, username=None, save=self.save)
            owner_identity.end_assignments(uid, None, account_storage.VAR / "lib/appmage")
            account_runtime.forget(uid)

    # Account changes on the journal ---------------------------------------------------------

    @staticmethod
    @contextmanager
    def content_free(identity, wait=15):
        """app_content waits for its account lock without a deadline. Wait for it here, with one."""
        try:
            fd = os.open(app_content.ROOT / f"account-{identity.hex}", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            yield
            return
        try:
            deadline = time.monotonic() + wait
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("An application download of this account does not stop") from None
                    time.sleep(0.05)
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)
        yield

    @contextmanager
    def record_change(self, username):
        """Read an account's record, change it and write it back as one step. Without the lock, a change that
        read its record earlier would write back what another one has just changed."""
        with self.account_change():
            yield self.inspect_record(username)

    @staticmethod
    def storage_root():
        return account_storage.VAR / "lib/appmage/storage"

    @staticmethod
    def save(change):
        account_journal.write(account_storage.VAR, change)

    @staticmethod
    @contextmanager
    def account_change(wait=None):
        with ExitStack() as stack:
            try:
                stack.enter_context(account_storage.exclusive(wait=wait))
            except account_storage.Busy:
                raise failed("Another account is being changed. Try again in a moment.",
                             "org.appmage.Root1.Error.Busy") from None
            yield

    def account_now(self, change):
        """(is it still the account of this change, homed's state of it).

        Raises IdentityUnavailable when homed does not answer. That is never "it is gone"."""
        record = owner_identity.homed_record(change["username"])
        if record is None or owner_identity.normalize(record.get("uuid")) != owner_identity.normalize(change["uuid"]):
            return False, None
        local = (record.get("status") or {}).get(self.machine_id()) or {}
        return True, local.get("state")

    def ever_used(self, change):
        """Whether anybody has signed in to the account. homed counts every time a home is opened,
        and making one is not counted."""
        record = owner_identity.homed_record(change["username"]) or {}
        local = (record.get("status") or {}).get(self.machine_id()) or {}
        return bool(local.get("goodAuthenticationCounter") or local.get("lastGoodAuthenticationUSec"))

    def settle(self, change):
        """Finish or undo one change from what homed says about its account now.
        False: homed does not say yet, so it stays pending."""
        try:
            there, state = self.account_now(change)
        except owner_identity.IdentityUnavailable:
            LOG.warning("homed does not answer; the change of account %s stays open", change["username"])
            return False
        phase = change["phase"]
        if phase in ("moving", "finishing"):
            if not there:
                self.finish_removal(change)
            elif state in RESTING:
                self.undo_removal(change)
            else:
                return False
            return True
        if there and phase == "undoing" and state not in RESTING:
            return False  # somebody signed in to it: decided when they are out
        if there and (phase != "undoing" or self.ever_used(change)):
            # homed made it, so its name and UID were cleared before. Whatever is there now belongs to
            # the new person: nothing is moved, and an account somebody has used is never taken back.
            self.provision_user_storage(change["username"])
        elif there:
            # Nobody has ever signed in to it: the home is empty.
            self.run(["homectl", "remove", change["username"], "--no-ask-password"], timeout=120, check=False)
            try:
                if self.account_now(change)[0]:
                    return False
            except owner_identity.IdentityUnavailable:
                return False
        self.conclude(change)
        return True

    def settle_pending(self, username=None, uid=None):
        """Finish or undo what a crash, a power cut or a timeout left open. The account lock is held.

        With a name or a UID, an open change of it that cannot be settled stops the caller."""
        chosen = username is not None or uid is not None
        for change in account_journal.pending(account_storage.VAR):
            if chosen and not (username is not None and change["username"] == username
                               or uid is not None and change.get("uid") == uid):
                continue
            try:
                settled = self.settle(change)
            except Exception:  # noqa: BLE001 - one change must not stop the others
                LOG.exception("Could not settle the change of account %s", change["username"])
                settled = False
            if not settled and chosen:
                raise failed("An earlier change of this account is not finished yet. Try again in a moment.")

    def recover_changes(self):
        """At boot and when Root1 starts. True when nothing is left open."""
        if account_journal.pending(account_storage.VAR):
            with self.account_change(wait=300):
                self.settle_pending()
        started = True
        if any(account_erase.due(change) or (change["phase"] == "kept" and change.get("bytes") is None)
               for change in account_journal.final(account_storage.VAR)) or account_storage.unlisted():
            started = self.start_erase()  # from there the unit itself tries again, later each time
        return started and not account_journal.pending(account_storage.VAR)

    def start_erase(self):
        # The record says what to do, so a failure here only delays it to the next start.
        try:
            self.run(["systemctl", "start", "--no-block", account_erase.UNIT], timeout=30)
            return True
        except Exception:  # noqa: BLE001
            LOG.exception("The unit for the data of removed accounts did not start")
            return False

    def conclude(self, change):
        """The change is over. Data that was set aside gets its place in the list, or is erased."""
        target = change["target"]
        if not account_storage.retained(target):
            account_journal.remove(account_storage.VAR, change)
            return "none"
        erase = change["erase"] is True and change["phase"] == "finishing" and account_erase.ENABLED
        record = {key: change[key] for key in ("schemaVersion", "target", "username", "realName", "uid", "uuid", "erase")}
        if change["phase"] not in ("moving", "finishing"):
            record.update(username=change.get("leftoverName", ""), realName="", uuid=None)
        record.update(phase="erasing" if erase else "kept", createdAt=int(time.time() * 1000), bytes=None)
        self.save(record)
        self.start_erase()
        return record["phase"]

    @staticmethod
    def storage_for(payload):
        """The validated storage of a new home: "subvolume" unless "directory" is asked for.
        A size is never taken here: a home folder limit is an administrator's later choice
        (set_home_limit)."""
        storage = str(payload.get("storage") or DEFAULT_HOME_STORAGE)
        if storage not in HOME_STORAGES:
            raise dbus.exceptions.DBusException(
                "Unsupported home storage.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        return storage

    @staticmethod
    def image_path(username):
        return f"/home/{username}.homedir"

    @staticmethod
    def machine_id():
        try:
            return pathlib.Path("/etc/machine-id").read_text().strip()
        except OSError:
            return ""

    def existing_record(self, username):
        """homed's full record for USERNAME (top level plus this machine's
        binding), or None when homed doesn't know the account. Regular fields
        win; only the binding of this machine's ID fills gaps. Another
        machine's binding is never borrowed: a record carried from elsewhere
        (or made by the installer under the live system's ID) must match on
        its regular fields alone."""
        completed = self.run(["homectl", "inspect", username, "--json=short"], timeout=30, check=False)
        if completed.returncode != 0:
            return None
        try:
            record = json.loads(completed.stdout or "{}")
        except json.JSONDecodeError:
            record = {}
        if not isinstance(record, dict):
            return {}
        merged = {k: v for k, v in record.items() if k != "binding"}
        bindings = record.get("binding")
        own = bindings.get(self.machine_id()) if isinstance(bindings, dict) and self.machine_id() else None
        if isinstance(own, dict):
            for key, value in own.items():
                merged.setdefault(key, value)
        return merged

    @staticmethod
    def matches_staged(record, staged, username):
        """The existing account is the one the caller staged: same user name,
        uid, real name, storage and image path."""
        expected = {
            "userName": username,
            "uid": staged.get("uid"),
            "realName": staged.get("realName", ""),
            "storage": staged.get("storage"),
            "imagePath": staged.get("imagePath"),
        }
        if staged.get("userName") not in (None, username):
            return False
        return all(record.get(key, "" if key == "realName" else None) == value for key, value in expected.items())

    def homed_knows(self, username):
        return self.run(
            ["homectl", "inspect", username, "--json=short"], timeout=30, check=False
        ).returncode == 0

    def removal_identity(self, username, states=("inactive",)):
        record = self.existing_record(username) or {}
        status = record.get("status") or {}
        local = status.get(self.machine_id()) or {}
        uid = record.get("uid")
        if (record.get("userName") != username or record.get("realm")
                or type(uid) is not int or not 1000 <= uid < 65534
                or (states is not None and local.get("state") not in states)
                or pwd.getpwnam(username).pw_uid != uid or pwd.getpwuid(uid).pw_name != username):
            raise ValueError("Expected an inactive local account")
        identity = uuid.UUID(str(record.get("uuid")))
        if not identity.int:
            raise ValueError("Invalid account UUID")
        return uid, identity

    def home_state(self, username):
        """homed's state of USERNAME's home on this machine ("inactive",
        "deactivating", "active", ...), or None when homed does not know it."""
        try:
            record = self.existing_record(username) or {}
        except (OSError, ValueError, dbus.exceptions.DBusException):
            return None
        status = record.get("status")
        local = status.get(self.machine_id()) if isinstance(status, dict) else None
        return local.get("state") if isinstance(local, dict) else None

    def logind_user_state(self, uid):
        """logind's state of UID: "active"/"online" while a session is open,
        "closing" while it ends, None when logind has no such user."""
        completed = self.run(["loginctl", "show-user", str(int(uid)), "-p", "State", "--value"], timeout=10, check=False)
        return (completed.stdout or "").strip() or None if completed.returncode == 0 else None

    def remove(self, username, payload=None):
        """Remove an account. Its data is kept, root only, unless payload["erase"] is true.

        Returns {"data": "none" | "kept" | "erased" | "erasing"}."""
        username = self.validate_username(username)
        if username in PROTECTED_USERS or self.target_var is not None:
            raise failed("Protected system account cannot be deleted.", "org.appmage.Root1.Error.NotAuthorized")
        erase = (payload or {}).get("erase", False)
        if type(erase) is not bool:
            raise failed("Invalid erase choice.", "org.appmage.Root1.Error.InvalidArgument")
        if erase:
            if self.service is None:  # the root helper: no D-Bus caller was checked
                agent_jobs.refuse_self()
            self.refuse_while_off()
        with self.account_change():
            self.settle_pending(username)
            target, outcome = self._remove(username, erase)
        if outcome == "erasing" and self._erased_within(target, ERASE_WAIT):
            outcome = "erased"
        return {"data": outcome}

    @staticmethod
    def _erased_within(target, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if account_journal.get(account_storage.VAR, target) is None:
                return True
            time.sleep(0.25)
        return False

    def _stop_lingering(self, uid, username):
        """Nobody is signed in, but the account's services run on (enable-linger). End them.
        Returns whether it did."""
        if self.logind_user_state(uid) != "lingering":
            return False
        self.run(["loginctl", "disable-linger", str(uid)], timeout=30)
        self.run(["loginctl", "terminate-user", str(uid)], timeout=30, check=False)
        deadline = time.monotonic() + 60
        while (self.logind_user_state(uid) is not None or self.home_state(username) != "inactive") \
                and time.monotonic() < deadline:
            time.sleep(0.25)
        return True

    def _remove(self, username, erase):
        change, uid, lingering = None, None, False
        try:
            uid, identity = self.removal_identity(username, None)
            administrators.keep_one(username, owner_identity.homed_record(username), self.machine_id())
            lingering = self._stop_lingering(uid, username)
            if self.removal_identity(username) != (uid, identity):
                raise ValueError("Account changed before removal")
            account_storage.idle(uid)
            # Everything that can be refused is refused before anything changes.
            account_storage.check(uid, username)
            with account_storage.account_use(uid, retiring=True), \
                    android_data_guard(uid, account_storage.RUN, backup=True):
                change = account_journal.new(
                    "moving", username, uid=uid, identity=identity, erase=erase,
                    real_name=str((self.existing_record(username) or {}).get("realName") or ""))
                change["autologin"] = system_config.autologin_of(username)
                self.save(change)
                self._take_away(change, uid, identity)
                return change["target"], self.finish_removal(change)
        except Exception as error:
            if change is not None and change["phase"] == "finishing":
                # homed has let the account go. What is left is done by recover_changes().
                LOG.exception("The removal of %s is not tidied up yet", username)
                return change["target"], "erasing" if erase else "kept"
            # A client that timed out proves nothing: homed may still be at it. Looked at again later.
            timeout = error_name(error) == "org.appmage.Root1.Error.Timeout"
            if change is not None and not timeout:
                try:
                    self.settle(change)
                except Exception:  # noqa: BLE001 - it stays pending; the first error is the one to report
                    LOG.exception("The removal of %s stays open", username)
            if lingering and not timeout:
                self.run(["loginctl", "enable-linger", str(uid)], timeout=30, check=False)
            self._refuse(username, error)

    def _refuse(self, username, error):
        if isinstance(error, dbus.exceptions.DBusException):
            raise error
        if isinstance(error, (account_runtime.StillRunning, RuntimeError)):
            raise failed(f"{error}. Nothing was removed.".replace("..", ".")) from None
        if not isinstance(error, (KeyError, OSError, ValueError, owner_identity.IdentityUnavailable)):
            raise error
        LOG.warning("Account removal refused (%s)", type(error).__name__)
        state = self.home_state(username)
        detail = f" (its home is {state})" if state and state != "inactive" else ""
        raise failed("Sign out the user and verify the account identity and private storage before "
                     f"removal{detail}.") from None

    def _stop(self, uid, username):
        """Nothing of the account runs or stays open. Its programs end first, so that none holds a disk open."""
        account_runtime.stop(uid, username, self.storage_root(), self.run)
        if left := removable_media_end.close_for_removal(uid):
            raise account_runtime.StillRunning(left)

    def _take_away(self, change, uid, identity):
        """Stop what runs, set the data aside, then ask homed to forget the account."""
        username = change["username"]
        self._stop(uid, username)
        account_storage.isolate(change, uid=uid, username=username, strict=True, save=self.save)
        app_content.begin_retirement(identity)
        # The writes may have waited for storage. Never ask for the removal of a different or
        # newly active home.
        account_storage.idle(uid)
        if self.removal_identity(username, RESTING) != (uid, identity):
            raise ValueError("Account changed before removal")
        account_runtime.quiet(uid, username, self.storage_root(), self.run)
        # Automatic login names the account, and would sign a new one in.
        system_config.drop_autologin(username, self.run)
        removed = self.run(["homectl", "remove", username, "--no-ask-password"], timeout=120, check=False)
        if removed.returncode != 0:
            # Removal carries no secret, so homed's own words are safe to pass on.
            said = [line.strip() for line in (removed.stderr or "").splitlines() if line.strip()]
            raise failed(said[-1][:300] if said else f"homectl remove failed (exit {removed.returncode})")
        try:
            there, _ = self.account_now(change)
        except owner_identity.IdentityUnavailable:
            there = True
        if there:
            raise failed("The removal is not confirmed yet. The computer finishes it by itself.",
                         "org.appmage.Root1.Error.Timeout")

    def finish_removal(self, change):
        """homed has let the account go. From here nothing is ever given back, and a failed
        cleanup never makes the caller try again. Safe to repeat after a crash."""
        if change["phase"] != "finishing":
            # homed does not sync its own removal. After a power cut the account would be back, with
            # its app content retired for ever (found on a real machine, 2026-12-18).
            var = account_fs.trusted(account_storage.VAR)
            try:
                account_fs.sync_filesystem(var)
            finally:
                os.close(var)
            change["phase"] = "finishing"
            self.save(change)
        uid, username, identity = change["uid"], change["username"], uuid.UUID(change["uuid"])
        for what, step in (
            ("device applications", lambda: self.retire_content(identity)),
            ("drive and sync assignments", lambda: self.still_its_uid(uid, identity) and
             owner_identity.end_assignments(uid, identity, account_storage.VAR / "lib/appmage")),
            ("runtime files", lambda: self.still_its_uid(uid, identity) and account_runtime.forget(uid)),
            ("automatic login", lambda: system_config.drop_autologin(username, self.run)),
        ):
            try:
                step()
            except Exception:  # noqa: BLE001 - creation clears all of this again before it hands out the UID
                LOG.exception("Cleanup of %s is incomplete for account %s", what, identity)
        account_storage.forget_linger(username)
        return self.conclude(change)

    @staticmethod
    def still_its_uid(uid, identity):
        """False when a removal that is finished late finds its UID with the next account already.
        That account's creation cleared the UID; what is under it now is its own."""
        record = owner_identity.homed_record_of(uid)
        return record is None or owner_identity.normalize(record.get("uuid")) == identity.hex

    def retire_content(self, identity):
        with self.content_free(identity):
            app_content.retire_account(identity)

    def undo_removal(self, change):
        """The account still exists: it gets everything back."""
        left = account_storage.restore(change)
        identity = uuid.UUID(change["uuid"])
        with self.content_free(identity):
            try:
                app_content.cancel_retirement(identity)
            except FileNotFoundError:
                pass
        if change.get("autologin"):
            system_config.set_autologin(change["autologin"], self.run)
        if left:
            change["erase"] = False
            self.conclude(change)
        else:
            account_journal.remove(account_storage.VAR, change)

    # Data of removed accounts ---------------------------------------------------------------

    @staticmethod
    def refuse_while_off():
        if not account_erase.ENABLED:
            raise failed("Erasing an account's data isn't available yet. Nothing was removed.",
                         "org.appmage.Root1.Error.NotAvailable")

    @staticmethod
    def is_administrator(uid):
        return authorization.is_administrator(uid)

    def removed_accounts(self):
        """Every account whose data is still here: for the list in Settings, Storage."""
        shown = ("target", "username", "realName", "createdAt", "bytes")
        return [{**{key: change.get(key) for key in shown}, "erasing": change["phase"] == "erasing",
                 "failed": account_erase.stopped(change)}
                for change in account_journal.final(account_storage.VAR)]

    def erase_removed(self, target):
        """Erase one kept entry. The caller has been authorized as an administrator."""
        if self.service is None:
            agent_jobs.refuse_self()
        self.refuse_while_off()
        with self.account_change():
            try:
                change = account_journal.get(account_storage.VAR, target)
            except ValueError:
                change = None
            if change is None or change["phase"] not in account_journal.FINAL:
                raise failed("There is no kept data with this name.", "org.appmage.Root1.Error.NotFound")
            if change["phase"] != "erasing" or change.get("failures"):
                self.save({**change, "phase": "erasing", "erase": True, "failures": 0})
        self.start_erase()
        return {"data": "erased" if self._erased_within(target, ERASE_WAIT) else "erasing"}

    def inspect_record(self, username):
        output = self.run(
            [
                "homectl",
                "inspect",
                username,
                "--json=short",
                "--export-format=minimal",
            ],
            timeout=30,
        ).stdout
        try:
            return json.loads(output)
        except json.JSONDecodeError as error:
            raise dbus.exceptions.DBusException(
                f"Invalid systemd-homed record: {error}",
                name="org.appmage.Root1.Error.OperationFailed",
            )

    @staticmethod
    def forget_wrong_passwords(username):
        """After a new password: the wrong ones that PAM counted lock nobody out any more. Never a failure."""
        try:
            subprocess.run(["faillock", "--user", username, "--reset"], timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            LOG.warning("The wrong passwords counted for %s were not cleared", username)

    def update_record(self, username, record, *, new_password=False):
        """NEW_PASSWORD: the record holds a new one. Only then is it dated, and the wrong ones counted so far are forgotten."""
        clean = dict(record)
        clean.pop("signature", None)
        clean.pop("binding", None)
        clean.pop("status", None)
        clean.pop("secret", None)
        now_usec = int(time.time() * 1_000_000)
        clean["lastChangeUSec"] = now_usec
        if new_password:
            clean["lastPasswordChangeUSec"] = now_usec

        priv_key_path = f"{HOME_STATE}/local.private"
        pub_key_path = f"{HOME_STATE}/local.public"

        if os.path.exists(priv_key_path) and os.path.exists(pub_key_path):
            full_record = homed_record.signed(clean, priv_key_path, pub_key_path)

            # The binding can be the only place of the account's UID: a record that can't be read stops the change.
            identity_file = pathlib.Path(priv_key_path).with_name(f"{username}.identity")
            if identity_file.exists():
                existing = json.loads(identity_file.read_text())
                if "binding" in existing:
                    full_record["binding"] = existing["binding"]
            homed_record.write_private(identity_file, json.dumps(full_record, indent=8).encode())

            embedded = {key: value for key, value in full_record.items() if key != "binding"}
            try:
                homed_record.write_embedded(pathlib.Path(HOMES) / f"{username}.homedir/.identity",
                                            json.dumps(embedded, indent=8).encode())
            except FileNotFoundError:
                pass
            except OSError as error:  # homed copies the newer record from /var/lib/systemd/home at the next sign-in
                LOG.warning("The record inside %s's home folder was not written: %s", username, error)

            try:
                subprocess.run(["systemctl", "restart", "systemd-homed.service"], timeout=30)
            except (OSError, subprocess.TimeoutExpired):  # the record is written: from here on nothing is a failure
                LOG.warning("systemd-homed takes long to start again after a change of %s", username)
            if new_password:
                self.forget_wrong_passwords(username)
            self.wait_for_homed(username, now_usec)
            return

        self.run(
            ["homectl", "update", username, "--identity=-", "--no-ask-password"],
            input_text=json.dumps(clean),
            timeout=120,
        )

    @staticmethod
    def wait_for_homed(username, changed, wait=30):
        """Return once homed gives the record written at CHANGED. Until then the caller keeps the account
        lock: the next change would still count on the older record."""
        deadline = time.monotonic() + wait
        while True:
            try:
                record = owner_identity.homed_record(username) or {}
                if (record.get("lastChangeUSec") or 0) >= changed:  # newer: the person's own change came right after
                    return
            except owner_identity.IdentityUnavailable:
                pass  # it is starting
            if time.monotonic() >= deadline:
                raise dbus.exceptions.DBusException(
                    "The change of this account is not confirmed yet. Look at the account again in a moment.", name=UNCONFIRMED)
            time.sleep(0.2)

    def update_profile(self, username, payload):
        with self.account_change():
            return self._update_profile(username, payload)

    def _update_profile(self, username, payload):
        try:
            record = self.inspect_record(username)
            if "realName" in payload:
                record["realName"] = display_name(payload.get("realName"))
            if payload.get("shell") is not None:
                shell = str(payload["shell"])
                if shell not in ALLOWED_SHELLS:
                    raise dbus.exceptions.DBusException(
                        "Unsupported login shell.",
                        name="org.appmage.Root1.Error.InvalidArgument",
                    )
                record["shell"] = shell
            self.update_record(username, record)
            return {}
        except Exception as problem:
            if isinstance(problem, dbus.exceptions.DBusException) and problem.get_dbus_name() == UNCONFIRMED:
                raise
            args = ["usermod"]
            if "realName" in payload:
                real_name = display_name(payload.get("realName"))
                args.extend(["-c", real_name])
            if payload.get("shell") is not None:
                shell = str(payload["shell"])
                if shell not in ALLOWED_SHELLS:
                    raise dbus.exceptions.DBusException(
                        "Unsupported login shell.",
                        name="org.appmage.Root1.Error.InvalidArgument",
                    )
                args.extend(["-s", shell])
            if len(args) > 1:
                args.append(username)
                self.run(args, timeout=30)
            return {}

    def update_privileges(self, username, payload):
        if username in PROTECTED_USERS:
            raise dbus.exceptions.DBusException(
                "Protected account privileges cannot be changed.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        with self.record_change(username) as record:
            memberships = set(record.get("memberOf") or [])
            if bool(payload.get("isAdmin")):
                memberships.update(account_groups.ADMINISTRATOR_GROUPS)
            else:
                administrators.keep_one(username, record, self.machine_id())
                memberships.difference_update(account_groups.ADMINISTRATOR_GROUPS)
            record["memberOf"] = sorted(memberships)
            self.update_record(username, record)
        return {}

    def update_membership(self, username, payload):
        group = self.validate_group(payload.get("group", ""))
        enabled = bool(payload.get("enabled"))
        if username in PROTECTED_USERS and group == "wheel" and not enabled:
            raise dbus.exceptions.DBusException(
                "Cannot remove a protected account from wheel.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        if enabled and group in account_groups.REFUSED_GROUPS:
            raise dbus.exceptions.DBusException(
                "This group gives access to the whole computer and is not for people.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        with self.record_change(username) as record:
            if group == administrators.ROLE and not enabled:
                administrators.keep_one(username, record, self.machine_id())
            memberships = set(record.get("memberOf") or [])
            (memberships.add if enabled else memberships.discard)(group)
            record["memberOf"] = sorted(memberships)
            self.update_record(username, record)
        return {}

    def change_own_password(self, username, payload):
        """One's own password: only with the current one, checked by homed or by PAM."""
        password = str(payload.get("password") or "")
        current = str(payload.get("currentPassword") or payload.get("oldPassword") or "")
        if not current:
            raise dbus.exceptions.DBusException("Your current password is required.",
                                                name="org.appmage.Root1.Error.InvalidArgument")
        try:
            self.inspect_record(username)
        except Exception:  # noqa: BLE001 - not a homed account: PAM checks the password
            checked = password_check.verify(username, current)
            if checked == password_check.UNAVAILABLE:
                raise failed("The password could not be checked. Nothing was changed.") from None
            if checked != password_check.CORRECT:
                raise dbus.exceptions.DBusException("The password is not correct.",
                                                    name="org.appmage.Root1.Error.BadSecret") from None
        return self.update_password(username, {"password": password, "currentPassword": current})

    def update_password(self, username, payload):
        with self.account_change():
            return self._update_password(username, payload)

    def _update_password(self, username, payload):
        # A password is set from the plaintext typed on this machine only; a hash from elsewhere is
        # never accepted (passwords never sync, machine-groups-and-sync.md section 10).
        password = str(payload.get("password") or "")
        current_password = str(payload.get("currentPassword") or payload.get("oldPassword") or "")
        if not password:
            raise dbus.exceptions.DBusException(
                "A password is required.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if len(password) > 4096:
            raise dbus.exceptions.DBusException(
                "Password is too long.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        password_hash = generate_password_hash(password)

        # 1. If user is managed by systemd-homed
        is_homed = False
        try:
            self.inspect_record(username)
            is_homed = True
        except Exception:
            is_homed = False

        if is_homed:
            if current_password and password:
                return self.change_homed_password(username, password, current_password)
            # An administrator resets another person's password (or, from the login screen, an
            # administrator their own with this computer's recovery key, disk_protection.py): a
            # record update, since no new home is encrypted with its password
            # (disk-encryption-and-home-storage.md §5.5).
            if str(self.inspect_record(username).get("storage")) in ("luks", "fscrypt"):
                # A home made before whole-var encryption (a 0.2 development LUKS image home) is still
                # encrypted with its password: a hash written here would lock its owner out of
                # their files. They change it themselves, with their current password.
                raise dbus.exceptions.DBusException(
                    "This home folder is encrypted: its password can only be changed with the current password.",
                    name="org.appmage.Root1.Error.EncryptedHome")
            try:
                record = self.inspect_record(username)
                privileged = record.setdefault("privileged", {})
                privileged["hashedPassword"] = [password_hash]
                self.update_record(username, record, new_password=True)
                return {}
            except Exception as err:
                if isinstance(err, dbus.exceptions.DBusException) and err.get_dbus_name() == UNCONFIRMED:
                    raise  # the new password may be set by now
                raise dbus.exceptions.DBusException(
                    f"Failed to update homed password: {err}",
                    name="org.appmage.Root1.Error.OperationFailed",
                )

        # 2. Standard unix user in /etc/passwd
        self.run(["usermod", "-p", password_hash, username], timeout=30)
        self.forget_wrong_passwords(username)
        return {}

    @staticmethod
    def home1_manager():
        bus = dbus.SystemBus()
        return dbus.Interface(bus.get_object("org.freedesktop.home1", "/org/freedesktop/home1"),
                              "org.freedesktop.home1.Manager")

    @staticmethod
    def home1_error(err, fallback):
        """A caller-safe error for a home1 failure: its name only, never its
        message (which may quote a record)."""
        name = err.get_dbus_name() if isinstance(err, dbus.exceptions.DBusException) else ""
        if name in ("org.freedesktop.home1.BadPassword", "org.freedesktop.home1.BadPasswordAndNoToken"):
            return dbus.exceptions.DBusException("The password is not correct.",
                                                 name="org.appmage.Root1.Error.BadSecret")
        if name == "org.freedesktop.home1.HomeBusy" or name == "org.freedesktop.home1.TooManyOperations":
            return dbus.exceptions.DBusException("The home folder is busy; try again in a moment.",
                                                 name="org.appmage.Root1.Error.Busy")
        if name == "org.freedesktop.home1.AuthenticationRateLimit" or name.endswith("RateLimit"):
            return dbus.exceptions.DBusException("Too many attempts; wait a minute and try again.",
                                                 name="org.appmage.Root1.Error.RateLimited")
        return dbus.exceptions.DBusException(fallback, name="org.appmage.Root1.Error.OperationFailed")

    def change_homed_password(self, username, password, current_password):
        """Change a homed password the person knows: homed checks the current one."""
        manager = self.home1_manager()
        try:
            manager.ChangePasswordHome(username, json.dumps({"password": [password]}),
                                       json.dumps({"password": [current_password]}))
        except dbus.exceptions.DBusException as err:
            LOG.warning("home1.ChangePasswordHome failed for %s: %s", username, err.get_dbus_name())
            raise self.home1_error(err, "The password could not be changed.") from None
        return {}

    # --- home folder limits (disk-encryption-and-home-storage.md §5.7) -------------------------

    def set_home_limit(self, username, raw_payload, sender, *, quota=None):
        """An administrator limits (or stops limiting) one person's home folder. Off by default.
        The btrfs limit is set here and noted as diskSize in the record: homed changes a size only with
        the person's own password, which an administrator doesn't have. The file system must be on simple
        quotas first (quota.ensure_simple), never full qgroups. Only subvolume homes can be limited (a 0.2
        directory home has no subvolume)."""
        username = self.validate_username(username)
        payload = self.parse_payload(raw_payload)
        size = payload.get("bytes")
        if size is not None and (isinstance(size, bool) or not isinstance(size, int)
                                 or size < HOME_LIMIT_MIN_BYTES or size > HOME_LIMIT_MAX_BYTES):
            raise dbus.exceptions.DBusException(
                "A home folder limit is a whole number of bytes, at least 1 GB.",
                name="org.appmage.Root1.Error.InvalidArgument")
        size = None if size is None else (size // GIB) * GIB
        with self.account_change():
            record = self.existing_record(username)
            if record is None:
                raise dbus.exceptions.DBusException("No such account.", name="org.appmage.Root1.Error.NotFound")
            if record.get("storage") != "subvolume":
                raise dbus.exceptions.DBusException(
                    "This home folder can't be limited (it was made before limits existed).",
                    name="org.appmage.Root1.Error.HomeLimitsUnavailable")
            used = ((record.get("status") or {}).get(self.machine_id()) or {}).get("diskUsage")
            if size is not None and isinstance(used, int) and size < used:
                # The person could save nothing at once, the files of their next sign-in included.
                raise dbus.exceptions.DBusException(
                    "This person already uses more than that. Nothing was changed.",
                    name="org.appmage.Root1.Error.HomeLimitBelowUse")
            if quota is None:
                from . import home_quota as quota
            home = pathlib.Path(HOMES) / f"{username}.homedir"
            before = record.get("diskSize")
            if size is not None:
                quota.ensure_simple("/var")
            # Without quotas nothing is limited: then only the record says so. When it can't be told, btrfs is asked.
            counts = size is not None or (before is not None and quota.mode("/var") != quota.OFF)
            try:
                if counts:
                    quota.limit(home, size)
                if size == before:
                    return {"diskSize": size}
                record = self.inspect_record(username)
                record.pop("diskSize", None)
                if size is not None:
                    record["diskSize"] = size
                self.update_record(username, record)
            except Exception as problem:
                if counts and not (isinstance(problem, dbus.exceptions.DBusException) and problem.get_dbus_name() == UNCONFIRMED):
                    # What Settings shows and what counts stay the same; a limit that timed out may count by now.
                    try:
                        quota.limit(home, before)
                    except dbus.exceptions.DBusException:
                        LOG.error("the earlier home folder limit of %s could not be set again", username)
                raise
        LOG.info("audit: home folder limit of %s set to %s by uid %s", username,
                 "off" if size is None else f"{size // GIB} GiB",
                 self.service.sender_uid(sender) if sender is not None else None)
        return {"diskSize": size}

    def provision_user_storage(self, username):
        # Root never writes into a homed home. The standard folders and the
        # ~/.config/containers/storage.conf pointer to the store below are made at
        # every login by the person (appmage-home-layout, from appmage-home-data@):
        # writing them here into the inactive subvolume, chowned to the real UID,
        # mixed owners under homed's idmapped "nobody" owner and the home could
        # never be activated again (EOVERFLOW on .identity, test VM 2026-12-17).
        user = pwd.getpwnam(username)
        self.allocate_subids(username)
        parent = account_storage.VAR / "lib/appmage/containers"
        storage = parent / username
        if username in account_storage.RESERVED_GRAPHS:
            raise PermissionError("Reserved container storage name")
        appmage_modes.folder(parent, 0o711)
        try:
            storage.mkdir(mode=0o700)
        except FileExistsError:
            info = storage.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != user.pw_uid:
                raise PermissionError("Container storage belongs to another account")
        else:
            os.chown(storage, user.pw_uid, user.pw_gid)
        storage.chmod(0o700)

    @staticmethod
    def _existing_ids(path):
        """The IDs that exist where this runs, as (start, end): all of them on a computer, fewer in a container.
        Pieces that adjoin stay apart: the kernel maps a range only from inside one of them."""
        ranges = []
        for line in path.read_text(encoding="ascii").splitlines():
            start, _, count = map(int, line.split())
            ranges.append((start, start + count))
        return ranges

    @staticmethod
    def allocate_subids(username, *, etc=pathlib.Path("/etc"), proc=pathlib.Path("/proc/self")):
        """Append only missing mappings, of IDs that exist here. Existing rootless layers depend on their order."""
        username = UserOperations.validate_username(username)
        owner = pwd.getpwnam(username)
        aliases = {username, str(owner.pw_uid)}
        # Shared by live boot, Root1 and first-boot provisioning. The lock is a
        # file only root can open: anyone can take a lock on /etc itself.
        with account_storage.exclusive("subids"):
            UserOperations._allocate_subids(username, aliases, etc, proc)

    @staticmethod
    def _allocate_subids(username, aliases, etc, proc):
        directory = os.open(etc, os.O_DIRECTORY | os.O_RDONLY)
        try:
            highest = 100000
            missing, existing = {}, {}
            for name, ids in (("subuid", "uid_map"), ("subgid", "gid_map")):
                path = etc / name
                existing[path] = UserOperations._existing_ids(proc / ids)
                try:
                    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                except FileNotFoundError:
                    source = ""
                else:
                    with os.fdopen(fd) as stream:
                        info = os.fstat(fd)
                        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                                or info.st_mode & 0o022 or info.st_nlink != 1):
                            raise PermissionError(f"Unsafe {name} file")
                        source = stream.read()
                entries = []
                for line in source.splitlines():
                    if not line.strip() or line.lstrip().startswith("#"):
                        continue
                    fields = line.split(":")
                    if (len(fields) != 3 or not fields[0] or
                            not all(re.fullmatch("[0-9]{1,10}", f) for f in fields[1:])):
                        raise ValueError(f"Invalid {name} entry")
                    start, count = map(int, fields[1:])
                    end = start + count
                    if not start or not count or end > 0xffffffff:
                        raise ValueError(f"Invalid {name} range")
                    entries.append((start, end, fields[0] in aliases))
                    # The image's own entry for root lies outside what a container has: nothing there is in the way.
                    if any(start < b and end > a for a, b in existing[path]):
                        highest = max(highest, end)
                own = [(a, b) for a, b, ours in entries if ours]
                if not own:
                    missing[path] = source
                    continue
                for a, b in own:
                    if sum(x < b and y > a for x, y, _ in entries) != 1:
                        raise ValueError(f"Overlapping {name} mapping for {username}")
                if sum(b - a for a, b in own) < 65536:
                    raise ValueError(f"Insufficient {name} mapping for {username}")

            start = ((highest + 65535) // 65536) * 65536
            if any(not any(a <= start and start + 65536 <= b for a, b in existing[path]) for path in missing):
                raise OverflowError("No subordinate ID range available")
            for path, source in missing.items():
                # Never expose a partial file. If interrupted between the two
                # renames, a retry preserves the surviving map.
                fd, temporary = tempfile.mkstemp(dir=etc, prefix=f".{path.name}.")
                try:
                    with os.fdopen(fd, "w") as output:
                        output.write(source)
                        if source and not source.endswith("\n"):
                            output.write("\n")
                        output.write(f"{username}:{start}:65536\n")
                        output.flush()
                        os.fchmod(fd, 0o644)
                        os.fsync(fd)
                    os.replace(temporary, path)
                    os.fsync(directory)
                finally:
                    pathlib.Path(temporary).unlink(missing_ok=True)
        finally:
            os.close(directory)


CLI_ERRORS = {
    "org.appmage.Root1.Error.InvalidArgument": (2, "invalid-request"),
    "org.appmage.Root1.Error.AlreadyExists": (3, "account-exists"),
    "org.appmage.Root1.Error.OperationFailed": (4, "operation-failed"),
    "org.appmage.Root1.Error.Timeout": (5, "timeout"),
}


def cli_create(username, raw_payload):
    """Entry point for `appmage-userctl create USER` (root only, payload on
    stdin). The one homed record builder for every account: Root1's
    SystemRpc path and the local CLI path share UserOperations.create.
    Failures print a fixed class and exit with its code (2 invalid request,
    3 account exists, 4 a tool failed, 5 timeout, 1 anything else); never
    the payload, a child's output or exception text."""
    try:
        target_var = os.environ.get("APPMAGE_HOME_TARGET_VAR") or None
        if target_var and os.environ.get("SYSTEMD_HOME_DEBUG_SUFFIX") != INSTALLER_HOMED_SUFFIX:
            # Target mode against the live system's own homed would create
            # the account on the wrong system.
            raise dbus.exceptions.DBusException(
                "Target mode needs the installer homed.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        ops = UserOperations(service=None, target_var=target_var)
        username = ops.validate_username(username)
        payload = ops.parse_payload(raw_payload)
        # The installer's first person (on the target, or the portable USB's
        # live /var: the installer sets firstHome) may carry the live session's
        # AppMage Account in. Root-only: Root1 callers never reach this path.
        first_home = payload.pop("firstHome", False) is True or bool(target_var)
        ops.create(username, payload, first_home=first_home)
        return 0
    except dbus.exceptions.DBusException as error:
        code, label = CLI_ERRORS.get(getattr(error, "name", None) or getattr(error, "get_dbus_name", lambda: None)(), (1, "internal-error"))
    except Exception as error:  # noqa: BLE001 - CLI boundary
        # The class and, for an OS error, the system's own text ("Read-only file system"): never
        # the exception's message, which may quote the payload.
        # (disk-encryption-and-home-storage.md §5.9: the class and errno, never a payload).
        reason = getattr(error, "strerror", None) if isinstance(error, OSError) else None
        number = getattr(error, "errno", None) if isinstance(error, OSError) else None
        detail = f"errno {number}, {reason}" if number is not None and reason else reason
        code, label = 1, f"internal-error ({type(error).__name__}{': ' + detail if detail else ''})"
    LOG.error("appmage-userctl create failed: %s", label)
    sys.stderr.write(f"appmage-userctl create failed: {label}\n")
    return code


def cli_change(action, username, raw_payload):
    """Entry point for `appmage-userctl profile|privilege|membership|password USER` (root only, the payload on
    stdin): the same change, with the same rules, as Root1's UserManage. A failure prints one line: Root1's own
    words, never the payload; exit 1."""
    try:
        ops = UserOperations(service=None)
        username = ops.validate_username(username)
        payload = ops.parse_payload(raw_payload)
        {"profile": ops.update_profile, "privilege": ops.update_privileges,
         "membership": ops.update_membership, "password": ops.update_password}[action](username, payload)
        return 0
    except dbus.exceptions.DBusException as error:
        message = (error.get_dbus_message() if hasattr(error, "get_dbus_message") else None) or str(error)
    except Exception as error:  # noqa: BLE001 - CLI boundary; the text could quote the payload
        message = f"The account was not changed ({type(error).__name__})."
    sys.stderr.write(f"{message}\n")
    return 1


def cli_provision_storage(username, raw_payload):
    """Entry point for `appmage-userctl provision-storage USER` (root only,
    {"staged": {...}} on stdin). The first boot after the installer created
    the home (machine-groups-and-sync.md §22.5): homed must know the account
    as exactly the staged identity and report its home "inactive" on this
    machine (image present, activatable at login; not absent, dirty or
    active); then subids and container storage are set up. No password is
    involved. Exit codes as cli_create (3: the account is missing, not the
    staged one, or its home is not activatable)."""
    try:
        ops = UserOperations(service=None)
        username = ops.validate_username(username)
        payload = ops.parse_payload(raw_payload)
        staged = payload.get("staged")
        existing = ops.existing_record(username)
        if not isinstance(staged, dict) or existing is None or not ops.matches_staged(existing, staged, username):
            raise dbus.exceptions.DBusException(
                f"No staged account named {username}.",
                name="org.appmage.Root1.Error.AlreadyExists",
            )
        status = existing.get("status")
        own = status.get(ops.machine_id()) if isinstance(status, dict) else None
        if not isinstance(own, dict) or own.get("state") != "inactive":
            raise dbus.exceptions.DBusException(
                f"The home of {username} is not ready to activate.",
                name="org.appmage.Root1.Error.AlreadyExists",
            )
        ops.provision_user_storage(username)
        return 0
    except dbus.exceptions.DBusException as error:
        code, label = CLI_ERRORS.get(getattr(error, "name", None) or getattr(error, "get_dbus_name", lambda: None)(), (1, "internal-error"))
    except Exception as error:  # noqa: BLE001 - CLI boundary
        number = getattr(error, "errno", None) if isinstance(error, OSError) else None
        code, label = 1, f"internal-error ({type(error).__name__}{f': errno {number}' if number is not None else ''})"
    LOG.error("appmage-userctl provision-storage failed: %s", label)
    sys.stderr.write(f"appmage-userctl provision-storage failed: {label}\n")
    return code


# homed states a home passes through after its person signs out, before it is
# "inactive" and removable (homed's HomeState names).
HOME_CLOSING_STATES = {"active", "deactivating", "activating", "authenticating", "passwd", "updating", "fixating", "locked"}


def cli_recover():
    """Entry point for appmage-account-recovery.service: before anybody can sign in, finish or
    undo the account change a crash or a power cut left open."""
    try:
        ops = UserOperations(service=None)
        ops.recover_changes()
        done = not account_journal.pending(account_storage.VAR)
    except dbus.exceptions.DBusException as error:
        LOG.error("Account changes are not settled yet: %s", error)
        done = False
    return 0 if done else 1


def cli_remove(username, raw_payload="", *, ops=None, wait_seconds=60, sleep=time.sleep, clock=time.monotonic):
    """Entry point for `appmage-userctl remove USER` (root only, {"erase": true} on stdin to
    erase the data too; without it everything is kept). A home that
    homed is still closing after its person signed out is waited for (up to
    WAIT_SECONDS), then removed. A person still signed in is refused at once.
    A failure prints one line with the real reason (Root1's or homed's text and
    the home's state), never a traceback or an empty message; exit 1."""
    ops = ops or UserOperations(service=None)
    deadline = clock() + wait_seconds
    try:
        payload = UserOperations.parse_payload(raw_payload.strip() or "{}")
    except dbus.exceptions.DBusException as error:
        sys.stderr.write(f"{error}\n")
        return 2
    while True:
        try:
            sys.stdout.write(json.dumps({"success": True, **ops.remove(username, payload)}) + "\n")
            return 0
        except dbus.exceptions.DBusException as error:
            failure = error
        state = ops.home_state(username)
        try:
            uid = pwd.getpwnam(username).pw_uid
        except KeyError:
            uid = None
        signed_in = uid is not None and ops.logind_user_state(uid) in ("active", "online")
        if state in HOME_CLOSING_STATES and not signed_in and clock() < deadline:
            sleep(2)
            continue
        message = (failure.get_dbus_message() if hasattr(failure, "get_dbus_message") else None) or str(failure) or type(failure).__name__
        if signed_in:
            message = f"{username} is still signed in; sign them out first."
        elif state and state != "inactive" and "its home is" not in message:
            message = f"{message} (its home is {state})"
        sys.stderr.write(f"{message}\n")
        return 1

