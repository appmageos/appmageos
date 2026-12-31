"""Mount installed app images.

A private installation keeps its EROFS image in the
person's own store (``$XDG_DATA_HOME/appmage/apps/<id>/versions/<slot>/image.erofs``)
with fs-verity enabled at install: the file is immutable and every read of it
is checked against its Merkle tree by the kernel. Callers pass only
``{id, slot, verityDigest}``:

* the package's signed description, kept beside the image, is verified here
  (``signed_artifacts.verify_package``) and must name this app and this digest. A
  description without a signature (a developer's own setting) mounts for the person
  who has it and never becomes device content;

* the image path is derived from the caller's UID (never passed in) and opened
  once, walking from ``/`` without following any symbolic link; it must be a
  regular file owned by them, at most 2 GiB, with an EROFS superblock;
* a device image requires a separate, root-owned Store grant for the active
  account UUID, exact app, slot and digest. No caller path or object ID;
* ``FS_IOC_MEASURE_VERITY`` on that same descriptor must report a sha256
  fs-verity digest equal to ``verityDigest`` (a file without verity is refused);
* that same inode is mounted (source ``/proc/self/fd/<n>`` through mount(2) in
  this process, no re-resolution by path) read-only, ``nodev``, ``nosuid`` at
  ``/run/appmage/apps/<uid>/<id>@<slot>``.

Changes come only from the verified session agent (``app-image-mount`` /
``app-image-unmount``, the same typed path as every other user operation) and
polkit ``org.appmage.apps.mount``; reading the caller's own mounts is direct.
"""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
import ctypes
import ctypes.util
import errno
import fcntl
import json
import os
import pwd
import re
import stat
import struct
import subprocess
import tempfile
import threading
from uuid import UUID, uuid5

from appmage_storage_server import app_content
from appmage_storage_server import account_identity
import appmage_user_dirs

from . import shared_app_storage, signed_artifacts
from .lanes import on_main


def active_account(uid, bus):
    """The signed-in account of UID. The bus belongs to the main loop (lanes.py); the store's own worker
    brings a private one."""
    return on_main(lambda: account_identity.active_account(uid, bus))


ID_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9_-]*){2,}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
MAX_ID = 120
MAX_SLOT = 1_000_000
MAX_IMAGE = 2 * 1024 * 1024 * 1024
MAX_DESCRIPTION = 17 * 1024 * 1024  # creations/AppImage.js MAX_ENVELOPE and this computer's own two fields
DESCRIPTION = "package.json"
ASSET_ID = re.compile(r"[a-z0-9][a-z0-9-]{1,47}")
THEME_ID = re.compile(r"[a-z0-9][a-z0-9.-]{1,63}")
MAX_ASSET = 256 * 1024
EROFS_MAGIC = 0xE0F5E1E2
RUN = "/run/appmage/apps"
UMOUNT = "/usr/bin/umount"
OPTIONS = "ro,nodev,nosuid"
ROOT_UID = 0  # tests run unprivileged and set their own UID

# linux/fsverity.h
FS_IOC_MEASURE_VERITY = 0xC0046686
FS_VERITY_HASH_ALG_SHA256 = 1
# linux/mount.h
MS_RDONLY, MS_NOSUID, MS_NODEV = 1, 2, 4


