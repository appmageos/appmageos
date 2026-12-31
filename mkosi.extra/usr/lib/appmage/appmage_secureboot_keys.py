"""Secure Boot enrollment files on an installed AppMageOS ESP.

Images built before 2026-12-17 put mkosi's/bootctl's ``loader/keys/auto/``
on the ESP: PK, KEK and db holding ONLY our certificate. Enrolling it (and
systemd-boot's default ``secure-boot-enroll if-safe`` does that by itself in
a VM) removes Microsoft's keys, and with them Windows on the same machine and
Microsoft-signed option ROMs. Current images ship
``loader/keys/AppMageOS/`` (our certificate next to Microsoft's)
and ``secure-boot-enroll manual`` in loader.conf.

``refresh()`` brings an installed ESP to that state. It is called by the
update finalize step, by the update engine after the first successful boot of
a new release (so a machine updating from an older release, whose finalize
predates this, is covered too) and by the installer when it refreshes an
existing disk's boot images. It never fails the caller's operation: every
step is best effort and reported.

Safety rule: an ``auto`` folder is removed only when every file in it is a
signed enrollment file (``*.auth``) whose every entry is an X.509 certificate
that is ours: byte-identical to, or issued by, one of the certificates the
current AppMageOS files carry under our owner GUID. A folder
the person made, with any other certificate, a hash or anything unreadable,
is left alone. With nothing of ours to compare against, nothing is removed.
"""
from __future__ import annotations

import hashlib
import logging
import os
import pathlib
import re
import shutil
import ssl
import stat
import struct
import subprocess
import sys
import tempfile
import uuid

import appmage_disk_protection as disk_protection

LOG = logging.getLogger("appmage-secureboot-keys")

ENROLL_NAME = "AppMageOS"
# The folder's name before 0.3.0 shipped (2026-12-18). systemd-boot shows the folder
# name in the menu ("Enroll Secure Boot keys: <name>"), so it was shortened; a
# leftover folder with the old name would be a second, duplicate entry.
LEGACY_ENROLL_NAMES = ("AppMageOS-and-Microsoft",)
# Where the image keeps a copy of the ESP's enrollment folder (scripts/build-os.sh): the
# running system cannot see its own image's /efi once the ESP is mounted there.
SHIPPED_KEYS = pathlib.Path("/usr/share/appmage/secureboot") / ENROLL_NAME
# The certificate whose key signed this image's start program and kernels (scripts/build-os.sh), a release key or a local one.
IMAGE_CERTIFICATE = pathlib.Path("/usr/share/appmage/secureboot/image-signing.crt")
# Every certificate that signed the start program of a published AppMageOS, named after the first version with it. One is
# added when the key changes, none is ever taken away: computers still start with the older program.
RELEASE_CERTIFICATES = pathlib.Path("/usr/share/appmage/secureboot/start-program-signers")
START_PROGRAM_STATE = pathlib.Path("/var/lib/appmage/system-update/start-program")
APPMAGE_OWNER = uuid.UUID("577320ca-dd60-4cf1-9aec-e17b3b7b5cc7")
MICROSOFT_OWNER = uuid.UUID("77fa9abd-0359-4d32-bd60-28f4e78f784b")
EFI_CERT_X509 = uuid.UUID("a5c059a1-94e4-4aa7-87b5-ab155c2bf072")
EFI_CERT_TYPE_PKCS7 = uuid.UUID("4aafd29d-68df-49ee-8aa9-347d375665a7")
ENROLL_FILES = ("PK.auth", "KEK.auth", "db.auth")
ENROLL_LINE = "secure-boot-enroll manual"
# Values that already never enroll by themselves: left as the person set them.
SAFE_ENROLL_VALUES = {"manual", "off"}
_ENROLL_RE = re.compile(r"^\s*secure-boot-enroll(?:\s+(\S+))?\s*$")


