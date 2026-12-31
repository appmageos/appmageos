"""This computer's drive encryption, Root1's side (disk-encryption-and-home-storage.md §5.6, §5.8, §7).

On a protected install the whole var partition is LUKS2 (opened by the initrd as /dev/mapper/var),
unlocked by the TPM2 and, when the TPM can't, by one machine recovery key. The installer, the
boot-time re-seal (appmage-disk-protection boot) and this module share appmage_disk_protection.py
(state.json, the stored key copy, tokens, the TPM2 binding). Here, for the running system:

- status (no polkit: whether the drive is encrypted, never a secret);
- the stored recovery key, shown to an administrator (polkit auth_admin, rate-limited) and
  replaced by "Make a new recovery key";
- turning automatic unlock back on (after Report lost or a failed re-seal);
- Report lost's disk part (wipe the TPM2 slot, power off after a notice, once per report);
- an administrator's own password reset on the login screen with this computer's recovery key
  (spec §12 Q5), checked by cryptsetup over stdin.

A key never goes into argv, the environment, a log or an error. Scratch files are 0600 under a
0700 directory in /run/appmage (§5.9) and removed in a finally. A failing tool is logged with its
step, name and exit code only.
"""

import contextlib
import json
import logging
import os
import pathlib
import pwd
import stat
import subprocess
import time

import dbus

import appmage_disk_protection as shared

from . import home_quota, recovery_key
from .homed_record import UNCONFIRMED
from .system_mode import INSTALLED_MARKER

LOG = logging.getLogger("appmage-dbus-server.disk-protection")

VAR_ROOT = "/var"
# Shared with the boot re-seal (appmage-disk-protection boot): one lock for the TPM2 slot and state.json.
LOCK_DIR = shared.STATE_LOCK_DIR
MAPPER = pathlib.Path("/dev/mapper/var")
SYS_CLASS_BLOCK = pathlib.Path("/sys/class/block")

# How long a key change waits for another change (a boot re-seal, Report lost) before answering Busy.
BUSY_WAIT = 20

# Showing or replacing the key: at most this many per caller in the window (on top of polkit).
RATE_WINDOW = 600
SHOW_LIMIT = 5
CHANGE_LIMIT = 3
# The login screen's reset with the recovery key: after the n-th wrong key the next try waits
# 2**n seconds, at most RESET_MAX_DELAY. One machine key, so one counter for the machine.
RESET_MAX_DELAY = 300
LOST_POWEROFF_MESSAGE = "This computer was reported lost. It will turn off in one minute."
# What status passes on from state.json (never a secret).
STATUS_FIELDS = ("lost", "lastRecoveryBootAt", "resealNotice", "resealFailedAt", "resealedAt", "firstBootResealDone",
                 "secureBoot")


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