class Refused(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _result(**values):
    return json.dumps({"ok": True, **values}, separators=(",", ":"))


def _refusal(code, message):
    return json.dumps({"ok": False, "code": code, "error": message}, separators=(",", ":"))


def store_roots(uid):
    """The caller's own app store: its session's data home from the one resolver (appmage_user_dirs.py)."""
    return [os.path.join(appmage_user_dirs.resolve(uid)["data"], "appmage", "apps")]


def parse(payload_json, need_digest=True):
    try:
        payload = json.loads(payload_json)
    except (TypeError, ValueError):
        raise Refused("INVALID_INPUT", "The request is not JSON.")
    if not isinstance(payload, dict):
        raise Refused("INVALID_INPUT", "The request must be an object.")
    unknown = set(payload) - {"id", "slot", "verityDigest"}
    if unknown:
        raise Refused("INVALID_INPUT", f"Unknown fields: {', '.join(sorted(unknown))}.")
    app_id = payload.get("id")
    slot = payload.get("slot")
    if not isinstance(app_id, str) or len(app_id) > MAX_ID or not ID_PATTERN.fullmatch(app_id):
        raise Refused("INVALID_INPUT", "id: a reverse-DNS app id.")
    if app_id.lower().startswith("org.appmage."):
        raise Refused("INVALID_INPUT", "System apps are not mounted from packages.")
    if isinstance(slot, bool) or not isinstance(slot, int) or not 1 <= slot <= MAX_SLOT:
        raise Refused("INVALID_INPUT", "slot: the installed version number.")
    digest = payload.get("verityDigest")
    if need_digest and (not isinstance(digest, str) or not HEX64.fullmatch(digest)):
        raise Refused("INVALID_INPUT", "verityDigest: the image's fs-verity digest from the signed package.")
    return app_id, slot, digest


def open_no_follow(path):
    """Open an absolute path as a file, walking from / without following any symbolic link."""
    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
    parts = [p for p in path.split("/") if p]
    fd = os.open("/", flags | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            nxt = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = nxt
        # Inspect the inode without opening a device or waiting for a FIFO.
        pinned = os.open(parts[-1], os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
        try:
            if not stat.S_ISREG(os.fstat(pinned).st_mode):
                raise Refused("NOT_ALLOWED", "Expected a regular image file.")
            return os.open(f"/proc/self/fd/{pinned}", os.O_RDONLY | os.O_CLOEXEC)
        finally:
            os.close(pinned)
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR):
            raise Refused("NOT_ALLOWED", "The image path contains a symbolic link.")
        if app_content.unreadable(error):
            raise _damaged() from None
        raise Refused("NOT_FOUND", "The installed image was not found.")
    finally:
        os.close(fd)


def measure_verity(fd):
    """The file's fs-verity digest (hex), or None when verity is not enabled on it."""
    buf = bytearray(struct.pack("<HH", 0, 64) + bytes(64))
    try:
        fcntl.ioctl(fd, FS_IOC_MEASURE_VERITY, buf, True)
    except OSError as error:
        if error.errno in (errno.ENODATA, errno.EOPNOTSUPP, errno.ENOTTY):
            return None
        raise
    algorithm, size = struct.unpack_from("<HH", buf)
    if algorithm != FS_VERITY_HASH_ALG_SHA256 or size != 32:
        raise Refused("NOT_ALLOWED", "The image's fs-verity hash is not sha256.")
    return bytes(buf[4:4 + size]).hex()


def _check_image(fd, owner):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        raise Refused("NOT_ALLOWED", "The image is not a regular file.")
    if info.st_uid != owner:
        raise Refused("NOT_ALLOWED", "Unexpected image owner.")
    if not 2048 <= info.st_size <= MAX_IMAGE:
        raise Refused("NOT_ALLOWED", "The image size is out of range.")
    if os.pread(fd, 4, 1024) != EROFS_MAGIC.to_bytes(4, "little"):
        raise Refused("NOT_ALLOWED", "The image is not an EROFS file system.")


def _damaged():
    return Refused("APP_DAMAGED", "The app's files are damaged; install it again.")


def _check_digest(fd, expected):
    measured = measure_verity(fd)
    if measured is None:
        raise Refused("NO_VERITY", "The image has no fs-verity; reinstall the app.")
    if measured != expected:
        raise Refused("DIGEST_MISMATCH", "The image differs from its signed fs-verity digest.")
    return True


def _seal_image(fd):
    _check_image(fd, ROOT_UID)
    _seal_content(fd)


def _seal_content(fd):
    fcntl.ioctl(fd, 0x40806685, struct.pack("<IIIIQIIQ88x", 1, FS_VERITY_HASH_ALG_SHA256,
                                         4096, 0, 0, 0, 0, 0))
    app_content.commit(fd)


def publish_store_image(grant, *, authorize, blocks):
    """Internal worker entry after provider signature and entitlement checks."""
    if grant.provider != "store":
        raise Refused("NOT_ALLOWED", "Unexpected provider.")
    if grant.obj.format == "asset":
        _asset_generation(grant)
        prepare = _seal_content
    else:
        parse(json.dumps({"id": grant.app_id, "slot": grant.slot, "verityDigest": grant.verification}))
        if grant.obj.format != "erofs" or not 2048 <= grant.obj.size <= MAX_IMAGE:
            raise Refused("NOT_ALLOWED", "Unexpected image grant.")
        prepare = _seal_image
    app_content.publish(grant, authorize=authorize, blocks=blocks, prepare=prepare,
                        verify=lambda fd, _: _check_digest(fd, grant.verification))


def _device_image(stack, uid, app_id, slot, digest, bus):
    """Resolve a root-owned approval, never a peer's files or a user path."""
    account = active_account(uid, bus)
    if account is None:
        raise Refused("NOT_FOUND", "No authorized image for this account.")
    try:
        grant = app_content.lookup("store", app_id, slot, account.identity)
        if grant.obj.format != "erofs" or grant.verification != digest:
            raise Refused("DIGEST_MISMATCH", "The image does not match the approved generation.")
        return stack.enter_context(approved_image(account, grant, bus))
    except app_content.Damaged:
        # Only after the account's own grant was found, so this tells nothing
        # about apps other accounts have.
        raise _damaged() from None
    except app_content.Busy:
        raise Refused("BUSY", "The app's files are in use. Try again in a moment.") from None
    except (OSError, ValueError, TypeError, AttributeError):
        raise Refused("NOT_FOUND", "No authorized image for this account.") from None


def _description(fd, uid, what, **expected):
    """The verified description read from FD, a file of UID. The caller keeps FD open."""
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or not 0 < info.st_size <= MAX_DESCRIPTION:
        raise Refused("NOT_ALLOWED", "Unexpected package description.")
    data = os.pread(fd, MAX_DESCRIPTION, 0)
    try:
        return signed_artifacts.verify_package(data, **expected)
    except signed_artifacts.SignedArtifactError as error:
        raise Refused("BAD_SIGNATURE", f"The {what} is not the signed one: {error}.") from None


def _signed_image(path, uid, app_id, digest, **expected):
    """What the description beside an app's image says, when it names this app and this digest."""
    fd = open_no_follow(os.path.join(os.path.dirname(path), DESCRIPTION))
    try:
        body = _description(fd, uid, "app", id=app_id, **expected)
    finally:
        os.close(fd)
    image = body.get("image")
    if not isinstance(image, dict) or image.get("verityDigest") != digest:
        raise Refused("DIGEST_MISMATCH", "The image differs from its signed fs-verity digest.")
    return body


def _signed_asset(path, uid, grant):
    """Desktop content is one file of a package: its signed description lists that file's hash and size."""
    fd = open_no_follow(os.path.join(os.path.dirname(path), DESCRIPTION))
    try:
        _, kind, content_id, _ = grant.app_id.split(":")
        body = _description(fd, uid, "desktop content", id=content_id, kind=kind)
    finally:
        os.close(fd)
    files = body.get("files")
    if not isinstance(files, list) or not any(
            isinstance(item, list) and item[1:] == [grant.obj.sha256, grant.obj.size] for item in files):
        raise Refused("DIGEST_MISMATCH", "The content is not a file of its signed package.")


def open_image(uid, app_id, slot, *, staging=False):
    """The caller's image as (open fd, its path), checked: in their store, theirs, regular, EROFS."""
    directory = f"{slot}.installing" if staging else str(slot)
    last = None
    for root in store_roots(uid):
        try:
            path = os.path.join(root, app_id, "versions", directory, "image.erofs")
            fd = open_no_follow(path)
        except Refused as refused:
            last = refused
            if refused.code == "NOT_ALLOWED":
                raise
            continue
        try:
            _check_image(fd, uid)
        except BaseException:
            os.close(fd)
            raise
        return fd, path
    raise last or Refused("NOT_FOUND", "The installed image was not found.")


def _asset_key(kind, content_id, generation, slot, size):
    pattern = THEME_ID if kind == "theme" else ASSET_ID
    if (kind not in ("theme", "widget", "applet", "experience")
            or not pattern.fullmatch(content_id) or type(slot) is not int or slot != 1
            or not 0 < size <= MAX_ASSET or not re.fullmatch("[0-9a-f]{32}", generation)):
        raise ValueError("Invalid desktop content")
    # Never a mountable app ID. Old and new generations may coexist until
    # the private pointer changes. No client pathname reaches Root1.
    return f"asset:{kind}:{content_id}:{generation}"


def _asset_generation(grant):
    _, kind, content_id, generation = grant.app_id.split(":")
    if grant.app_id != _asset_key(kind, content_id, generation, grant.slot, grant.obj.size):
        raise ValueError("Invalid desktop grant")
    return generation


def content_request(payload, account):
    """Only the trusted Store installer can submit a verified generation."""
    try:
        if not isinstance(payload, str) or len(payload) > 512:
            raise ValueError
        data = json.loads(payload)
        if not isinstance(data, dict):
            raise ValueError
        asset = "assetKind" in data
        kind = data.pop("assetKind", None)
        if set(data) != {"operation", "id", "slot", "verityDigest", "sha256", "size", "generation"}:
            raise ValueError
        operation = data["operation"]
        if operation not in ("publish", "retire", "verify") or not re.fullmatch("[0-9a-f]{32}", data["generation"]):
            raise ValueError
        obj = app_content.Object("asset" if asset else "erofs", data["sha256"], data["size"])
        if asset:
            slot, digest = data["slot"], data["verityDigest"]
            app_id = _asset_key(kind, data["id"], data["generation"], slot, obj.size)
            if not HEX64.fullmatch(digest):
                raise ValueError
        else:
            app_id, slot, digest = parse(json.dumps({k: data[k] for k in ("id", "slot", "verityDigest")}))
            if not 2048 <= obj.size <= MAX_IMAGE:
                raise ValueError
        installation = uuid5(account.identity, "store:" + app_id)
        binding = app_content.Binding(account.identity, installation, uuid5(
            installation, f"{slot}:" + UUID(hex=data["generation"]).hex))
        return operation, app_content.Grant("store", app_id, slot, binding, obj, digest)
    except (TypeError, ValueError, RecursionError):
        raise Refused("INVALID_INPUT", "Expected a signed Store generation.") from None


@contextmanager
def approved_image(account, grant, bus):
    def approved(*_):
        return (grant.binding.account == account.identity and
                app_content.lookup("store", grant.app_id, grant.slot, account.identity) == grant)

    with app_content.lease(grant.obj, grant.binding, authorize=approved,
                           verify=lambda fd, _: _check_digest(fd, grant.verification)) as fd:
        if grant.obj.format == "erofs":
            _check_image(fd, ROOT_UID)
        elif grant.obj.format != "asset":
            raise Refused("NOT_ALLOWED", "Unexpected content format.")
        # Check homed again after any wait on the object lock, outside the
        # lock. Launch and delta reads must reject stale login identities.
        if active_account(account.uid, bus) != account or not approved():
            raise PermissionError("Content unavailable")
        yield fd


def change_content(account, operation, grant, bus):
    """Worker thread only. Reconfirm the account after lock waits."""
    # verified-by: _signed_image or _signed_asset, before publish_store_image
    def authorized(candidate):
        return candidate == grant and active_account(account.uid, bus) == account

    if operation == "retire":
        app_content.retire(grant, authorize=authorized)
    elif operation == "verify":
        with approved_image(account, grant, bus):
            pass
    elif operation == "publish":
        # Require the caller's own sealed source even on a duplicate. This
        # operation cannot be used as a device-wide digest lookup.
        if grant.obj.format == "asset":
            base = os.path.dirname(store_roots(account.uid)[0])
            path = os.path.join(base, "store", "assets", _asset_generation(grant), "payload")
            fd = open_no_follow(path)
        else:
            fd, path = open_image(account.uid, grant.app_id, grant.slot, staging=True)
        try:
            # Device content is always signed.
            if grant.obj.format == "asset":
                _signed_asset(path, account.uid, grant)
            else:
                image = _signed_image(path, account.uid, grant.app_id, grant.verification)["image"]
                if (image.get("sha256"), image.get("size")) != (grant.obj.sha256, grant.obj.size):
                    raise Refused("DIGEST_MISMATCH", "The staged image differs from the signed one.")
            info = os.fstat(fd)
            if grant.obj.format == "asset" and (info.st_uid != account.uid or info.st_nlink != 1):
                raise Refused("NOT_ALLOWED", "Expected a private staged asset.")
            _check_digest(fd, grant.verification)
            if os.fstat(fd).st_size != grant.obj.size:
                raise Refused("DIGEST_MISMATCH", "The staged size differs from the signed image.")

            def blocks():
                while block := os.read(fd, 1024 * 1024):
                    yield block

            publish_store_image(grant, authorize=authorized, blocks=blocks)
        finally:
            os.close(fd)
    else:
        raise Refused("INVALID_INPUT", "Unknown content operation.")
    return _result()


def user_gid(uid):
    try:
        return pwd.getpwuid(uid).pw_gid
    except KeyError:
        raise Refused("NOT_ALLOWED", "Unknown user.")


def mountpoint(uid, app_id, slot):
    return os.path.join(RUN, str(uid), f"{app_id}@{slot}")


def is_mounted(target):
    try:
        with open("/proc/self/mountinfo", encoding="utf-8") as handle:
            for line in handle:
                fields = line.split()
                if len(fields) > 4 and fields[4].replace("\\040", " ") == target:
                    return True
    except OSError:
        pass
    return False


def mounts_of(uid):
    prefix = os.path.join(RUN, str(uid)) + "/"
    out = []
    try:
        with open("/proc/self/mountinfo", encoding="utf-8") as handle:
            for line in handle:
                fields = line.split()
                if len(fields) > 4 and fields[4].startswith(prefix):
                    name = fields[4][len(prefix):]
                    app_id, _, slot = name.rpartition("@")
                    out.append({"id": app_id, "slot": int(slot) if slot.isdigit() else slot, "path": fields[4], "options": fields[5]})
    except OSError:
        pass
    return out


def _ensure_dir(path, mode):
    os.makedirs(path, mode=mode, exist_ok=True)  # shared-mode: set below, once it is proven to be root's
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != ROOT_UID:
        raise Refused("NOT_ALLOWED", f"{path} is not a root-owned directory.")
    os.chmod(path, mode)


_LIBC = None


def mount_fd(fd, target):
    """mount(2) the open, measured file itself: /proc/self/fd/<fd> resolves to this very inode
    in this process (mount(8) would canonicalise it back to a path and reopen it)."""
    global _LIBC
    if _LIBC is None:
        _LIBC = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    source = f"/proc/self/fd/{fd}".encode()
    if _LIBC.mount(source, target.encode(), b"erofs", MS_RDONLY | MS_NODEV | MS_NOSUID, None) != 0:
        err = ctypes.get_errno()
        raise Refused("MOUNT_FAILED", f"mount: {os.strerror(err)}")


def _source_path(target):
    # This state must outlive a Root1 restart, but never a reboot.
    return os.path.join(RUN, ".sources", os.path.basename(os.path.dirname(target)) + "-" + os.path.basename(target))


def _mount_identity(target, identity):
    fd = os.open(target, os.O_PATH | os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as lines:
            for line in lines:
                if line.startswith("mnt_id:"):
                    return json.dumps([int(line.split()[1]), *identity])
        raise OSError("Missing kernel mount ID")
    finally:
        os.close(fd)


def _remember_source(target, identity):
    marker = _source_path(target)
    parent = os.path.dirname(marker)
    _ensure_dir(parent, 0o700)
    with tempfile.NamedTemporaryFile(mode="w", dir=parent, delete=False) as handle:
        temporary = handle.name
        try:
            handle.write(_mount_identity(target, identity))
            handle.flush()
            os.replace(temporary, marker)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)


def _same_source(target, identity):
    try:
        with open(_source_path(target), encoding="ascii") as record:
            return record.read(512) == _mount_identity(target, identity)
    except (OSError, ValueError):
        return False


class AppImageOperations:
    def __init__(self, service):
        self.service = service
        self._sources = {}
        self._writers = threading.BoundedSemaphore(2)

    def recover_at_start(self):
        def worker():
            try:
                failures = app_content.recover_accounts()
            except FileNotFoundError:
                return
            except OSError:
                failures = 1
            if failures:
                self.service.log.event("warning", "app_image.recovery", "Device content recovery incomplete", failures=failures)

        threading.Thread(target=worker, name="store-recovery", daemon=True).start()
        return False

    def _guard(self, sender, callback):
        uid = self.service.sender_uid(sender)
        if uid == 0:
            return _refusal("NOT_ALLOWED", "App images are mounted for a person's session, not for root.")
        try:
            return callback(uid)
        except Refused as refused:
            self.service.log.event("warning", "app_image.refused", str(refused), actorUid=uid, code=refused.code)
            return _refusal(refused.code, str(refused))

    def update_source(self, payload, sender):
        """The verified agent gets one read-only image, never a directory or a path."""
        import dbus
        account = active_account(self.service.sender_uid(sender), self.service.bus)
        if account is not None:
            try:
                operation, grant = content_request(payload, account)
                if operation == "verify":
                    with approved_image(account, grant, self.service.bus) as fd:
                        # Independent read descriptor. An update in flight can
                        # finish reading even if the last pin is retired.
                        source = os.open(f"/proc/self/fd/{fd}", os.O_RDONLY | os.O_CLOEXEC)
                        try:
                            return dbus.types.UnixFd(source)
                        finally:
                            os.close(source)
            except (Refused, OSError, ValueError, TypeError):
                pass
        raise dbus.exceptions.DBusException("No approved update source.",
                                           name="org.appmage.Root1.Error.NotAuthorized")

    def content(self, payload, sender, reply):
        uid = self.service.sender_uid(sender)
        account = active_account(uid, self.service.bus)
        if account is None:
            reply(_refusal("NO_ACCOUNT", "An active persistent account is required."))
            return
        try:
            operation, grant = content_request(payload, account)
        except Refused as exc:
            reply(_refusal(exc.code, str(exc)))
            return
        # The machine setting decides (OS default, admin override); a provider
        # is on by default only once it passed the release gate. Existing pins
        # remain usable when it is off.
        if operation == "publish" and not shared_app_storage.is_enabled("store"):
            reply(_refusal("PRIVATE_ONLY", "This device uses private installations."))
            return
        if not self._writers.acquire(blocking=False):
            reply(_refusal("BUSY", "Another installation is using device storage."))
            return

        from gi.repository import GLib
        import dbus

        def worker():
            try:
                # A worker uses only blocking homed queries. Attaching its
                # private connection to Root1's GLib loop makes close()
                # dispatch a disconnect there and can terminate the daemon.
                bus = dbus.SystemBus(private=True, mainloop=dbus.mainloop.NULL_MAIN_LOOP)
                bus.set_exit_on_disconnect(False)
                try:
                    result = change_content(account, operation, grant, bus)
                finally:
                    bus.close()
            except Refused as exc:
                result = _refusal(exc.code, str(exc))
            except app_content.Damaged:
                result = _refusal("APP_DAMAGED", "The app's files are damaged; install it again.")
            except app_content.Busy:
                result = _refusal("BUSY", "Another change to this app is still running. Try again in a moment.")
            except Exception:
                result = _refusal("CONTENT_FAILED", "Could not verify or change this Store generation.")
            finally:
                self._writers.release()
            GLib.idle_add(reply, result)

        try:
            threading.Thread(target=worker, name="store-content", daemon=True).start()
        except RuntimeError:
            self._writers.release()
            reply(_refusal("BUSY", "Cannot start the device storage worker."))

    def mount(self, payload_json, sender):
        def run(uid):
            # verified-by: _signed_image here; a device image by change_content before its grant was made
            app_id, slot, digest = parse(payload_json)
            target = mountpoint(uid, app_id, slot)
            signed = True
            with ExitStack() as stack:
                try:
                    fd, path = open_image(uid, app_id, slot)
                except Refused as exc:
                    if exc.code != "NOT_FOUND" or not app_content.ROOT.is_dir():
                        raise
                    fd = _device_image(stack, uid, app_id, slot, digest, getattr(self.service, "bus", None))
                    device = True
                else:
                    device = False
                    stack.callback(os.close, fd)
                    signed = _signed_image(path, uid, app_id, digest, allow_unsigned=True).get("publisher") is not None
                    _check_digest(fd, digest)
                info = os.fstat(fd)
                identity = (info.st_dev, info.st_ino, digest, device)
                if is_mounted(target):
                    if not _same_source(target, identity):
                        raise Refused("BUSY", "The mounted image must be unmounted before switching generations.")
                    if device and target not in self._sources:
                        self._sources[target] = stack.pop_all()
                    return _result(path=target, alreadyMounted=True)
                self._forget(target)
                _ensure_dir(RUN, 0o755)
                # Only this person (and root) can see which apps they have open.
                user_run = os.path.join(RUN, str(uid))
                _ensure_dir(user_run, 0o750)
                os.chown(user_run, ROOT_UID, user_gid(uid))
                _ensure_dir(target, 0o755)
                try:
                    mount_fd(fd, target)
                except Refused:
                    try:
                        os.rmdir(target)
                    except OSError:
                        pass
                    raise
                try:
                    _remember_source(target, identity)
                except (OSError, Refused) as error:
                    subprocess.run([UMOUNT, target], capture_output=True, timeout=60, check=False)
                    raise Refused("MOUNT_FAILED", "Could not record the mounted generation.") from error
                if device:
                    self._sources[target] = stack.pop_all()
            self.service.log.event("info", "app_image.mounted", f"Mounted {app_id}@{slot}", actorUid=uid, signed=signed)
            details = {} if device else {"inode": {"dev": info.st_dev, "ino": info.st_ino}}
            return _result(path=target, alreadyMounted=False, options=OPTIONS, verityDigest=digest, **details)
        return self._guard(sender, run)

    def _forget(self, target):
        previous = self._sources.pop(target, None)
        if previous:
            previous.close()
        try:
            os.unlink(_source_path(target))
        except FileNotFoundError:
            pass

    def unmount(self, payload_json, sender):
        def run(uid):
            app_id, slot, _digest = parse(payload_json, need_digest=False)
            target = mountpoint(uid, app_id, slot)
            was = is_mounted(target)
            if was:
                done = subprocess.run([UMOUNT, target], capture_output=True, text=True, timeout=60, check=False)
                if done.returncode != 0:
                    raise Refused("BUSY", (done.stderr or "umount failed").strip()[:300])
            self._forget(target)
            try:
                os.rmdir(target)
            except OSError:
                pass
            return _result(path=target, unmounted=was)
        return self._guard(sender, run)

    def list(self, sender):
        uid = self.service.sender_uid(sender)
        return json.dumps({"ok": True, "mounts": mounts_of(uid)}, separators=(",", ":"))