def parse_auth(data: bytes):
    """Entries of a time-based authenticated variable file (EFI_TIME +
    WIN_CERTIFICATE_UEFI_GUID + EFI_SIGNATURE_LISTs): [(type, owner, payload)].
    Raises ValueError on anything malformed."""
    if len(data) < 16 + 24:
        raise ValueError("too short")
    length, revision, cert_type = struct.unpack_from("<IHH", data, 16)
    if revision != 0x0200 or cert_type != 0x0EF1 or uuid.UUID(bytes_le=data[24:40]) != EFI_CERT_TYPE_PKCS7:
        raise ValueError("not an authenticated variable")
    if 16 + length > len(data):
        raise ValueError("bad authentication length")
    lists = data[16 + length:]
    entries, off = [], 0
    while off < len(lists):
        if len(lists) - off < 28:
            raise ValueError("truncated signature list")
        sig_type = uuid.UUID(bytes_le=lists[off:off + 16])
        list_size, header_size, sig_size = struct.unpack_from("<III", lists, off + 16)
        if list_size < 28 + header_size or off + list_size > len(lists) or sig_size <= 16:
            raise ValueError("malformed signature list")
        body = lists[off + 28 + header_size:off + list_size]
        if len(body) % sig_size:
            raise ValueError("signature list size")
        for i in range(0, len(body), sig_size):
            entries.append((sig_type, uuid.UUID(bytes_le=body[i:i + 16]), body[i + 16:i + sig_size]))
        off += list_size
    return entries


def our_certificates(keys_dir) -> list[bytes]:
    """DER certificates carried under our owner GUID in an AppMageOS folder."""
    found = []
    keys_dir = pathlib.Path(keys_dir) if keys_dir else None
    if not keys_dir or not keys_dir.is_dir():
        return found
    for name in ENROLL_FILES:
        try:
            entries = parse_auth((keys_dir / name).read_bytes())
        except (OSError, ValueError):
            continue
        for sig_type, owner, payload in entries:
            if sig_type == EFI_CERT_X509 and owner == APPMAGE_OWNER and payload not in found:
                found.append(payload)
    return found


def _issued_by_ours(cert: bytes, ours: list[bytes], openssl="openssl") -> bool:
    """True when openssl verifies CERT against our certificates as the only trust anchors
    (-partial_chain: a self-signed or intermediate of ours is enough; dates are not checked,
    an expired key enrolls just the same)."""
    if not ours or not shutil.which(openssl):
        return False
    with tempfile.TemporaryDirectory(prefix="appmage-sb-") as tmp:
        anchors = pathlib.Path(tmp) / "ours.pem"
        leaf = pathlib.Path(tmp) / "leaf.pem"
        anchors.write_text("".join(ssl.DER_cert_to_PEM_cert(der) for der in ours))
        leaf.write_text(ssl.DER_cert_to_PEM_cert(cert))
        try:
            result = subprocess.run([openssl, "verify", "-partial_chain", "-no_check_time", "-CAfile", str(anchors), str(leaf)],
                                    capture_output=True, text=True, timeout=30, check=False)
        except (OSError, subprocess.SubprocessError):
            return False
        return result.returncode == 0


def auto_folder_is_ours(auto_dir, ours: list[bytes], openssl="openssl"):
    """(True, "") when AUTO_DIR holds only signed enrollment files of our certificates,
    else (False, reason)."""
    auto_dir = pathlib.Path(auto_dir)
    if not ours:
        return False, "no AppMageOS certificate to compare with"
    files = list(auto_dir.iterdir())
    auth = [f for f in files if f.is_file() and not f.is_symlink() and f.name.lower().endswith(".auth")]
    if not auth or len(auth) != len(files):
        return False, "holds something other than enrollment files"
    ours_sha = {hashlib.sha256(der).hexdigest() for der in ours}
    for path in auth:
        try:
            entries = parse_auth(path.read_bytes())
        except (OSError, ValueError) as error:
            return False, f"{path.name} is unreadable ({error})"
        if not entries:
            return False, f"{path.name} is empty"
        for sig_type, owner, payload in entries:
            if sig_type != EFI_CERT_X509:
                return False, f"{path.name} holds a non-certificate entry"
            if owner == MICROSOFT_OWNER:
                return False, f"{path.name} holds a Microsoft entry"
            if hashlib.sha256(payload).hexdigest() in ours_sha:
                continue
            if not _issued_by_ours(payload, ours, openssl):
                return False, f"{path.name} holds a certificate that is not AppMageOS's"
    return True, ""


