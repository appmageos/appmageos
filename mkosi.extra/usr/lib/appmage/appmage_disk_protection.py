"""Whole-var disk encryption on TPM2 machines.

Spec: project/docs/architecture/specs/disk-encryption-and-home-storage.md.

One module for the pieces the installer (appmage-installerd.py), the
first-boot re-seal service (appmage-disk-protection) and Root1 share:

- the TPM2 check made once at plan time (§5.1),
- the systemd-repart definition and command for the encrypted var (§5.2),
- the systemd-recovery token that makes keyslot 0 look like one
  `systemd-cryptenroll --recovery-key` made,
- the TPM2 binding (signed PCR 11 policy + literal PCR 12, never PCR 7, §5.3),
- the stored recovery-key copy and state.json on the encrypted volume (§5.8).

Secrets never reach argv, the environment or a log: a key goes to a helper
through a 0600 file under /run/appmage (removed in `finally`) or stdin. On a
helper failure only the step, the exception class and errno or the exit code
are logged (§5.9); helper stderr is logged only after redact().
"""

import contextlib
import fcntl
import json
import logging
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import time

LOG = logging.getLogger("appmage-disk-protection")

# Every scratch file of the installer and its helpers lives here: the
# installer daemon runs with ProtectSystem=strict and ReadWritePaths=/etc /var
# /run/appmage (§5.9).
SCRATCH_ROOT = pathlib.Path("/run/appmage")

# On the var file system (relative to its root, i.e. /var on a booted system).
SECURITY_DIR_RELATIVE = "lib/appmage/security/disk"
RECOVERY_KEY_NAME = "recovery-key"
STATE_NAME = "state.json"
STATE_SCHEMA = 1

# Written by the initrd unlock unit; the initrd's /run survives switch-root.
VAR_UNLOCK_RESULT = pathlib.Path("/run/appmage/var-unlock.json")

# One lock for every change to the TPM2 slot or state.json on a running system:
# the boot re-seal (appmage-disk-protection boot) and Root1 (Report lost, re-seal,
# rotation) flock this directory, so a re-seal can't race Report lost (§5.6).
STATE_LOCK_DIR = pathlib.Path("/run/appmage/disk-protection")

# Firmware state, read from efivarfs (4 attribute bytes, then the value).
EFIVARS = pathlib.Path("/sys/firmware/efi/efivars")
# One firmware variable per protected install, named after the partition its UKI starts from (random per
# install), so appmage-initrd-var-unlock can tell that this disk's var must be encrypted. It is kept in
# the computer, not on the disk. Value: the prompt language. The initrd script has the same two names.
ENCRYPTED_INSTALL_VARIABLE = "AppMageEncryptedInstall"
ENCRYPTED_INSTALL_GUID = "6d0c1a52-5c1e-4c39-9d3e-0b7f6a2e8f41"
LOADER_GUID = "4a67b082-0a4c-41cf-b6c7-440b29bb8c4f"
EFI_GLOBAL_GUID = "8be4df61-93ca-11d2-aa0d-00e098032b8c"

# The build's disk-unlock PCR public key (scripts/prepare-pcr-unlock-key.sh).
# Every UKI of the build carries a PCR 11 signature made with its private half
# for the enter-initrd phase only (§5.3), next to mkosi's all-phase signature
# with the Secure Boot key. The var is bound to THIS key, never to the
# .pcrpkey that systemd-stub hands the booted system (/.extra,
# /run/systemd/tpm2-pcr-public-key.pem): that one is signed for every phase,
# so a booted system (our live medium included) could unseal with it.
PCR_PUBLIC_KEY_PATHS = (
    pathlib.Path("/usr/lib/appmage/tpm2-pcr-unlock-public-key.pem"),
)