class DiskProtection:
    """Paths and the tool runner (subprocess.run's signature) are attributes so tests can redirect them."""

    def __init__(self, service, *, run=subprocess.run, users=None, clock=time.monotonic, now=time.time):
        self.service = service
        self.run = run
        self.users = users
        self.clock = clock
        self.now = now
        self._calls = {}
        self._reset_failures = (0, 0.0)
        self.var_root = VAR_ROOT
        self.scratch_root = shared.SCRATCH_ROOT
        self.lock_dir, self.mapper, self.sys_block = LOCK_DIR, MAPPER, SYS_CLASS_BLOCK
        self.installed_marker = INSTALLED_MARKER
        self.quota = home_quota

    @property
    def key_file(self):
        return shared.security_dir(self.var_root) / shared.RECOVERY_KEY_NAME

    # --- tools -----------------------------------------------------------------------------

    def tool(self, step, args, *, input_text=None, timeout=60, check=True):
        """Run a tool. Only the step, its name and the exit code are ever logged or raised."""
        name = pathlib.Path(str(args[0])).name
        try:
            completed = self.run(args, input=input_text, capture_output=True, text=True, timeout=timeout, check=False)
        except subprocess.TimeoutExpired:
            LOG.error("disk protection step %s: %s timed out after %ss", step, name, timeout)
            raise _error(f"{step} timed out", "Timeout") from None
        except OSError as error:
            LOG.error("disk protection step %s: %s could not run (%s errno=%s)", step, name, type(error).__name__, error.errno)
            raise _error(f"{step} failed", "OperationFailed") from None
        if check and completed.returncode != 0:
            LOG.error("disk protection step %s: %s failed (exit %s)", step, name, completed.returncode)
            raise _error(f"{step} failed (exit {completed.returncode})", "OperationFailed")
        return completed

    @staticmethod
    def shared_step(error):
        """A shared-module failure as a caller-safe error (it already logged the step)."""
        name = {"RECOVERY_KEY_MISSING": "RecoveryKeyMissing", "RESEAL_FAILED": "ResealFailed",
                "TPM_UNAVAILABLE": "ResealFailed"}.get(getattr(error, "code", ""), "OperationFailed")
        return _error(f"{getattr(error, 'step', 'disk')} failed", name)

    # --- state -----------------------------------------------------------------------------

    def read_state(self):
        return shared.read_state(self.var_root)

    def update_state(self, **changes):
        """Merge CHANGES into state.json (atomic); a value None removes the field."""
        state = {k: v for k, v in self.read_state().items() if k != "schemaVersion"}
        for key, value in changes.items():
            if value is None:
                state.pop(key, None)
            else:
                state[key] = value
        shared.write_state(self.var_root, state)
        return state

    # --- the var container -----------------------------------------------------------------

    def var_device(self):
        """The LUKS partition behind /dev/mapper/var (its dm device's one slave), or None when /var
        is not on an opened LUKS container (live, portable, unprotected, 0.2 machines)."""
        try:
            if not os.path.lexists(self.mapper):
                return None
            dm = os.path.basename(os.path.realpath(self.mapper))
            slaves = sorted(os.listdir(self.sys_block / dm / "slaves"))
        except OSError:
            return None
        return f"/dev/{slaves[0]}" if len(slaves) == 1 else None

    def require_device(self):
        device = self.var_device()
        if device is None:
            raise _error("This computer's drive is not encrypted.", "NotEncrypted")
        return device

    def metadata(self, device):
        try:
            return shared.luks_metadata(device, self.run)
        except shared.DiskProtectionError as error:
            raise self.shared_step(error) from None

    @staticmethod
    def recovery_tokens(metadata):
        """{token id: [keyslot, ...]} of every systemd-recovery token."""
        return {str(token_id): [str(slot) for slot in token.get("keyslots") or []]
                for token_id, token in (metadata.get("tokens") or {}).items()
                if isinstance(token, dict) and token.get("type") == shared.RECOVERY_TOKEN_TYPE}

    # --- the stored key --------------------------------------------------------------------

    def read_key(self):
        """The stored recovery key (dashed form), or None when it is missing, not root's own
        private regular file, or not a key."""
        try:
            fd = os.open(self.key_file, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            return None
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or info.st_mode & 0o077 or info.st_size > 256):
                LOG.warning("stored recovery key copy ignored: not a private root file")
                return None
            return recovery_key.normalize(os.read(fd, 257).decode("ascii", "replace"))
        finally:
            os.close(fd)

    # --- rate limits -----------------------------------------------------------------------

    def _rate_limit(self, kind, uid, limit):
        now = self.clock()
        recent = [t for t in self._calls.get((kind, uid), []) if now - t < RATE_WINDOW]
        if len(recent) >= limit:
            LOG.warning("audit: %s by uid %s refused: rate limit", kind, uid)
            raise _error("Too many attempts; wait a few minutes and try again.", "RateLimited")
        recent.append(now)
        self._calls[(kind, uid)] = recent

    def _caller(self, sender):
        try:
            return self.service.sender_uid(sender)
        except Exception:  # noqa: BLE001 - an unknown caller is only unknown in the audit line
            return None

    # --- status ----------------------------------------------------------------------------

    def status(self):
        """Whether this computer's drive is encrypted, and what an administrator may need to do.
        Never a secret; no polkit."""
        state = self.read_state()
        device = self.var_device()
        result = {"encrypted": device is not None, "keyStored": False, "tpmBound": False,
                  "homeLimitsMode": self.quota.mode(self.var_root)}
        if device is None:
            result["reason"] = (state.get("reason") if state.get("encrypted") is False else None) or (
                "installed-before" if self.installed_marker.exists() else "live")
            return result
        result["keyStored"] = self.read_key() is not None
        try:
            result["tpmBound"] = shared.tpm2_token_present(self.metadata(device))
        except dbus.exceptions.DBusException:
            result["tpmBound"] = None
        for field in STATUS_FIELDS:
            if state.get(field) is not None:
                result[field] = state[field]
        return result

    def status_json(self):
        return json.dumps(self.status())

    # --- show and replace the recovery key -------------------------------------------------

    def show(self, sender):
        """The stored recovery key, to an administrator who just authenticated. The reply goes to
        the session server only (which hands the page a revealId), never into a log."""
        uid = self._caller(sender)
        self._rate_limit("show", uid, SHOW_LIMIT)
        self.require_device()
        key = self.read_key()
        if key is None:
            LOG.warning("audit: recovery key shown to uid %s: refused, no stored copy", uid)
            raise _error("The recovery key copy on this computer is missing.", "RecoveryKeyMissing")
        LOG.info("audit: recovery key shown to uid %s", uid)
        return json.dumps({"recoveryKey": key})

    def rotate(self, sender):
        """Make a new recovery key; the old one stops working. Admin only."""
        uid = self._caller(sender)
        self._rate_limit("rotate", uid, CHANGE_LIMIT)
        key = self.rotate_key()
        LOG.info("audit: recovery key replaced by uid %s", uid)
        return json.dumps({"recoveryKey": key})

    @contextlib.contextmanager
    def _locked(self, timeout=BUSY_WAIT):
        """The state lock shared with the boot re-seal. TIMEOUT None waits; otherwise Busy."""
        try:
            with shared.state_lock(self.lock_dir, timeout=timeout):
                yield
        except shared.StateLockBusy:
            LOG.warning("disk protection: another change holds the lock")
            raise _error("The drive is busy with another change.", "Busy") from None

    def rotate_key(self):
        """Spec §5.8, in this order so there is never a moment without a working key:
        1. a new key; 2. a keyslot for it, unlocked by the stored key; 3. its systemd-recovery
        token; 4. the stored copy, atomically; 5. the old recovery slot(s) and token(s) wiped."""
        device = self.require_device()
        old = self.read_key()
        if old is None:
            # Spec Q8: a slot is not added from the live volume key (cryptsetup keeps it in the
            # kernel keyring, so dmsetup does not show it); without the copy the only way is a
            # reinstall that keeps files, which asks for the recovery key.
            raise _error("The recovery key copy on this computer is missing.", "RecoveryKeyMissing")
        new = recovery_key.make()
        with self._locked(), contextlib.ExitStack() as stack:
            before = self.metadata(device)
            old_tokens = self.recovery_tokens(before)
            old_path = stack.enter_context(shared.secret_file(old.encode(), self.scratch_root, prefix="disk-key."))
            new_path = stack.enter_context(shared.secret_file(new.encode(), self.scratch_root, prefix="disk-key."))
            self.tool("add-key", ["cryptsetup", "luksAddKey", "--batch-mode",
                                  *shared.derivation_arguments(recovery_key.is_generated(new)), f"--key-file={old_path}",
                                  f"--new-keyfile={new_path}", device], timeout=120)
            after = self.metadata(device)
            added = sorted(set(map(str, after.get("keyslots") or {})) - set(map(str, before.get("keyslots") or {})))
            if len(added) != 1:
                LOG.error("disk protection step add-key: expected one new keyslot, found %s", len(added))
                raise _error("add-key failed", "OperationFailed")
            slot = added[0]
            try:
                shared.import_token(device, shared.recovery_token(slot), self.run)
                shared.store_recovery_key(self.var_root, new)
            except shared.DiskProtectionError as error:
                raise self.shared_step(error) from None
            for token_id, slots in old_tokens.items():
                for old_slot in slots:
                    if old_slot != slot:
                        self.tool("wipe-old-key", ["cryptsetup", "luksKillSlot", "--batch-mode",
                                                   f"--key-file={new_path}", device, old_slot], timeout=60)
                self.tool("remove-old-token", ["cryptsetup", "token", "remove", "--token-id", token_id, device], timeout=30)
        return new

    # --- TPM2 re-seal ----------------------------------------------------------------------

    def reseal(self, sender):
        """Turn automatic unlock back on (after Report lost or a failed re-seal). Admin only."""
        uid = self._caller(sender)
        self._rate_limit("reseal", uid, CHANGE_LIMIT)
        device = self.require_device()
        with self._locked():
            try:
                shared.reseal(device, self.var_root, self.run)
            except shared.DiskProtectionError as error:
                notice = shared.reseal_failed_notice(error, device, self.run)
                self.update_state(resealNotice=notice, resealFailedAt=int(self.now()))
                if notice == "chip":  # nothing was changed, and the drive still has its automatic unlock
                    raise _error("reseal failed: the security chip didn't answer", "SecurityChipSilent") from None
                raise self.shared_step(error) from None
            self.update_state(lost=None, resealNotice=None, resealFailedAt=None, firstBootResealDone=True,
                              resealedAt=int(self.now()))
        LOG.info("audit: automatic unlock turned back on by uid %s", uid)
        return json.dumps({"ok": True})

    # --- Report lost -----------------------------------------------------------------------

    def lost(self):
        """Report lost's disk steps (spec §5.6): wipe the TPM2 slot so the next startup needs the
        recovery key, record it, and power off after a notice. Each step runs even if the other
        fails. Returns (tpm, poweroff).

        The machine agent repeats the lock while the portal keeps saying "lost" (every minute,
        and again after the next startup). The power-off is scheduled once per report: a repeat
        must not push it back, and after someone started the computer with the recovery key it
        must not turn off at every startup until an administrator turns automatic unlock back on."""
        device = self.var_device()
        if device is None:
            return "not-encrypted", "skipped"
        # Under the lock the boot re-seal also takes: a re-seal in progress finishes first and its
        # new TPM2 slot is wiped here; one that starts later sees "lost" and doesn't re-seal.
        # Waits as long as it takes (the re-seal has a 60 s deadline): Report lost must happen.
        with self._locked(timeout=None):
            already = bool(self.read_state().get("lost"))
            tpm = "failed"
            try:
                self.tool("lost-wipe-tpm", ["systemd-cryptenroll", "--wipe-slot=tpm2", device], timeout=60)
                tpm = "wiped"
            except dbus.exceptions.DBusException:
                pass
            if already:
                return tpm, "skipped"
            try:
                self.update_state(lost={"at": int(self.now()), "by": "portal"})
            except OSError as error:
                LOG.error("lost state not written (%s errno=%s)", type(error).__name__, error.errno)
        try:
            # logind schedules it and tells every session; the screens are already locked.
            self.tool("lost-poweroff", ["shutdown", "--poweroff", "+1", LOST_POWEROFF_MESSAGE], timeout=30)
            return tpm, "scheduled"
        except dbus.exceptions.DBusException:
            return tpm, "skipped"

    # --- an administrator's password, reset with the recovery key (Q5) --------------------

    def greeter_uid(self):
        try:
            return pwd.getpwnam("greeter").pw_uid
        except KeyError:
            return None

    def reset_password(self, username, raw_payload, sender):
        """Forgot password on the login screen, for an administrator: this computer's recovery key
        proves they may set a new password. Only the login screen (the greeter's UID) may ask;
        only an administrator's password; only on an encrypted computer. cryptsetup checks the key
        over stdin; wrong keys back off exponentially (one machine-wide counter). Audit lines name
        the account and caller, never the key."""
        caller = self._caller(sender)
        if caller is None or caller != self.greeter_uid():
            LOG.warning("audit: password reset with the recovery key refused for caller uid %s", caller)
            raise _error("Not allowed.", "NotAuthorized")
        users = self.users
        username = users.validate_username(username)
        payload = users.parse_payload(raw_payload)
        failures, not_before = self._reset_failures
        now = self.clock()
        if now < not_before:
            LOG.warning("audit: password reset with the recovery key of %s: backoff", username)
            raise _error("Too many attempts; wait a minute and try again.", "RateLimited")
        password = payload.get("password")
        if not isinstance(password, str) or not password or len(password) > 4096:
            raise _error("A new password is required.", "InvalidArgument")
        device = self.require_device()
        record = users.existing_record(username) or {}
        if "wheel" not in (record.get("memberOf") or []):
            LOG.warning("audit: password reset with the recovery key of %s refused: not an administrator", username)
            raise _error("Only an administrator's password can be reset with the recovery key.", "NotAuthorized")
        key = recovery_key.normalize(payload.get("recoveryKey"))
        if key is None:
            raise _error("That isn't a recovery key.", "InvalidArgument")
        checked = self.tool("check-key", ["cryptsetup", "open", "--test-passphrase", "--key-file=-", device],
                            input_text=key, timeout=60, check=False)
        if checked.returncode != 0:
            failures += 1
            self._reset_failures = (failures, now + min(2 ** failures, RESET_MAX_DELAY))
            LOG.warning("audit: password reset with the recovery key of %s by uid %s: wrong key", username, caller)
            raise _error("That recovery key doesn't open this computer's drive.", "BadSecret")
        self._reset_failures = (0, 0.0)
        try:
            users.update_password(username, {"password": password})
        except dbus.exceptions.DBusException as error:
            if error.get_dbus_name() == UNCONFIRMED:
                LOG.info("audit: password of %s reset with the recovery key by uid %s, not confirmed by homed yet", username, caller)
            raise
        LOG.info("audit: password of %s reset with the recovery key by uid %s", username, caller)
        return json.dumps({"success": True, "username": username})