def _same_tree(a: pathlib.Path, b: pathlib.Path) -> bool:
    if not b.is_dir():
        return False
    names_a = sorted(p.name for p in a.iterdir() if p.is_file())
    names_b = sorted(p.name for p in b.iterdir())
    return names_a == names_b and all((a / n).read_bytes() == (b / n).read_bytes() for n in names_a)


def install_keys(esp, source) -> str:
    """Make ESP/loader/keys/AppMageOS equal SOURCE (a folder with the .auth
    files). Returns "installed", "unchanged" or "no-source"."""
    source = pathlib.Path(source) if source else None
    if not source or not all((source / name).is_file() for name in ENROLL_FILES):
        return "no-source"
    keys = pathlib.Path(esp) / "loader" / "keys"
    dest = keys / ENROLL_NAME
    for legacy in LEGACY_ENROLL_NAMES:
        if (keys / legacy).is_dir() and (keys / legacy).resolve() != source.resolve():
            shutil.rmtree(keys / legacy)
    if source.resolve() == dest.resolve() or _same_tree(source, dest):
        return "unchanged"
    keys.mkdir(mode=0o700, parents=True, exist_ok=True)
    staging = keys / f".{ENROLL_NAME}.new"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(mode=0o700)
    for item in sorted(source.iterdir()):
        if item.is_file():
            shutil.copyfile(item, staging / item.name)
    if dest.exists():
        shutil.rmtree(dest)
    os.rename(staging, dest)
    return "installed"


def ensure_enroll_manual(loader_conf) -> str:
    """loader.conf gets `secure-boot-enroll manual` unless it already says manual or off.
    Every other line stays as it is. Returns "added", "replaced" or "unchanged"."""
    loader_conf = pathlib.Path(loader_conf)
    text = loader_conf.read_text() if loader_conf.is_file() else ""
    lines = text.splitlines()
    values = [m.group(1) for m in (_ENROLL_RE.match(line) for line in lines) if m]
    # systemd-boot uses the last occurrence.
    if values and (values[-1] or "").lower() in SAFE_ENROLL_VALUES:
        return "unchanged"
    if values:
        lines = [ENROLL_LINE if _ENROLL_RE.match(line) else line for line in lines]
        outcome = "replaced"
    else:
        lines.append(ENROLL_LINE)
        outcome = "added"
    loader_conf.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = loader_conf.with_name(loader_conf.name + ".tmp")
    tmp.write_text("\n".join(lines) + "\n")
    os.replace(tmp, loader_conf)
    return outcome