# §5.3: PCR 11 through our signed policy, PCR 12 literally.
# PCR 7 (Secure Boot state and keys) is never bound (for 0.3): turning
# Secure Boot on or off, or enrolling keys, must never ask for the recovery key. The slot is the
# signed PCR 11 policy (enter-initrd only, the disk-unlock key) + PCR 12 literally. Known, accepted
# limitation: someone holding the whole machine who boots their own kernel (possible with Secure
# Boot off) could replay PCR 11/12 (spec §5.3, §13).
TPM2_LITERAL_PCRS = "12"
TPM2_SIGNED_PCRS = "11"
TPM2_BINDING = "signed-pcr11+pcr12"

TPM_CHECK_DEADLINE_S = 15
RESEAL_DEADLINE_S = 60

# The non-secret LUKS2 token that tells the initrd prompt which language to
# use (§8 "Language"; see the spec's Q11 note).
LOCALE_TOKEN_TYPE = "appmage-locale"
RECOVERY_TOKEN_TYPE = "systemd-recovery"
LANGUAGE_PATTERN = re.compile(r"^[a-z]{2,3}$")

_MODHEX_KEY = re.compile(r"[cbdefghijklnrtuv]{8}(?:-?[cbdefghijklnrtuv]{8}){7}", re.IGNORECASE)


class DiskProtectionError(RuntimeError):
    """A failed step; code is the installer's stable error code."""

    def __init__(self, step, detail="", code="ENCRYPTION_SETUP_FAILED"):
        super().__init__(f"{step}: {detail}" if detail else step)
        self.step, self.code = step, code


def redact(text):
    """TEXT with anything shaped like a recovery key removed (defence in
    depth: keys never go to argv, so a helper can't echo one)."""
    # Keep the END of tool output: systemd-repart prints progress bars first and
    # its actual error last. Progress-bar glyphs and carriage returns are dropped.
    text = re.sub(r"[\u2580-\u259f\u2500-\u257f]+", "", str(text or "")).replace("\r", "\n")
    text = "\n".join(line for line in text.splitlines() if line.strip())
    return _MODHEX_KEY.sub("[redacted]", text)[-500:]


def log_failure(step, error=None, returncode=None, stderr=None):
    """§5.9: the step, the exception class and errno, or the exit code; never
    a payload. stderr only after redaction."""
    if error is not None:
        LOG.error("%s failed: %s errno=%s", step, type(error).__name__, getattr(error, "errno", None))
    else:
        LOG.error("%s failed: exit=%s stderr=%s", step, returncode, redact(stderr))


# ── §5.1 TPM2 check ──────────────────────────────────────────────────────────

def has_tpm2(run=None):
    """systemd-analyze has-tpm2: ("yes"|"partial"|"no"). Exit 0 only when
    firmware, driver, system, subsystem and libraries are all there."""
    run = run or subprocess.run
    try:
        result = run(["systemd-analyze", "has-tpm2"], capture_output=True, text=True,
                     timeout=TPM_CHECK_DEADLINE_S, check=False)
    except (OSError, subprocess.TimeoutExpired) as error:
        log_failure("tpm2-detect", error)
        return "no"
    lines = [line.strip().lower() for line in (result.stdout or "").strip().splitlines()]
    verdict = lines[0] if lines else ""
    if result.returncode == 0:
        return "yes"
    # systemd prints "no" only when nothing at all is there. An image that ships
    # the TPM2 libraries and kernel subsystem says "partial" on a machine with no
    # TPM: no firmware TPM and no driver means no TPM, not a broken one
    # (found 2026-12-17, e2e on a VM without a TPM).
    if verdict == "partial" and "-firmware" in lines and "-driver" in lines:
        return "no"
    return "partial" if verdict == "partial" else "no"


