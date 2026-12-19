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
import struct
import subprocess
import tempfile
import uuid

LOG = logging.getLogger("appmage-secureboot-keys")

ENROLL_NAME = "AppMageOS"
# The folder's name before 0.3.0 shipped (2026-12-18). systemd-boot shows the folder
# name in the menu ("Enroll Secure Boot keys: <name>"), so it was shortened; a
# leftover folder with the old name would be a second, duplicate entry.
LEGACY_ENROLL_NAMES = ("AppMageOS-and-Microsoft",)
# Where the image keeps a copy of the ESP's enrollment folder (scripts/build-os.sh): the
# running system cannot see its own image's /efi once the ESP is mounted there.
SHIPPED_KEYS = pathlib.Path("/usr/share/appmage/secureboot") / ENROLL_NAME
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
    keys.mkdir(parents=True, exist_ok=True)
    staging = keys / f".{ENROLL_NAME}.new"
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir()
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
    loader_conf.parent.mkdir(parents=True, exist_ok=True)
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


def mounted_boot_roots():
    """(esp, [xbootldr]) of the running system, from bootctl; (None, []) when unknown."""
    def path_of(flag):
        try:
            out = subprocess.run(["bootctl", flag], capture_output=True, text=True, timeout=30, check=False)
        except (OSError, subprocess.SubprocessError):
            return None
        value = out.stdout.strip()
        return pathlib.Path(value) if out.returncode == 0 and value else None
    esp = path_of("--print-esp-path")
    boot = path_of("--print-boot-path")
    return esp, [boot] if boot and boot != esp else []


def refresh_running_system(source=SHIPPED_KEYS) -> dict:
    """refresh() on this system's own ESP (and XBOOTLDR), with the image's shipped keys."""
    esp, extra = mounted_boot_roots()
    if not esp:
        return {"removedAuto": [], "keptAuto": [], "keys": "skipped", "loaderConf": "skipped",
                "errors": ["no ESP found"]}
    return refresh(esp, source if pathlib.Path(source).is_dir() else None, extra)