def refresh(esp, source=None, extra_roots=(), openssl="openssl") -> dict:
    """Bring ESP (a mounted directory) to the current enrollment layout.

    SOURCE: the AppMageOS folder to install (the medium's, or the image's copy
    at SHIPPED_KEYS); EXTRA_ROOTS: other mounted boot partitions (XBOOTLDR) whose
    loader/keys/auto is checked too. Never raises."""
    esp = pathlib.Path(esp)
    report = {"removedAuto": [], "keptAuto": [], "keys": "skipped", "loaderConf": "skipped", "errors": []}
    try:
        ours = []
        for folder in (source, esp / "loader" / "keys" / ENROLL_NAME, SHIPPED_KEYS):
            ours += [der for der in our_certificates(folder) if der not in ours]
        roots = [esp, *[pathlib.Path(r) for r in extra_roots if r]]
        for root in dict.fromkeys(roots):
            auto = root / "loader" / "keys" / "auto"
            if not auto.is_dir() or auto.is_symlink():
                continue
            mine, reason = auto_folder_is_ours(auto, ours, openssl)
            if mine:
                shutil.rmtree(auto)
                report["removedAuto"].append(str(auto))
                LOG.info("removed %s: it enrolled only AppMageOS's key, which would remove Microsoft's", auto)
            else:
                report["keptAuto"].append({"path": str(auto), "reason": reason})
                LOG.warning("kept %s: %s", auto, reason)
        report["keys"] = install_keys(esp, source)
        report["loaderConf"] = ensure_enroll_manual(esp / "loader" / "loader.conf")
    except Exception as error:  # noqa: BLE001 -- best effort, reported to the caller
        report["errors"].append(str(error)[:300])
        LOG.warning("Secure Boot enrollment refresh on %s: %s", esp, error)
    return report


class StartProgramUnreadable(OSError):
    """Nobody can say whose a start program is: it, the place it lies in or one of our own certificates can't be read.
    Whoever asks then leaves the program alone."""


def start_program_is_ours(program) -> bool:
    """Whether PROGRAM, a systemd-boot on an EFI partition, is AppMageOS's: a certificate of ours is in its
    signature, one of a published version or the one this image was signed with. An
    unsigned program is nobody's; an empty or damaged file raises. This recognises files, it doesn't prove them: the firmware checks signatures."""
    data = pathlib.Path(program).read_bytes()
    try:
        header = struct.unpack_from("<I", data, 0x3C)[0]
        if data[:2] != b"MZ" or data[header:header + 4] != b"PE\0\0":
            raise StartProgramUnreadable(f"{program} is empty or damaged")
        optional = header + 24
        directories = optional + (112 if data[optional:optional + 2] == b"\x0b\x02" else 96)
        place, size = struct.unpack_from("<II", data, directories + 4 * 8)
    except struct.error as error:
        raise StartProgramUnreadable(f"{program} is empty or damaged") from error
    if place + size > len(data):
        raise StartProgramUnreadable(f"{program} is damaged: its signature is cut off")
    signature = data[place:place + size] if size else b""
    return any(certificate in signature for certificate in _our_signers())


def is_release_certificate(path, folder=RELEASE_CERTIFICATES) -> bool:
    """For the release build: whether the certificate it signs with is in the list later versions look into."""
    der = ssl.PEM_cert_to_DER_cert(pathlib.Path(path).read_text())
    return any(ssl.PEM_cert_to_DER_cert(known.read_text()) == der for known in pathlib.Path(folder).glob("*.crt"))


def _our_signers() -> list[bytes]:
    """The certificates that make a program ours. One that isn't there is fine; one that can't be read raises, because
    our own program would look like another system's without it."""
    try:
        listed = sorted(path for path in RELEASE_CERTIFICATES.iterdir() if path.suffix == ".crt")
    except FileNotFoundError:
        listed = []
    found = []
    for path in (IMAGE_CERTIFICATE, *listed):
        try:
            found.append(ssl.PEM_cert_to_DER_cert(path.read_text()))
        except FileNotFoundError:
            continue
        except ValueError as error:
            raise StartProgramUnreadable(f"our certificate {path} is damaged") from error
    if not found:
        raise StartProgramUnreadable("none of our own certificates is here")
    return found


def foreign_start_programs(esp) -> list[pathlib.Path]:
    """Every systemd-boot on the EFI partition mounted at ESP that belongs to another system. Raises OSError when
    a folder or a program can't be read: an empty list always means that everything was looked at."""
    efi = {child.name.lower(): child for child in pathlib.Path(esp).iterdir()}.get("efi")
    folders = {child.name.lower(): child for child in efi.iterdir()} if efi else {}
    found = []
    for name in ("systemd", "boot"):
        # Not glob() and is_file(): both answer "nothing there" when the drive can't be read.
        for program in sorted(folders[name].iterdir()) if name in folders else []:
            if program.suffix.lower() != ".efi" or not stat.S_ISREG(program.stat().st_mode):
                continue
            if name == "boot" and b"LoaderInfo: systemd-boot" not in program.read_bytes():
                continue            # another boot loader's: bootctl leaves it alone
            if not start_program_is_ours(program):
                found.append(program)
    return found