def tpm2_seal_test(run=None, scratch_root=None, deadline=TPM_CHECK_DEADLINE_S):
    """A throwaway credential sealed to and unsealed from the TPM within
    DEADLINE seconds (catches a firmware TPM that is present but stalls).
    Nothing secret is involved."""
    run = run or subprocess.run
    started = time.monotonic()
    scratch_root = pathlib.Path(scratch_root or SCRATCH_ROOT)
    try:
        scratch_root.mkdir(parents=True, exist_ok=True)
        scratch = pathlib.Path(tempfile.mkdtemp(prefix="tpm-check.", dir=scratch_root))
    except OSError as error:
        log_failure("tpm2-seal-test scratch", error)
        return False
    try:
        sealed = scratch / "probe.cred"
        probe = b"appmage-tpm-check"
        encrypt = run(["systemd-creds", "encrypt", "--with-key=tpm2", "--name=appmage-tpm-check", "-", str(sealed)],
                      input=probe, capture_output=True, timeout=deadline, check=False)
        if encrypt.returncode != 0:
            log_failure("tpm2-seal-test encrypt", returncode=encrypt.returncode, stderr=encrypt.stderr)
            return False
        remaining = max(1, deadline - (time.monotonic() - started))
        decrypt = run(["systemd-creds", "decrypt", "--name=appmage-tpm-check", str(sealed), "-"],
                      capture_output=True, timeout=remaining, check=False)
        if decrypt.returncode != 0 or decrypt.stdout != probe:
            log_failure("tpm2-seal-test decrypt", returncode=decrypt.returncode, stderr=decrypt.stderr)
            return False
        return True
    except (OSError, subprocess.TimeoutExpired) as error:
        log_failure("tpm2-seal-test", error)
        return False
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


def tpm2_status(run=None, scratch_root=None):
    """{"available": bool, "reason": None | "no-tpm" | "tpm-not-working"}.
    Never half: either everything works now, or the machine counts as having
    no TPM2 for this install."""
    run = run or subprocess.run
    verdict = has_tpm2(run)
    if verdict == "no":
        return {"available": False, "reason": "no-tpm"}
    if verdict == "partial" or not pcr_public_key():
        return {"available": False, "reason": "tpm-not-working"}
    if not tpm2_seal_test(run, scratch_root):
        return {"available": False, "reason": "tpm-not-working"}
    return {"available": True, "reason": None}


def pcr_public_key(paths=None):
    """The build's disk-unlock PCR public key (the same one every installed
    UKI's enter-initrd signature verifies against), or None."""
    for path in (PCR_PUBLIC_KEY_PATHS if paths is None else paths):
        try:
            if path.is_file() and path.stat().st_size > 0:
                return path
        except OSError:
            continue
    return None


def plan_encryption(tpm, *, operation, requested=True, kept_encrypted=False):
    """The plan's `encryption` field (§5.1). TPM is tpm2_status(). Secure Boot
    plays no part (§5.3)."""
    if operation == "persist-live-media":
        return {"available": False, "enabled": False, "reason": "portable"}
    if operation == "reinstall-retain":
        return {"available": False, "enabled": bool(kept_encrypted), "reason": "kept"}
    if not tpm.get("available"):
        return {"available": False, "enabled": False, "reason": tpm.get("reason") or "no-tpm"}
    if requested is False:
        return {"available": True, "enabled": False, "reason": "declined"}
    return {"available": True, "enabled": True, "reason": None}


# ── firmware state (§5.3 known limitation) ──────────────────────────────

def _efi_byte(name, efivars=None):
    try:
        data = (pathlib.Path(efivars or EFIVARS) / f"{name}-{EFI_GLOBAL_GUID}").read_bytes()
    except OSError:
        return None
    return data[4] if len(data) >= 5 else None


def secure_boot_enabled(efivars=None):
    """True when the firmware enforces Secure Boot (SecureBoot = 1 and not in
    Setup Mode), False when it doesn't, None when it can't be read (no EFI).
    Recorded in state.json for diagnostics only."""
    secure_boot = _efi_byte("SecureBoot", efivars)
    if secure_boot is None:
        return None
    return secure_boot == 1 and _efi_byte("SetupMode", efivars) != 1


def boot_partition_uuid(efivars=None):
    """The partition this boot's UKI came from, as the initrd reads it, or None."""
    for name in ("StubDevicePartUUID", "LoaderDevicePartUUID"):
        try:
            data = (pathlib.Path(efivars or EFIVARS) / f"{name}-{LOADER_GUID}").read_bytes()[4:]
        except OSError:
            continue
        value = data.decode("utf-16-le", "ignore").strip("\0").lower()
        return value if re.fullmatch(r"[0-9a-f-]{36}", value) else None
    return None