def may_update_start_program(find=None, state=START_PROGRAM_STATE) -> bool:
    """For systemd-boot-update.service, which replaces every older systemd-boot on the EFI partition: only when
    every one of them was read and is ours. FIND returns the EFI partition's folder, or None when there is none: then
    there is nothing to update, and nothing new is known about an earlier note. Settings reads STATE."""
    try:
        esp = (find or esp_of_this_system)()
        if esp is None:
            LOG.info("there is no EFI partition: no start program to update")
            return False
        foreign, why = foreign_start_programs(esp), "other-system"
    except OSError as error:
        foreign, why = [error], "unreadable"
    if not foreign:
        state.unlink(missing_ok=True)
        return True
    LOG.warning("the start program is not updated (%s): %s", why, ", ".join(str(path) for path in foreign))
    state.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    state.write_text(f"{why}\n")
    return False


def _bootctl_path(flag):
    """The folder bootctl prints for FLAG, or None when it says that this computer has no EFI partition. Anything else
    (no bootctl, no answer in time, another failure) raises: "none" is only what bootctl really said."""
    try:
        out = subprocess.run(["bootctl", flag], capture_output=True, text=True, timeout=30, check=False,
                             env={**os.environ, "LC_ALL": "C", "SYSTEMD_LOG_TARGET": "console", "SYSTEMD_LOG_LEVEL": "info"})
    except subprocess.SubprocessError as error:
        raise StartProgramUnreadable(f"bootctl {flag} gave no answer: {error}") from error
    value = out.stdout.strip()
    if out.returncode == 0 and value:
        return pathlib.Path(value)
    if out.returncode != 0 and "Couldn't find EFI system partition" in out.stderr:
        return None
    raise StartProgramUnreadable(f"bootctl {flag} failed ({out.returncode}): {out.stderr.strip()[-300:]}")


def esp_of_this_system():
    """The mounted EFI partition of the running system, or None when it has none. Raises when that isn't known, also when
    the firmware's variables say that this start came from one: bootctl says "none" for a partition that isn't mounted."""
    esp = _bootctl_path("--print-esp-path")
    if esp is None and disk_protection.started_from_a_partition():
        raise StartProgramUnreadable("this computer started from an EFI partition that is not mounted")
    return esp


def mounted_boot_roots():
    """(esp, [xbootldr]) of the running system; (None, []) when it has no EFI partition. Raises when that isn't known."""
    esp, boot = esp_of_this_system(), _bootctl_path("--print-boot-path")
    return esp, [boot] if boot and boot != esp else []


def refresh_running_system(source=SHIPPED_KEYS) -> dict:
    """refresh() on this system's own ESP (and XBOOTLDR), with the image's shipped keys."""
    skipped = {"removedAuto": [], "keptAuto": [], "keys": "skipped", "loaderConf": "skipped"}
    try:
        esp, extra = mounted_boot_roots()
        if not esp:
            return {**skipped, "errors": ["no ESP found"]}
        if foreign_start_programs(esp):   # the menu settings beside it are that system's too
            return {**skipped, "errors": ["another system's start program is on the EFI partition"]}
    except OSError as error:
        return {**skipped, "errors": [f"the start programs can't be read: {error}"[:300]]}
    return refresh(esp, source if pathlib.Path(source).is_dir() else None, extra)


if __name__ == "__main__":
    # ExecCondition= of systemd-boot-update.service: 0 lets it run, 1 skips it without a failure.
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    sys.exit(0 if may_update_start_program() else 1)