def remember_started_entry(entry_id, efivars=None):
    """Make the boot entry this system was started with the one `default @saved` starts from now on.

    systemd-boot remembers the last entry in LoaderEntryLastBooted, but not when it was started by
    LoaderEntryOneShot, as an update's first start is (boot.c save_selected_entry). Without this the next
    plain start goes back to the system before the update. The variable stays systemd-boot's own, so an entry
    a person picks in the menu later is remembered as before. Raises when it can't be written."""
    folder = pathlib.Path(efivars or EFIVARS)
    started = (folder / f"LoaderEntrySelected-{LOADER_GUID}").read_bytes()[4:]
    name = started.decode("utf-16-le", "ignore").strip("\0")
    if name != entry_id:
        raise RuntimeError(f"started from {name[:80] or 'an unknown entry'}, not from {entry_id}")
    path = folder / f"LoaderEntryLastBooted-{LOADER_GUID}"
    if path.exists():
        if path.read_bytes()[4:] == started:
            return
        # efivarfs may protect it with the immutable flag.
        subprocess.run(["chattr", "-i", str(path)], capture_output=True, check=False, timeout=30)
    # Non-volatile, boot and runtime access; attributes and value go in one write.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT, 0o644)
    try:
        os.write(fd, (0x7).to_bytes(4, "little") + started)
    finally:
        os.close(fd)


def _encrypted_install_file(partuuid, efivars=None):
    return pathlib.Path(efivars or EFIVARS) / f"{ENCRYPTED_INSTALL_VARIABLE}-{partuuid.lower()}-{ENCRYPTED_INSTALL_GUID}"


def remember_encrypted_install(language=None, efivars=None):
    """Record in the firmware that the disk this system started from has an encrypted var. Called on every
    start of a protected install; writes once. Firmware that refuses only loses the clear message: the
    initrd closes the TPM2 slot before it uses any var."""
    partuuid = boot_partition_uuid(efivars)
    if not partuuid:
        return False
    path = _encrypted_install_file(partuuid, efivars)
    if path.exists():
        return False
    # Non-volatile, boot and runtime access; attributes and value go in one write.
    data = (0x7).to_bytes(4, "little") + (language_tag(language) or "en").encode()
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT, 0o600)
        try:
            os.write(fd, data)
        finally:
            os.close(fd)
    except OSError as error:
        log_failure("remember encrypted install", error)
        with contextlib.suppress(OSError):
            path.unlink()
        return False
    return True


def forget_encrypted_installs(partuuids, efivars=None):
    """The disk with these partitions now holds an install without encryption. A record that can't be
    removed is an error: that install would not start."""
    for partuuid in partuuids:
        path = _encrypted_install_file(partuuid, efivars)
        if not path.exists():
            continue
        # efivarfs protects variables it doesn't know with the immutable flag.
        subprocess.run(["chattr", "-i", str(path)], capture_output=True, check=False, timeout=30)
        path.unlink()


class StateLockBusy(RuntimeError):
    """The state lock stayed taken past the caller's deadline."""


@contextlib.contextmanager
def state_lock(lock_dir=None, timeout=None):
    """An exclusive flock on STATE_LOCK_DIR (created 0700) for the duration.
    TIMEOUT None waits as long as it takes; otherwise StateLockBusy after
    TIMEOUT seconds."""
    lock_dir = pathlib.Path(lock_dir or STATE_LOCK_DIR)
    lock_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(lock_dir, 0o700)
    fd = os.open(lock_dir, os.O_DIRECTORY | os.O_RDONLY)
    try:
        if timeout is None:
            fcntl.flock(fd, fcntl.LOCK_EX)
        else:
            deadline = time.monotonic() + timeout
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise StateLockBusy("disk protection state is locked") from None
                    time.sleep(0.1)
        yield
    finally:
        os.close(fd)


# ── §5.2 creating the var container ─────────────────────────────────────────

def language_tag(language):
    """"ta_IN.UTF-8" -> "ta"; None for anything else."""
    tag = str(language or "").split("_", 1)[0].split(".", 1)[0].lower()
    return tag if LANGUAGE_PATTERN.fullmatch(tag) else None


def repart_definition(partuuid=None, size_bytes=None):
    """The one-off 50-var.conf (§5.2). SIZE_BYTES pins a coexist var's size;
    None lets var take the rest of the disk (erase, reinstall-reset)."""
    lines = ["[Partition]", "Type=var", "Label=var"]
    if partuuid:
        if not re.fullmatch(r"[0-9a-fA-F-]{36}", str(partuuid)):
            raise DiskProtectionError("repart-definition", "bad partition uuid")
        lines.append(f"UUID={partuuid}")
    lines += ["Format=btrfs", "Encrypt=key-file+tpm2", "CopyFiles=/:/"]
    if size_bytes:
        size = int(size_bytes) // 4096 * 4096
        lines += [f"SizeMinBytes={size}", f"SizeMaxBytes={size}"]
    return "\n".join(lines) + "\n"


def repart_command(definitions, copy_source, key_file, disk, public_key):
    """systemd-repart for a protected var: the key file becomes the recovery
    keyslot, plus a TPM2 slot bound to the signed PCR 11 policy and the
    literal PCR 12 of this boot. The key itself is never in argv."""
    return [
        "systemd-repart", "--dry-run=no", f"--definitions={definitions}", "--empty=allow",
        f"--copy-source={copy_source}", f"--key-file={key_file}",
        "--tpm2-device=auto", f"--tpm2-pcrs={TPM2_LITERAL_PCRS}",
        f"--tpm2-public-key={public_key}", f"--tpm2-public-key-pcrs={TPM2_SIGNED_PCRS}",
        "--no-pager", str(disk),
    ]


def recovery_token(slot):
    """The token systemd-cryptenroll --recovery-key writes, naming SLOT."""
    return {"type": RECOVERY_TOKEN_TYPE, "keyslots": [str(int(slot))]}


def locale_token(language):
    tag = language_tag(language)
    return {"type": LOCALE_TOKEN_TYPE, "keyslots": [], "language": tag} if tag else None


@contextlib.contextmanager
def secret_file(data, scratch_root=None, prefix="install-key."):
    """DATA (bytes, exact, no newline added) in a 0600 file inside a fresh
    0700 directory under /run/appmage; both removed on exit, whatever
    happened."""
    scratch_root = pathlib.Path(scratch_root or SCRATCH_ROOT)
    scratch_root.mkdir(parents=True, exist_ok=True)
    directory = pathlib.Path(tempfile.mkdtemp(prefix=prefix, dir=scratch_root))
    try:
        os.chmod(directory, 0o700)
        path = directory / "key"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, data)
        finally:
            os.close(fd)
        yield path
    finally:
        with contextlib.suppress(OSError):
            (directory / "key").unlink()
        shutil.rmtree(directory, ignore_errors=True)


@contextlib.contextmanager
def scratch_dir(prefix, scratch_root=None):
    scratch_root = pathlib.Path(scratch_root or SCRATCH_ROOT)
    scratch_root.mkdir(parents=True, exist_ok=True)
    directory = pathlib.Path(tempfile.mkdtemp(prefix=prefix, dir=scratch_root))
    try:
        yield directory
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def luks_metadata(device, run=None):
    run = run or subprocess.run
    result = run(["cryptsetup", "luksDump", "--dump-json-metadata", str(device)],
                 capture_output=True, text=True, timeout=60, check=False)
    if result.returncode != 0:
        log_failure("luksDump", returncode=result.returncode, stderr=result.stderr)
        raise DiskProtectionError("luks-metadata", f"exit {result.returncode}")
    try:
        return json.loads(result.stdout)
    except ValueError as error:
        log_failure("luksDump parse", error)
        raise DiskProtectionError("luks-metadata", "unparsable") from None


def key_file_slot(metadata):
    """The one keyslot no token names: the key-file (recovery) slot repart
    added. Anything else is refused rather than guessed."""
    named = {str(slot) for token in (metadata.get("tokens") or {}).values() for slot in token.get("keyslots") or []}
    free = sorted(str(slot) for slot in (metadata.get("keyslots") or {}) if str(slot) not in named)
    if len(free) != 1:
        raise DiskProtectionError("recovery-slot", f"{len(free)} unnamed keyslots")
    return free[0]


def import_token(device, token, run=None):
    """cryptsetup token import with the JSON on stdin (it holds no secret)."""
    run = run or subprocess.run
    result = run(["cryptsetup", "token", "import", str(device)], input=json.dumps(token),
                 capture_output=True, text=True, timeout=60, check=False)
    if result.returncode != 0:
        log_failure(f"token import {token.get('type')}", returncode=result.returncode, stderr=result.stderr)
        raise DiskProtectionError("token-import", f"exit {result.returncode}")


def tpm2_token_present(metadata):
    return any(token.get("type") == "systemd-tpm2" for token in (metadata.get("tokens") or {}).values())


def finish_tokens(device, language=None, run=None):
    """After repart: name the recovery slot with a systemd-recovery token and
    record the prompt language. Returns the recovery slot."""
    run = run or subprocess.run
    metadata = luks_metadata(device, run)
    if not tpm2_token_present(metadata):
        raise DiskProtectionError("tpm2-token", "repart enrolled no TPM2 slot")
    slot = key_file_slot(metadata)
    import_token(device, recovery_token(slot), run)
    token = locale_token(language)
    if token:
        import_token(device, token, run)
    return slot


def disk_write_sectors(disk_name, stats_path="/proc/diskstats"):
    """Sectors written to DISK_NAME so far (the real bytes repart's copy has
    put on the drive, for the "Protecting your data" percent)."""
    try:
        for line in pathlib.Path(stats_path).read_text().splitlines():
            fields = line.split()
            if len(fields) > 9 and fields[2] == disk_name:
                return int(fields[9])
    except (OSError, ValueError):
        pass
    return None


# ── §5.8 stored key and state ───────────────────────────────────────────────

def security_dir(var_root):
    return pathlib.Path(var_root) / SECURITY_DIR_RELATIVE


def _write_private(path, data, mode=0o600):
    """Atomic: a temp file in the same directory, fsync, rename, fsync dir."""
    path = pathlib.Path(path)
    tmp = path.with_name(f".{path.name}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(tmp, mode)
    os.replace(tmp, path)
    dir_fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)


def ensure_security_dir(var_root):
    directory = security_dir(var_root)
    directory.mkdir(parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    with contextlib.suppress(PermissionError):
        os.chown(directory, 0, 0)
    return directory


def store_recovery_key(var_root, key):
    """The root-only copy (root:root 0600 in a 0700 directory), exact key
    bytes, no newline. Only ever on the encrypted volume."""
    directory = ensure_security_dir(var_root)
    _write_private(directory / RECOVERY_KEY_NAME, key.encode())


def read_state(var_root):
    try:
        state = json.loads((security_dir(var_root) / STATE_NAME).read_text())
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(var_root, state):
    directory = ensure_security_dir(var_root)
    _write_private(directory / STATE_NAME, (json.dumps({"schemaVersion": STATE_SCHEMA, **state}, sort_keys=True) + "\n").encode())


def installed_state(encrypted, reason=None, now=None, secure_boot=None):
    """SECURE_BOOT (secure_boot_enabled() at install) is recorded for
    diagnostics only; nothing depends on it."""
    if encrypted:
        state = {"encrypted": True, "tpmBinding": TPM2_BINDING, "enrolledAt": int(now or time.time()),
                 "firstBootResealDone": False}
        if secure_boot is not None:
            state["secureBoot"] = bool(secure_boot)
        return state
    return {"encrypted": False, "reason": reason or "no-tpm"}


# ── §5.3 / §5.8 re-seal ─────────────────────────────────────────────────────

def reseal_commands(device, unlock_key_file, public_key):
    """Replace the TPM2 slot, unlocking with the stored recovery key file:
    same binding as the installer's (§5.3). Two runs, wipe first, then enroll.

    One `--wipe-slot=tpm2` + enroll run is not enough: systemd-cryptenroll
    compares the new binding with the slots already there, and when one has
    the same PCRs, public key and policy hash it prints "This PCR set is
    already enrolled, executing no operation", keeps that slot and wipes
    nothing. After a cleared or replaced TPM the PCR values are the same as
    before, so the old slot, sealed to a storage key the TPM no longer has,
    stayed, the re-seal reported success, and every later boot asked for the
    recovery key again (found 2026-12-17, spec §5.8)."""
    return [
        ["systemd-cryptenroll", f"--unlock-key-file={unlock_key_file}", "--wipe-slot=tpm2", str(device)],
        [
            "systemd-cryptenroll", f"--unlock-key-file={unlock_key_file}",
            "--tpm2-device=auto", f"--tpm2-pcrs={TPM2_LITERAL_PCRS}",
            f"--tpm2-public-key={public_key}", f"--tpm2-public-key-pcrs={TPM2_SIGNED_PCRS}",
            str(device),
        ],
    ]


def run_reseal_commands(device, unlock_key_file, public_key, run=None, deadline=RESEAL_DEADLINE_S):
    """reseal_commands(), then proof that a TPM2 slot is there again (the
    old one is gone, so a slot means the enroll really wrote one). Raises
    DiskProtectionError(code RESEAL_FAILED). With the old slot wiped and no
    new one the recovery key still opens the drive: never a brick."""
    run = run or subprocess.run
    started = time.monotonic()
    for step, args in zip(("reseal wipe", "reseal enroll"), reseal_commands(device, unlock_key_file, public_key)):
        remaining = max(1, deadline - (time.monotonic() - started))
        try:
            result = run(args, capture_output=True, text=True, timeout=remaining, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            log_failure(step, error)
            raise DiskProtectionError("reseal", type(error).__name__, code="RESEAL_FAILED") from None
        if result.returncode != 0:
            log_failure(step, returncode=result.returncode, stderr=result.stderr)
            raise DiskProtectionError("reseal", f"{step} exit {result.returncode}", code="RESEAL_FAILED")
    if not tpm2_token_present(luks_metadata(device, run)):
        LOG.error("reseal enroll wrote no TPM2 slot")
        raise DiskProtectionError("reseal", "no TPM2 slot after enroll", code="RESEAL_FAILED")


def reseal(device, var_root="/var", run=None, public_key=None, deadline=RESEAL_DEADLINE_S):
    """Bind the TPM2 slot to this machine's current TPM, PCR 12 and the
    signed PCR 11 policy again. The stored key never leaves its file:
    systemd-cryptenroll reads it there."""
    key_path = security_dir(var_root) / RECOVERY_KEY_NAME
    public_key = public_key or pcr_public_key()
    if not key_path.is_file():
        raise DiskProtectionError("reseal", "no stored recovery key", code="RECOVERY_KEY_MISSING")
    if not public_key:
        raise DiskProtectionError("reseal", "no PCR public key from the boot", code="TPM_UNAVAILABLE")
    try:
        run_reseal_commands(device, key_path, public_key, run, deadline)
    except DiskProtectionError as error:
        if error.code != "RESEAL_FAILED":
            raise DiskProtectionError("reseal", str(error), code="RESEAL_FAILED") from None
        raise


def var_unlock_method(path=None):
    try:
        method = json.loads(pathlib.Path(path or VAR_UNLOCK_RESULT).read_text()).get("method")
    except (OSError, ValueError, AttributeError):
        return None
    return method if method in ("tpm2", "recovery") else None


def reseal_needed(state, method):
    """§5.8: after a recovery-key boot, or once after install when the first
    boot did not unlock through the TPM, unless the machine was reported lost.

    The TPM slot is signed for the enter-initrd phase only (§5.3), so it can't
    be test-unsealed from the booted system; the initrd's own result is the
    proof that it works."""
    if not state.get("encrypted") or state.get("lost"):
        return False
    if method == "recovery":
        return True
    return not state.get("firstBootResealDone") and method != "tpm2"
