"""UpdateEngine -- the AppMageOS release OS-update transaction authority
(delta-upgrade-pipeline-latest §9-§14, §21-§32).

A *module* in the always-running org.appmage.Root1 daemon -- no new
resident process. Long work (chunk transfer, reconstruction, verify,
commit) runs in transient units that exit when done:

  appmage-download-worker@<jobid>       chunk transfer -> inactive root
  appmage-os-update-finalize@<txn>      verity + verify + two-phase commit
  appmage-os-update-check (timer)       daily discovery, seconds, exits
  appmage-os-update-postboot            SUCCESS, at a start that counts its tries
  appmage-os-update-went-back           REVERTED, at a start that does not (the version before)

The active root+verity+UKI are never touched until a fully reconstructed,
independently verified replacement exists; only the final commit makes it
bootable (§70).
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time

import dbus

from appmage_dbus_server import signed_artifacts, system_config

STATE_DIR = pathlib.Path("/var/lib/appmage/system-update")
START_PROGRAM_FILE = STATE_DIR / "start-program"   # appmage_secureboot_keys.START_PROGRAM_STATE
TXN_FILE = STATE_DIR / "transaction.json"
PREFS_FILE = STATE_DIR / "preferences.json"
HISTORY_FILE = STATE_DIR / "history.jsonl"
ANTIREPLAY_FILE = STATE_DIR / "anti-replay.json"
STAGING = pathlib.Path("/var/cache/appmage/system-update")

INSTALLED_MARKER = pathlib.Path("/var/lib/appmage/provisioning/installed.json")
DEV_MODE_MARKER = pathlib.Path("/usr/lib/appmage/development-mode")
# Development-image update PREVIEW: the real check, download and verification of
# the published release, reconstructed into a file here instead of the inactive
# slot, and never committed, armed or applied (a dev image has no A/B slots and
# must never take a release image over). On disk under STATE_DIR, never under
# STAGING: /var/cache was a 1.5 GB tmpfs on every install mode until 0.3 and still is in
# the live session (appmage-portable-write-policy.sh), far smaller than a root image, and the
# preview has no seed, so its chunk cache (normally /var/cache/appmage/chunk-store)
# lives here too and goes with the verified file.
PREVIEW_DIR = STATE_DIR / "preview"
PREVIEW_HEADROOM_BYTES = 2 * 1024 ** 3
# desync's chunk cache for a real update: persistent on /var from 0.3
# (cache-03), uncapped by the per-account cache budget. Every chunk the
# running root cannot seed lands here, so a release that shares little with
# the running one (0.2 -> 0.3: uncompressed -> lz4hc) needs about its whole
# payload. start_update() checks the space first; a committed update empties it.
CHUNK_STORE = pathlib.Path("/var/cache/appmage/chunk-store")
# Free space kept on top of the download estimate: the estimate counts chunk
# payloads, not the cache's per-file overhead, and /var must not be filled to
# the last byte by an update.
CHUNK_STORE_MARGIN_BYTES = 1024 ** 3
PREVIEW_NOTE = ("Preview on a development image: AppMageOS checks, downloads and verifies "
                "the release here, and never installs it.")

ROOT_PARTTYPE = "4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
ROOT_VERITY_PARTTYPE = "2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
ESP_PARTTYPE = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b"
XBOOTLDR_PARTTYPE = "bc13c2ff-59e6-4262-a352-b275fd6f7172"

UPDATER_VERSION = 1
VAR_SCHEMA_VERSION = 1

DEFAULT_PREFS = {
    "checkAutomatically": True,
    "notifyAvailable": True,
    "downloadAutomatically": False,
    "restartAutomatically": False,
    "downloadOverMetered": False,
    "maintenanceWindow": {"start": "02:00", "end": "05:00"},
    "onlyWhenIdle": True,
    # Only honoured on a development image (DEV_MODE_MARKER): run the update
    # PREVIEW. Off by default; administrator-gated like every preference.
    "devImagePreview": False,
}



def _preference(key, value):
    """Whether VALUE is of the kind this preference has."""
    if key == "maintenanceWindow":
        return isinstance(value, dict) and set(value) == {"start", "end"} and all(
            isinstance(time, str) and re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", time, re.ASCII) for time in value.values())
    return key in DEFAULT_PREFS and isinstance(value, bool)


# The states in which a finalize worker may still commit; appmage-os-update-finalize reads the same set.
FINALIZING = frozenset({"TRANSFERRING_VERITY", "VERIFYING"})

STATES = {
    "IDLE", "CHECKING", "AVAILABLE", "WAITING_FOR_POLICY", "PREPARING",
    "TRANSFERRING_ROOT", "TRANSFERRING_VERITY", "VERIFYING", "COMMITTING",
    "READY_TO_RESTART", "TRIAL_BOOT", "SUCCESS", "REVERTED", "FAILED", "CANCELLED",
}


def _now():
    return int(time.time() * 1000)


def _atomic_write(path: pathlib.Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        pathlib.Path(tmp).unlink(missing_ok=True)


def _lsblk_parts(disk=None):
    """Every partition, each with the drive it is on ("disk"). lsblk lists them flat or below their drive, depending
    on its version and columns, so the drive comes from the partition's own row."""
    args = ["lsblk", "-J", "-o", "PATH,PARTTYPE,PARTUUID,PARTLABEL,SIZE,TYPE,PKNAME"]
    if disk:
        args.append(disk)
    data = json.loads(subprocess.run(args, capture_output=True, text=True, check=True, timeout=15).stdout)
    out = []
    for top in data.get("blockdevices", []):
        out.append(top)
        out.extend(top.get("children") or [])
    return [{**d, "disk": f"/dev/{d['pkname']}" if d.get("pkname") else None}
            for d in out if (d.get("type") or "") == "part"]


def _root_partitions():
    """The partitions the running root file system lies on (below its verity device)."""
    device = os.stat("/").st_dev
    try:
        return {f"/dev/{name}" for name in os.listdir(f"/sys/dev/block/{os.major(device)}:{os.minor(device)}/slaves")}
    except OSError:
        return set()


def _running_partition(parts, uuid):
    """The partition with UUID that the running system uses. A second drive with the same release, such as the stick
    it was installed from, has the same UUIDs: then the one below the running root file system counts."""
    found = [p["path"] for p in parts if (p.get("partuuid") or "").lower() == uuid]
    if len(found) > 1:
        running = _root_partitions()
        found = [path for path in found if path in running]
        if len(found) != 1:
            raise RuntimeError("another drive has the same AppMageOS release, and the running one could not be told apart")
    return found[0] if found else None


def _partnum(path):
    m = re.search(r"(\d+)$", path or "")
    return int(m.group(1)) if m else 0


def _slot_pairs(parts):
    """Root slots paired with their verity slots on one disk: the n-th root
    partition (by partition number) with the n-th verity partition. Every
    layout we create keeps that order (erase/coexist/reinstall: A, A-verity,
    B, B-verity; portable: A, A-verity, var, B, B-verity, C, C-verity).
    None when the counts differ (an old install without a B-verity slot)."""
    roots = sorted((p for p in parts if (p.get("parttype") or "").lower() == ROOT_PARTTYPE),
                   key=lambda p: _partnum(p["path"]))
    verities = sorted((p for p in parts if (p.get("parttype") or "").lower() == ROOT_VERITY_PARTTYPE),
                      key=lambda p: _partnum(p["path"]))
    if not roots or len(roots) != len(verities):
        return None
    return list(zip(roots, verities))


def _pick_target_pair(pairs, active_root, size_of):
    """The slot pair the next update is written to. Updates alternate between
    the two largest root slots. On a two-slot install that is always "the
    other one". On a portable USB (flashed root A, plus 10 GiB slots B and C
    made at setup) the small A runs only until the first update; after that
    B and C alternate and A is left alone. Rollback is unaffected: the
    previous good release is always the running one, which is never the
    target. When the running slot is not one of the two (still on A, or
    reverted to A), an empty slot of the two is preferred."""
    ranked = sorted(pairs, key=lambda pair: (-size_of(pair[0]["path"]), _partnum(pair[0]["path"])))
    top = ranked[:2]
    others = [pair for pair in top if pair[0]["path"] != active_root]
    if len(others) == 1:
        return others[0]
    others = [pair for pair in (top if len(top) == 2 else ranked) if pair[0]["path"] != active_root]
    if not others:
        return None
    empty = [pair for pair in others if (pair[0].get("partlabel") or "") == "_empty"]
    return (empty or others)[0]


def _cmdline_roothash():
    try:
        m = re.search(r"roothash=([0-9a-fA-F]{64,128})", pathlib.Path("/proc/cmdline").read_text())
        return m.group(1).lower() if m else None
    except OSError:
        return None


def _halves(roothash):
    a, b = roothash[:32], roothash[32:64]
    fmt = lambda x: f"{x[0:8]}-{x[8:12]}-{x[12:16]}-{x[16:20]}-{x[20:32]}"
    return fmt(a), fmt(b)


# Every name an AppMageOS boot image has in EFI/Linux, with or without a boot counter: the medium's own
# (appmageos-<...>.efi) and an update's (appmageos_<version>.efi). Same rule as appmage-installerd.py.
_OUR_UKI_NAME = re.compile(r"^appmageos[-_].*\.efi$", re.IGNORECASE)


def _uki_sections(path, names):
    """{name: bytes} of the NAMES a UKI (a PE file) has. Raises ValueError when PATH is no whole PE file."""
    found = {}
    with open(path, "rb") as fh:
        try:
            if fh.read(2) != b"MZ":
                raise ValueError("not a PE file")
            fh.seek(0x3c)
            fh.seek(struct.unpack("<I", fh.read(4))[0])
            magic, _machine, count, _t, _s, _n, optional, _c = struct.unpack("<4sHHIIIHH", fh.read(24))
            if magic != b"PE\0\0":
                raise ValueError("not a PE file")
            fh.seek(optional, os.SEEK_CUR)
            for row in [fh.read(40) for _ in range(count)]:
                size, _address, raw_size, offset = struct.unpack("<IIII", row[8:24])
                name = row[:8].rstrip(b"\0")
                if name in names and name not in found:
                    fh.seek(offset)
                    # Both are short texts; a damaged header must not make this read gigabytes.
                    found[name] = fh.read(min(size, raw_size, 65536))
        except struct.error as error:
            raise ValueError("not a whole PE file") from error
    return found


def _our_uki_roothash(path):
    """The root hash an AppMageOS boot image starts, "" when it names none; None when the file is not ours.
    Ours are both named and described (os-release in the image) as AppMageOS."""
    if not _OUR_UKI_NAME.match(path.name) or not path.is_file():
        return None
    sections = _uki_sections(path, (b".osrel", b".cmdline"))
    if not re.search(rb"^ID=[\"']?appmageos[\"']?\s*$", sections.get(b".osrel", b""), re.MULTILINE):
        return None
    named = re.search(rb"(?:^|\s)roothash=([0-9a-fA-F]{64,128})(?![0-9a-fA-F])", sections.get(b".cmdline", b""))
    return named.group(1).decode().lower() if named else ""


def _portal_base():
    # resolve_portal_url() is the ONE place a running AppMageOS resolves
    # which portal it talks to (admin-set override via
    # Root1.SetPortalUrl -> else the profile's baked build-time default
    # -> else the hardcoded production URL). Reading ENDPOINTS_ENV
    # directly here would skip the override entirely -- exactly the bug
    # that let this daemon never honor a self-hosted admin's portal
    # change (or a test harness's, which used to hand-edit that file).
    return system_config.resolve_portal_url().rstrip("/")


def _download(url, dest, timeout=120):
    # verified-by: _discover passes what it fetches to signed_artifacts.verify; the estimate is only a number
    # --connect-timeout: no route or no answer fails in seconds instead of the whole -m budget,
    # four times over with --retry (First-Run spec §2 rule 3: every request has a deadline).
    subprocess.run(["curl", "-fL", "--retry", "3", "--connect-timeout", "10", "-m", str(timeout), "-o", str(dest), url],
                   capture_output=True, check=True, timeout=timeout + 10)


# A check that started this long ago and never ended (the engine was restarted or killed mid-check)
# is reported as ended: "Checking for updates" must never be shown forever.
CHECK_DEADLINE_MS = 10 * 60 * 1000
# Between PREPARING and the download there is only a request to our own download manager.
PREPARE_DEADLINE_MS = 5 * 60 * 1000

# A new release that could not be saved as the normal start is saved again after this many seconds, then after
# twice as long each time up to the longest wait, and at each start of the engine.
START_ENTRY_WAIT, START_ENTRY_WAIT_MAX = 60, 3600

# curl exit codes that mean the update server was not reached (resolve, connect, timeout, TLS, HTTP error).
_UNREACHABLE_CURL = {5, 6, 7, 18, 22, 28, 35, 47, 52, 55, 56, 60}


def check_error_code(error):
    """The code a failed check is reported with; the person reads a translated sentence for it.
    unreachable: the update server did not answer (or answered an error); verify: what came back is
    not a signed AppMageOS release for this computer (a network sign-in page answers like this);
    stale: it is signed but past its expiry (or this computer's clock is wrong); failed: anything else."""
    if isinstance(error, subprocess.CalledProcessError) and error.cmd and str(error.cmd[0]).endswith("curl"):
        return "unreachable" if error.returncode in _UNREACHABLE_CURL else "failed"
    if isinstance(error, subprocess.TimeoutExpired):
        return "unreachable"
    if isinstance(error, signed_artifacts.SignedArtifactError):
        return "stale" if error.code == "stale" else "verify"
    if isinstance(error, (ValueError, KeyError)):
        return "verify"
    return "failed"


# Why an update failed, as the session is told it. People read a translated sentence for the code
# (UpdatesPanel FAILURE_WORDS); the raw text stays in the transaction, the history and the journal.
FAILURE_CODES = frozenset({"no-space", "slot-too-small", "download", "verify", "restart-prepare", "failed"})


class SystemUpdateOperations:
    # When the normal start is next tried again (time.monotonic), and the wait after that.
    _start_entry_at, _start_entry_wait = 0, START_ENTRY_WAIT

    def __init__(self, service):
        self.service = service
        # The state is read on the main loop while the lane works on it.
        self._state_lock = threading.RLock()
        for d in (STATE_DIR, STAGING):
            try:
                d.mkdir(parents=True, exist_ok=True, mode=0o700)
            except OSError:
                pass

    # ---- persistence ------------------------------------------------
    def _txn(self):
        try:
            return json.loads(TXN_FILE.read_text())
        except (OSError, ValueError):
            return {"state": "IDLE"}

    def state(self):
        """Where the update stands, as one of STATES."""
        return self._txn().get("state") or "IDLE"

    def _set_txn(self, **changes):
        with self._state_lock:
            txn = self._txn()
            txn.update(changes)
            txn["updatedAt"] = _now()
            if changes.get("state") in STATES:
                txn["state"] = changes["state"]
            _atomic_write(TXN_FILE, json.dumps(txn, indent=2) + "\n")
        self.service.SystemUpdateStatusChanged(json.dumps(self._public(txn)))
        return txn

    def _prefs(self):
        try:
            stored = json.loads(PREFS_FILE.read_text())
        except (OSError, ValueError):
            stored = None
        # A value of a wrong kind counts as never set: it must not end the check for updates.
        return {**DEFAULT_PREFS, **{key: value for key, value in (stored if isinstance(stored, dict) else {}).items() if _preference(key, value)}}

    def _antireplay(self):
        """The release floor: the higher of the image's own sequence and the highest one this
        computer has staged. A missing or unreadable file never lowers it below the image's."""
        try:
            record = json.loads(ANTIREPLAY_FILE.read_text())
            stored = int(record.get("highestTrustedRelease", 0))
        except (OSError, ValueError, TypeError, AttributeError):
            record, stored = {}, 0
        return {**record, "highestTrustedRelease": max(stored, signed_artifacts.image_sequence())}

    def _history_append(self, entry):
        entry["at"] = _now()
        with open(HISTORY_FILE, "a") as fh:
            fh.write(json.dumps(entry) + "\n")

    # ---- environment ---------------------------------------------
    def _is_release_installed(self):
        return INSTALLED_MARKER.exists() and not DEV_MODE_MARKER.exists()

    def _is_dev_image(self):
        return DEV_MODE_MARKER.exists()

    def _preview_enabled(self):
        return self._is_dev_image() and bool(self._prefs().get("devImagePreview"))

    def _mode(self):
        if self._is_dev_image():
            return "development"
        return "installed" if self._is_release_installed() else "live"

    def _running_version(self):
        try:
            for line in pathlib.Path("/etc/os-release").read_text().splitlines():
                if line.startswith("IMAGE_VERSION="):
                    return line.split("=", 1)[1].strip().strip('"')
        except OSError:
            pass
        return "0.0.0"

    def _active_pair(self):
        rh = _cmdline_roothash()
        if not rh:
            raise RuntimeError("no roothash on the kernel command line -- not a verity release")
        data_uuid, verity_uuid = _halves(rh)
        parts = _lsblk_parts()
        active_root = _running_partition(parts, data_uuid)
        active_verity = _running_partition(parts, verity_uuid)
        if not active_root or not active_verity:
            raise RuntimeError("could not locate the active root/verity partitions")
        return {"roothash": rh, "root": active_root, "verity": active_verity,
                "rootUuid": data_uuid, "verityUuid": verity_uuid}

    def _inactive_pair(self):
        active = self._active_pair()
        parts = _lsblk_parts()
        disk = next((p.get("disk") for p in parts if p.get("path") == active["root"]), None)
        if not disk:
            raise RuntimeError("could not tell which drive the running system is on")
        parts = [p for p in parts if p.get("disk") == disk]
        pairs = _slot_pairs(parts)
        if pairs:
            sizes = {}

            def size_of(path):
                if path not in sizes:
                    sizes[path] = _blk_bytes(path)
                return sizes[path]

            if len(pairs) == 2:
                # Two slots: the other root and the other verity, whatever
                # their partition numbers (an alongside install fills gaps).
                root = next(r for r, _v in pairs if r["path"] != active["root"])
                verity = next(v for _r, v in pairs if v["path"] != active["verity"])
            else:
                pair = _pick_target_pair(pairs, active["root"], size_of)
                if not pair:
                    raise RuntimeError("no inactive root/verity slot found -- image lacks the B slots")
                root, verity = pair
            if root["path"] == active["root"] or verity["path"] == active["verity"]:
                raise RuntimeError("refusing: inactive slot resolves to the running pair")
            return {"root": root["path"], "verity": verity["path"],
                    "rootBytes": size_of(root["path"]), "verityBytes": _blk_bytes(verity["path"])}
        return self._legacy_inactive_pair(parts, active)

    def _legacy_inactive_pair(self, parts, active):
        """Pairs by label for a layout whose root and verity counts differ."""
        inact_root = next((p for p in parts
                           if (p.get("parttype") or "").lower() == ROOT_PARTTYPE
                           and (p.get("partlabel") or "") == "_empty"), None)
        inact_verity = next((p for p in parts
                             if (p.get("parttype") or "").lower() == ROOT_VERITY_PARTTYPE
                             and (p.get("partlabel") or "") == "_empty"), None)
        # After the first update the inactive slot is version-labelled, not
        # _empty -- fall back to "the root/verity of this type that is NOT
        # the active one".
        if not inact_root:
            inact_root = next((p for p in parts
                               if (p.get("parttype") or "").lower() == ROOT_PARTTYPE
                               and p["path"] != active["root"]), None)
        if not inact_verity:
            inact_verity = next((p for p in parts
                                 if (p.get("parttype") or "").lower() == ROOT_VERITY_PARTTYPE
                                 and p["path"] != active["verity"]), None)
        if not inact_root or not inact_verity:
            raise RuntimeError("no inactive root/verity slot found -- image lacks the B slots")
        if inact_root["path"] == active["root"] or inact_verity["path"] == active["verity"]:
            raise RuntimeError("refusing: inactive slot resolves to the running pair")
        return {"root": inact_root["path"], "verity": inact_verity["path"],
                "rootBytes": _blk_bytes(inact_root["path"]),
                "verityBytes": _blk_bytes(inact_verity["path"])}

    def _boot_dir(self):
        parts = _lsblk_parts()
        p = next((x for x in parts if (x.get("parttype") or "").lower() == XBOOTLDR_PARTTYPE), None) \
            or next((x for x in parts if (x.get("parttype") or "").lower() == ESP_PARTTYPE), None)
        if not p:
            raise RuntimeError("no ESP/XBOOTLDR partition")
        # Whichever is mounted at /boot or /efi.
        for mp in ("/boot", "/efi"):
            src = subprocess.run(["findmnt", "-nro", "SOURCE", mp], capture_output=True, text=True).stdout.strip()
            if src:
                return pathlib.Path(mp) / "EFI" / "Linux", src
        return pathlib.Path("/boot/EFI/Linux"), p["path"]

    # ---- discovery (§12-§14) ------------------------------------
    def check_for_update(self, sender):
        preview = self._preview_enabled()
        if not self._is_release_installed() and not preview:
            if self._is_dev_image():
                return json.dumps({"ok": True, "state": "IDLE", "reason": "development-image",
                                   "message": ("This is a development image: it never installs AppMageOS "
                                               "updates. An administrator can turn on the update preview "
                                               "in Settings > Updates to check, download and verify the "
                                               "published release without installing it.")})
            return json.dumps({"ok": True, "state": "IDLE",
                               "reason": "not-a-release-install",
                               "message": "Updates are only available on an installed release system."})
        if self._txn().get("state") in {"PREPARING", "TRANSFERRING_ROOT", "TRANSFERRING_VERITY",
                                        "VERIFYING", "COMMITTING", "READY_TO_RESTART"}:
            # Something is already in flight or staged: report it, never reset it.
            return json.dumps({"ok": True, **self._public(self._txn())})
        self._set_txn(state="CHECKING", startedAt=_now(), preview=preview, failureMessage=None)
        try:
            result = self._discover()
        except Exception as error:  # noqa: BLE001
            # The check always ends: IDLE with a code (unreachable / verify / failed) the session
            # words; the raw text goes to the journal only, never to the person (spec §4).
            code = check_error_code(error)
            log = getattr(self.service, "log", None)
            if log is not None:
                log.warning("update: check failed (%s): %s", code, error)
            self._set_txn(state="IDLE", lastCheckError=code, lastCheckFailedAt=_now())
            raise dbus.exceptions.DBusException(f"update-check:{code}", name="org.appmage.Root1.Error.OperationFailed")
        if preview and result.get("state") == "AVAILABLE":
            result["message"] = f"AppMageOS {result['targetVersion']} is available. {PREVIEW_NOTE}"
        result.setdefault("lastCheckError", None)
        self._set_txn(**result)
        return json.dumps({"ok": True, **self._public(self._txn())})

    def _discover(self):
        with tempfile.TemporaryDirectory(prefix="appmage-upd-check.") as work:
            return self._discover_in(pathlib.Path(work))

    def _discover_in(self, work):
        base = f"{_portal_base()}/artifacts/public/updates"
        ch, chsig = work / "stable.json", work / "stable.json.sig"
        _download(f"{base}/channels/stable.json", ch, timeout=30)
        _download(f"{base}/channels/stable.json.sig", chsig, timeout=30)
        running = self._running_version()
        highest = self._antireplay()["highestTrustedRelease"]
        try:
            channel = signed_artifacts.verify(ch, chsig, "os-channel", floor=highest)
        except signed_artifacts.SignedArtifactError as error:
            if error.code != "older":
                raise
            return {"state": "IDLE", "lastCheckedAt": _now(),
                    "message": "No update (a newer release was already seen)."}
        seq = channel["releaseSequence"]
        if seq == signed_artifacts.image_sequence() and channel["version"] != running:
            # The channel is where this image already is (a pre-release image without a sequence of
            # its own): offering that release would be a step back.
            return {"state": "IDLE", "lastCheckedAt": _now(), "message": "AppMageOS is up to date."}

        man_rel = channel["manifest"]
        man, mansig = work / "manifest.json", work / "manifest.json.sig"
        _download(f"{base}/{man_rel}", man, timeout=30)
        _download(f"{base}/{man_rel}.sig", mansig, timeout=30)
        manifest = signed_artifacts.verify(man, mansig, "os-manifest", floor=seq,
                                           version=channel["version"], releaseSequence=seq)
        if hashlib.sha256(man.read_bytes()).hexdigest() != channel["manifestSha256"]:
            raise signed_artifacts.SignedArtifactError("manifest hash does not match the channel pointer")

        if manifest["version"] == running and seq <= highest:
            return {"state": "IDLE", "lastCheckedAt": _now(), "message": "AppMageOS is up to date."}
        if int(manifest.get("requirements", {}).get("minimumUpdaterVersion", 1)) > UPDATER_VERSION:
            return {"state": "IDLE", "lastCheckedAt": _now(),
                    "message": "This update needs a newer updater. It will arrive in a prior step."}
        min_compat = int(manifest.get("requirements", {}).get("minimumCompatibleVarSchemaVersion", 1))
        if min_compat > VAR_SCHEMA_VERSION:
            return {"state": "IDLE", "lastCheckedAt": _now(),
                    "message": "This update is not compatible with your data. Reinstall required."}

        est = self._estimate_download(base, manifest)
        # Byte for byte: finalize compares this file with manifestSha256 before it commits anything.
        _atomic_write(STAGING / "manifest.json", man.read_bytes().decode("utf-8"))
        return {
            "state": "AVAILABLE", "lastCheckedAt": _now(),
            "sourceVersion": running, "targetVersion": manifest["version"],
            "releaseSequence": seq, "manifestSha256": channel["manifestSha256"],
            "downloadBytesEstimate": est, "manifest": manifest,
            "message": f"AppMageOS {manifest['version']} is available.",
        }

    def _chunk_store_shortfall(self, txn, manifest):
        """None when /var/cache can hold the chunks this update will download
        (the check-time estimate, else the whole payload) plus
        CHUNK_STORE_MARGIN_BYTES; otherwise (text for the log, bytes needed, bytes free)."""
        estimate = txn.get("downloadBytesEstimate")
        if not isinstance(estimate, int) or estimate < 0:
            estimate = int(manifest["root"]["payloadSize"])
        need = estimate + CHUNK_STORE_MARGIN_BYTES
        probe = CHUNK_STORE if CHUNK_STORE.exists() else CHUNK_STORE.parent
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        free = shutil.disk_usage(probe).free
        if free >= need:
            return None
        gb = lambda n: f"{n / 1000 ** 3:.1f} GB"  # noqa: E731
        return (f"Not enough free space to download this update: it needs {gb(need)} free on the "
                f"system data partition and {gb(free)} is free. Free some space, then try again.", need, free)

    def _prune_chunk_store(self):
        """A committed update's chunks are never read again: the next update
        seeds from the running root. Empties the cache, keeps the folder."""
        try:
            entries = list(CHUNK_STORE.iterdir())
        except OSError:
            return
        for entry in entries:
            try:
                if entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry)
                else:
                    entry.unlink()
            except OSError as error:
                self.service.log.warning("update: chunk store prune skipped %s: %s", entry, error)

    def _estimate_download(self, base, manifest):
        with tempfile.TemporaryDirectory(prefix="appmage-upd-est.") as work:
            return self._estimate_download_in(pathlib.Path(work), base, manifest)

    def _estimate_download_in(self, work, base, manifest):
        # unsigned-download: an index read once to estimate the download size, then dropped
        try:
            tgt = work / "root.caibx"
            _download(f"{base}/releases/{manifest['version']}/root.caibx", tgt, timeout=60)
            seed_url = f"{base}/releases/{self._running_version()}/root.caibx"
            seed = work / "seed.caibx"
            seed_args = []
            try:
                # No verity root (a development image) just means no seed:
                # the estimate is then every chunk not already cached.
                active = self._active_pair()
                _download(seed_url, seed, timeout=60)
                seed_args = ["--seed", f"{seed}:{active['root']}", "--regenerate-invalid-seeds"]
            except Exception:  # noqa: BLE001
                pass
            store = f"{base}/store/v1/"
            info = subprocess.run(
                ["/usr/lib/appmage/desync", "info", "-s", store,
                 "-c", str(CHUNK_STORE), *seed_args, str(tgt)],
                capture_output=True, text=True, timeout=180, check=True,
            )
            return json.loads(info.stdout).get("dedup-size-not-in-seed-nor-cache")
        except Exception:  # noqa: BLE001
            return manifest.get("root", {}).get("payloadSize")

    # ---- staging + commit (§21-§27) --------------------------------
    def start_update(self, sender):
        txn = self._txn()
        if txn.get("state") not in {"AVAILABLE", "FAILED", "WAITING_FOR_POLICY"}:
            raise dbus.exceptions.DBusException(
                "No update is available to start.", name="org.appmage.Root1.Error.InvalidArgument")
        manifest = txn.get("manifest") or json.loads((STAGING / "manifest.json").read_text())
        base = f"{_portal_base()}/artifacts/public/updates"
        if self._is_dev_image():
            # The guard: a development image never stages into a slot.
            if not (txn.get("preview") and self._preview_enabled()):
                raise dbus.exceptions.DBusException(
                    "A development image never installs AppMageOS updates.",
                    name="org.appmage.Root1.Error.NotAuthorized")
            return self._start_preview(txn, manifest, base)
        active = self._active_pair()
        inactive = self._inactive_pair()

        # Pre-flight (§21).
        need = int(manifest["root"]["payloadSize"])
        if inactive["rootBytes"] < need:
            return self._fail(txn, "slot-too-small", "The installed update slot is too small for this release. Reinstall required.")
        if inactive["verityBytes"] < int(manifest["verity"]["size"]):
            return self._fail(txn, "slot-too-small", "The verity slot is too small for this release.")
        space = self._chunk_store_shortfall(txn, manifest)
        if space:
            return self._fail(txn, "no-space", space[0], needBytes=space[1], freeBytes=space[2])
        try:
            self._prune_stale_ukis_for(inactive["root"], active)
        except OSError as error:
            # The slot must not be overwritten while an entry still starts it; the new image could not be put there either.
            return self._fail(txn, "failed", f"The boot partition could not be prepared: {error}")
        except Exception as error:  # noqa: BLE001 -- retention is best-effort
            self.service.log.warning("update: UKI prune skipped: %s", error)

        txnid = f"{int(time.time())}-{manifest['version']}"
        self._set_txn(state="PREPARING", failureMessage=None, transactionId=txnid,
                      sourceVersion=self._running_version(), targetVersion=manifest["version"],
                      releaseSequence=int(manifest["releaseSequence"]),
                      targetRootPartition=inactive["root"], targetVerityPartition=inactive["verity"],
                      expectedRootPartUuid=manifest["root"]["expectedPartUuid"],
                      expectedVerityPartUuid=manifest["verity"]["expectedPartUuid"],
                      expectedRootHash=manifest["roothash"], startedAt=_now())

        # Root transfer via the DownloadManager desync-blob provider ->
        # straight into the inactive root device (§22). The worker writes to
        # metadata.destinationPath; for internal-update-target we set it to
        # the verified inactive block device via targetDevicePath.
        spec = {
            "provider": "desync-blob", "title": f"AppMageOS {manifest['version']} Update",
            "artifact": f"system-update/{txnid}/root.caibx",
            "destinationClass": "internal-update-target",
            "sources": [f"{base}/releases/{manifest['version']}/root.caibx"],
            "caibxUrl": f"{base}/releases/{manifest['version']}/root.caibx",
            "caibxSha256": manifest["root"].get("indexSha256"),
            "seedIndexUrl": f"{base}/releases/{self._running_version()}/root.caibx",
            "seedDevice": active["root"],
            "chunkStoreUrl": f"{base}/store/v1/",
            "transactionId": txnid,
            "targetDevicePath": inactive["root"],
        }
        job = json.loads(self.service.download_manager._create(
            spec, owner_uid=0, allow_internal=True))

        self._set_txn(state="TRANSFERRING_ROOT", rootJobId=job["jobId"], _portalBase=base)
        # A dedicated finalize unit picks up once the root job succeeds --
        # started by the state pump below.
        return json.dumps({"ok": True, "transactionId": txnid, "rootJobId": job["jobId"]})

    def _start_preview(self, txn, manifest, base):
        """The real transfer (DownloadManager desync-blob, every chunk hash-checked,
        the index checked against the signed manifest) into a file under
        PREVIEW_DIR; the verify step then checks verity, UKI and the dm-verity
        root hash exactly as finalize does, and stops at READY_TO_RESTART."""
        # The reconstructed root, its compressed chunks (at most the root again) and the verity file.
        need = 2 * int(manifest["root"]["payloadSize"]) + int(manifest["verity"]["size"]) + PREVIEW_HEADROOM_BYTES
        # One preview at a time: whatever an earlier, failed attempt left (up to a
        # whole root image) goes before the space check.
        self._clear_preview_files()
        PREVIEW_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
        free = shutil.disk_usage(PREVIEW_DIR).free
        if free < need:
            return self._fail(txn, "no-space", needBytes=need, freeBytes=free, detail="Not enough free space in /var to download the update preview.")
        txnid = f"{int(time.time())}-{manifest['version']}-preview"
        root_file = PREVIEW_DIR / txnid / "root.img"
        root_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._set_txn(state="PREPARING", preview=True, failureMessage=None, transactionId=txnid,
                      sourceVersion=self._running_version(), targetVersion=manifest["version"],
                      releaseSequence=int(manifest["releaseSequence"]),
                      previewRootPath=str(root_file), expectedRootHash=manifest["roothash"],
                      startedAt=_now(), progress=0)
        spec = {
            "provider": "desync-blob", "title": f"AppMageOS {manifest['version']} Update (preview)",
            "artifact": f"preview/{txnid}/root.img",
            "destinationClass": "internal-update-target",
            "sources": [f"{base}/releases/{manifest['version']}/root.caibx"],
            "caibxUrl": f"{base}/releases/{manifest['version']}/root.caibx",
            "caibxSha256": manifest["root"].get("indexSha256"),
            "chunkStoreUrl": f"{base}/store/v1/",
            "transactionId": txnid,
            "expectedBytes": int(manifest["root"]["payloadSize"]),
            # Internal-only overrides: a file on disk, never a partition, and a
            # chunk cache beside it instead of the tmpfs one.
            "targetDevicePath": str(root_file),
            "chunkCacheDir": str(root_file.parent / "chunks"),
        }
        job = json.loads(self.service.download_manager._create(spec, owner_uid=0, allow_internal=True))
        self._set_txn(state="TRANSFERRING_ROOT", rootJobId=job["jobId"], _portalBase=base)
        return json.dumps({"ok": True, "transactionId": txnid, "rootJobId": job["jobId"], "preview": True})

    def _start_preview_verify(self, txnid):
        # A transient unit, like finalize but without any device or ESP
        # access: it reads the reconstructed file and writes only the staging
        # directories.
        try:
            self.service.run_command(
                ["systemd-run", "--no-block", "--collect", "--quiet",
                 f"--unit=appmage-os-update-preview-{txnid}",
                 "--property=ProtectSystem=strict", "--property=ProtectHome=yes",
                 "--property=PrivateDevices=yes", "--property=NoNewPrivileges=yes",
                 "--property=ReadWritePaths=/var/lib/appmage/system-update /var/cache/appmage/system-update",
                 "/usr/lib/appmage/appmage-os-update-finalize", "--preview", txnid], timeout=15)
            self._set_txn(state="VERIFYING")
        except Exception as error:  # noqa: BLE001
            self._fail(self._txn(), "failed", f"Could not start verification: {error}")

    def _clear_preview_files(self):
        shutil.rmtree(PREVIEW_DIR, ignore_errors=True)

    def _fail(self, txn, code, detail, needBytes=None, freeBytes=None):
        code = code if code in FAILURE_CODES else "failed"
        self._history_append({"event": "failed", "targetVersion": txn.get("targetVersion"),
                              "code": code, "reason": detail})
        self._set_txn(state="FAILED", failureCode=code, failureMessage=detail,
                      failureNeedBytes=needBytes, failureFreeBytes=freeBytes)
        self.service.log.event("error", "system_update.failed", detail, code=code,
                               targetVersion=txn.get("targetVersion"))
        self.service.SystemUpdateFailed(json.dumps({"code": code}))
        return json.dumps({"ok": False, "code": code})

    def _prune_stale_ukis_for(self, target_dev, active):
        """§21.10 -- before TARGET_DEV is overwritten, remove the boot image that starts it, and ours that start
        no root partition any more (their space is what the new one needs). Every other file stays: the running
        system's image, those of other intact slots, and everything that is not ours. Raises OSError when the
        target's image can't be removed."""
        boot_dir, _src = self._boot_dir()
        try:
            entries = sorted(boot_dir.iterdir())
        except FileNotFoundError:
            return
        parts = _lsblk_parts()
        target = next((p.get("partuuid") or "" for p in parts if p["path"] == target_dev), "").lower()
        roots = {(p.get("partuuid") or "").lower() for p in parts
                 if (p.get("parttype") or "").lower() == ROOT_PARTTYPE}
        # The running image: by the root hash inside it, or by its name (the medium's own carries the hash, an
        # update's the version; systemd-bless-boot strips the boot counter).
        running_uki = f"appmageos_{self._running_version()}.efi"
        removed = False
        for entry in entries:
            name = entry.name.lower()
            if active["roothash"][:32] in name or re.sub(r"\+\d+(-\d+)?(?=\.efi$)", "", name) == running_uki:
                continue
            if re.match(r"appmageos[-_].*\.efi\.tmp$", name):
                # Half a boot image of an update that failed: nothing starts it, and the next one needs its space.
                try:
                    entry.unlink()
                    removed = True
                except OSError as error:
                    self.service.log.warning("update: the unfinished boot image %s could not be removed: %s", entry.name, error)
                continue
            try:
                roothash = _our_uki_roothash(entry)
            except (OSError, ValueError) as error:
                self.service.log.warning("update: the boot image %s could not be read and stays: %s", entry.name, error)
                continue
            if not roothash or roothash == active["roothash"].lower():
                continue
            root = _halves(roothash)[0]
            if root != target and root in roots:
                continue
            try:
                entry.unlink()
                removed = True
            except OSError as error:
                if root == target:
                    raise
                self.service.log.warning("update: the old boot image %s could not be removed: %s", entry.name, error)
        if removed:
            # On the disk before the first byte of the slot changes: a power cut must not bring the entry back.
            folder = os.open(boot_dir, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(folder)
            finally:
                os.close(folder)

    def pump(self):
        """Cheap GLib-timeout tick -- advances an in-flight transaction.
        Only does work when a transaction is active, or a finished one left the normal start unsaved."""
        txn = self._txn()
        if txn.get("startEntryPending"):
            self._retry_new_release(txn["startEntryPending"])
        state = txn.get("state")
        if state in FINALIZING:
            self._settle_finalize(txn)
            return True
        if state == "PREPARING" and _now() - int(txn.get("startedAt") or 0) > PREPARE_DEADLINE_MS:
            # The engine stopped before the download began: nothing else would end this, and it refuses restarts.
            self._fail(txn, "download", "The update download was never started.")
            return True
        if state != "TRANSFERRING_ROOT":
            return True
        from appmage_dbus_server.jobs import JobStore
        js = JobStore()
        if state == "TRANSFERRING_ROOT":
            try:
                rec = js.get(txn["rootJobId"])
            except OSError:
                return True  # the disk could not give it just now
            except Exception:  # noqa: BLE001 - it is gone or damaged: nothing would ever end this transaction
                self._fail(txn, "download", "The record of the update download is gone.")
                return True
            if rec["state"] == "failed":
                self._fail(txn, "download", f"The update download failed: {rec.get('reason') or 'unknown'}")
            elif rec["state"] == "cancelled":
                # As a task, or by a shutdown: not through cancel_update, which has ended the transaction itself.
                self._cancelled(txn)
            elif rec["state"] == "succeeded":
                self._set_txn(state="TRANSFERRING_VERITY", progress=100)
                if txn.get("preview"):
                    self._start_preview_verify(txn["transactionId"])
                else:
                    self._start_finalize(txn["transactionId"])
            else:
                # surface live transfer progress to the UI (spec §53: the
                # panel shows the state; the bar just decorates it)
                md = rec.get("metadata") or {}
                self._set_txn(progress=rec.get("progress"),
                              bytesDone=md.get("bytesDone"),
                              bytesTotal=md.get("bytesTotal") or md.get("bytesToDownload"))
        return True

    def _start_finalize(self, txnid):
        # Fire-and-forget: the finalize oneshot runs for minutes (verity
        # download + dm-verity verify + commit) and reports back via
        # finalize_result(). `systemctl start` without --no-block would
        # block on the oneshot and time out.
        try:
            self.service.run_command(
                ["systemctl", "start", "--no-block",
                 f"appmage-os-update-finalize@{txnid}.service"], timeout=15)
            self._set_txn(state="VERIFYING")
        except Exception as error:  # noqa: BLE001
            self._fail(self._txn(), "failed", f"Could not start finalization: {error}")

    # ---- called by the finalize worker via rootctl ---------------
    def finalize_result(self, payload_json, sender):
        # Only the local finalize unit (root, via appmage-rootctl) calls this.
        if self.service.sender_uid(sender) != 0:
            raise dbus.exceptions.DBusException("not permitted", name="org.appmage.Root1.Error.NotAuthorized")
        p = json.loads(payload_json)
        txn = self._txn()
        if txn.get("state") not in FINALIZING:
            # Cancelled (or already ended) while the worker ran: its answer arms nothing.
            self.service.log.warning("update: a finalize result in state %s was ignored", txn.get("state"))
            return json.dumps({"ok": True, "ignored": True})
        if txn.get("preview"):
            # Verified, and that is where a preview stops: no anti-replay
            # bump, nothing armed, nothing bootable.
            if p.get("ok"):
                self._history_append({"event": "previewVerified", "targetVersion": txn.get("targetVersion")})
                self._set_txn(state="READY_TO_RESTART", readyAt=_now(),
                              message=(f"AppMageOS {txn.get('targetVersion')} is downloaded and verified: "
                                       f"ready to install, restart to apply. {PREVIEW_NOTE}"))
            else:
                self._fail(txn, p.get("code") or "failed", p.get("message") or "Update verification failed.")
            return json.dumps({"ok": True})
        if p.get("ok"):
            self._history_append({"event": "staged", "targetVersion": txn.get("targetVersion")})
            ar = self._antireplay()
            ar["highestTrustedRelease"] = max(ar.get("highestTrustedRelease", 0),
                                              int(txn.get("releaseSequence", 0)))
            _atomic_write(ANTIREPLAY_FILE, json.dumps(ar, indent=2) + "\n")
            try:
                self._arm_next_boot(txn.get("targetVersion"))
            except RuntimeError as error:
                self._fail(txn, "restart-prepare", str(error))
                return json.dumps({"ok": True})
            self._set_txn(state="READY_TO_RESTART", readyAt=_now())
            self._prune_chunk_store()
            self.service.SystemUpdateReady(json.dumps({"version": txn.get("targetVersion")}))
        else:
            self._fail(txn, p.get("code") or "failed", p.get("message") or "Update verification failed.")
        return json.dumps({"ok": True})

    # ---- status / apply / cancel / prefs / history (§59) ---------
    def update_status(self, sender):
        txn = self._txn()
        if txn.get("state") == "CHECKING" and _now() - int(txn.get("startedAt") or 0) > CHECK_DEADLINE_MS:
            # A check that never ended (the engine stopped mid-check): ended, as unreachable.
            txn = self._set_txn(state="IDLE", lastCheckError="unreachable", lastCheckFailedAt=_now())
        return json.dumps({"ok": True, **self._public(txn),
                           # Why the start program isn't updated: "other-system" or "unreadable".
                           "startProgram": START_PROGRAM_FILE.read_text().strip() if START_PROGRAM_FILE.exists() else "own",
                           "runningVersion": self._running_version(),
                           "mode": self._mode(),
                           "previewAvailable": self._is_dev_image(),
                           "previewEnabled": self._preview_enabled()})

    def apply_pending_update(self, sender):
        if self._is_dev_image() or self._txn().get("preview"):
            raise dbus.exceptions.DBusException(
                f"Nothing is applied on a development image. {PREVIEW_NOTE}",
                name="org.appmage.Root1.Error.NotAuthorized")
        if self._txn().get("state") != "READY_TO_RESTART":
            raise dbus.exceptions.DBusException("No staged update is ready to apply.",
                                                name="org.appmage.Root1.Error.InvalidArgument")
        self._set_txn(state="TRIAL_BOOT", restartRequestedAt=_now())
        self.service.run_command(["systemctl", "reboot"], timeout=30)
        return json.dumps({"ok": True})

    def cancel_update(self, sender):
        txn = self._txn()
        if txn.get("state") in {"IDLE", "SUCCESS"} or (
                txn.get("state") == "READY_TO_RESTART" and not txn.get("preview")):
            return json.dumps({"ok": True, **self._public(txn)})
        for key in ("rootJobId",):
            if txn.get(key):
                try:
                    self.service.run_command(
                        ["systemctl", "kill", "--signal=INT",
                         f"appmage-download-worker@{txn[key]}.service"], timeout=15)
                except Exception:  # noqa: BLE001
                    pass
        if txn.get("state") in FINALIZING and txn.get("transactionId"):
            self._stop_finalize(txn)
        self._cancelled(txn)
        return json.dumps({"ok": True})

    def _cancelled(self, txn):
        self._history_append({"event": "cancelled", "targetVersion": txn.get("targetVersion")})
        if txn.get("preview"):
            self._clear_preview_files()
        self._set_txn(state="CANCELLED")

    @staticmethod
    def _finalize_unit(txn):
        return (f"appmage-os-update-preview-{txn['transactionId']}.service" if txn.get("preview")
                else f"appmage-os-update-finalize@{txn['transactionId']}.service")

    def _settle_finalize(self, txn):
        """A worker that reports does so before it ends. One that was killed, or lost to a power cut, never will."""
        from appmage_dbus_server.jobs import unit_gone
        if not txn.get("transactionId") or not unit_gone(self.service, self._finalize_unit(txn), start_counts=True):
            return
        # Its result may have arrived since, in another thread. It reports before it ends, so this read is the last word.
        now = self._txn()
        if now.get("transactionId") != txn["transactionId"] or now.get("state") not in FINALIZING:
            return
        if not txn.get("preview") and txn.get("targetVersion") == self._running_version():
            return  # it was committed, and this is its first boot: mark_boot_result says how that went
        self._stop_finalize(txn)
        self._fail(txn, "failed", "The verification of the update ended without a result.")

    def _stop_finalize(self, txn):
        """End the verification of a cancelled update and take back what it may just have put on the
        boot partition. `systemctl stop` returns when the worker is gone, so nothing is written later."""
        self.service.run_command(["systemctl", "stop", self._finalize_unit(txn)], timeout=100)
        target = txn.get("targetVersion")
        if txn.get("preview") or not target or target == self._running_version():
            return
        for entry in self._boot_dir()[0].glob(f"appmageos_{target}+*.efi*"):
            entry.unlink(missing_ok=True)

    def _arm_next_boot(self, target_version):
        """Point the NEXT boot at the staged release: LoaderEntryOneShot, which
        outranks loader.conf's "default @saved" and is used up by one boot.
        That is the trial: a release that fails to boot leaves the previous
        one as the normal start. systemd-boot does not remember an entry
        started this way, so the new release makes itself the normal start
        once it is up (_keep_new_release, from mark_boot_result). The entry
        id is "appmageos_<version>.efi" -- the on-disk UKI's boot-counter
        suffix stripped, and lowercase because systemd-boot only case-folds
        non-counted entry ids (see _prune_stale_ukis_for / the finalize
        script)."""
        if not target_version:
            return
        entry_id = f"appmageos_{target_version}.efi"
        try:
            self.service.run_command(["bootctl", "set-oneshot", entry_id], timeout=30)
        except Exception as error:  # noqa: BLE001
            raise RuntimeError(f"could not arm the staged release for next boot: {error}")

    def get_preferences(self, sender):
        return json.dumps({"ok": True, "preferences": self._prefs()})

    def set_preferences(self, payload_json, sender):
        try:
            incoming = json.loads(payload_json)
        except ValueError:
            incoming = None
        if not isinstance(incoming, dict) or not all(_preference(key, incoming[key]) for key in DEFAULT_PREFS if key in incoming):
            raise dbus.exceptions.DBusException("Invalid update preferences. Nothing was changed.",
                                                name="org.appmage.Root1.Error.InvalidArgument")
        prefs = self._prefs()
        for key in DEFAULT_PREFS:
            if key in incoming:
                prefs[key] = incoming[key]
        _atomic_write(PREFS_FILE, json.dumps(prefs, indent=2) + "\n")
        if not prefs.get("devImagePreview") and self._txn().get("preview"):
            # Preview turned off: drop whatever it held (a running transfer too).
            self.cancel_update(sender)
            self._set_txn(state="IDLE", preview=False, message=None)
        return json.dumps({"ok": True, "preferences": prefs})

    def get_history(self, sender):
        rows = []
        try:
            for line in HISTORY_FILE.read_text().splitlines()[-50:]:
                rows.append(json.loads(line))
        except (OSError, ValueError):
            pass
        return json.dumps({"ok": True, "history": rows})

    # ---- post-boot (§31-§32) -- called by appmage-os-update-postboot and -went-back -
    def mark_boot_result(self, sender):
        if self.service.sender_uid(sender) != 0:
            raise dbus.exceptions.DBusException("not permitted", name="org.appmage.Root1.Error.NotAuthorized")
        txn = self._txn()
        running = self._running_version()
        # A preview (development images) is never started, so no start is its result.
        committed = txn.get("state") in FINALIZING and running == txn.get("targetVersion")
        if not txn.get("preview") and (committed or txn.get("state") in {"TRIAL_BOOT", "READY_TO_RESTART"}):
            if running == txn.get("targetVersion"):
                saved = self._keep_new_release(running)
                self._start_entry_at = time.monotonic() + self._start_entry_wait
                self._history_append({"event": "installed", "version": running})
                # The update is done either way; what is left to save is kept beside it (pump).
                self._set_txn(state="SUCCESS", lastSuccessfulRelease=int(txn.get("releaseSequence", 0)),
                              startEntryPending=None if saved else running)
                self._refresh_secure_boot_keys()
            else:
                # Booted something other than the staged target after it was
                # committed -> the boot counter fell back (§32).
                self._history_append({"event": "reverted",
                                      "targetVersion": txn.get("targetVersion"),
                                      "bootedVersion": running})
                self._set_txn(state="REVERTED", revertedFrom=txn.get("targetVersion"))
                self.service.SystemUpdateReverted(json.dumps({
                    "targetVersion": txn.get("targetVersion"), "bootedVersion": running}))
        return json.dumps({"ok": True, "state": self._txn().get("state")})

    def _keep_new_release(self, version, again=False):
        """First good boot of a new release: from now on the computer starts it.
        Runs in the new release, so it also completes an update that an earlier
        release staged (0.3.0 left out this step). Whether it is saved; a failure
        is logged once, not at each new try (AGAIN)."""
        try:
            import appmage_disk_protection
            appmage_disk_protection.remember_started_entry(f"appmageos_{version}.efi")
            return True
        except Exception as error:  # noqa: BLE001 - this start is good either way
            if again:
                return False
            self.service.log.event("error", "system_update.keep_new_release",
                                   "The new release is not the normal start yet; the next start may be the previous one.",
                                   version=version, error=str(error)[:300])
            return False

    def _retry_new_release(self, version):
        """Save the normal start that could not be saved after the update to VERSION. Only while VERSION runs: when
        another one was started, that one's entry is not touched, and the note waits for the next start of VERSION."""
        if time.monotonic() < self._start_entry_at or self._running_version() != version:
            return
        if self._keep_new_release(version, again=True):
            self._set_txn(startEntryPending=None)
            self.service.log.event("info", "system_update.kept_new_release",
                                   "The new release is the normal start now.", version=version)
            return
        self._start_entry_at = time.monotonic() + self._start_entry_wait
        self._start_entry_wait = min(self._start_entry_wait * 2, START_ENTRY_WAIT_MAX)

    def _refresh_secure_boot_keys(self):
        """First good boot of a new release: the ESP's Secure Boot enrollment files to the
        layout THIS release ships (appmage_secureboot_keys). The finalize step that
        staged it ran the previous release's code, which may predate the refresh or carry
        older files. Best effort: a failure here never marks the update failed."""
        try:
            import appmage_secureboot_keys
            outcome = appmage_secureboot_keys.refresh_running_system()
        except Exception as error:  # noqa: BLE001
            outcome = {"errors": [str(error)[:300]]}
        self.service.log.event(
            "warning" if outcome.get("errors") or outcome.get("keptAuto") else "info",
            "system_update.secure_boot_keys",
            "Secure Boot enrollment files refreshed after the update.",
            removedAuto=outcome.get("removedAuto"), keptAuto=outcome.get("keptAuto"),
            keys=outcome.get("keys"), loaderConf=outcome.get("loaderConf"), errors=outcome.get("errors"),
        )
        return outcome

    # ---- shaping ------------------------------------------------
    @staticmethod
    def _public(txn):
        keep = ("state", "sourceVersion", "targetVersion", "releaseSequence",
                "downloadBytesEstimate", "message", "lastCheckedAt", "lastCheckError", "lastCheckFailedAt",
                "failureCode", "failureNeedBytes", "failureFreeBytes", "readyAt", "transactionId", "revertedFrom",
                "progress", "bytesDone", "bytesTotal", "preview")
        out = {k: txn.get(k) for k in keep if k in txn}
        out["state"] = txn.get("state", "IDLE")
        return out


def _blk_bytes(path):
    try:
        return int(subprocess.run(["blockdev", "--getsize64", path],
                                  capture_output=True, text=True, check=True, timeout=10).stdout.strip())
    except Exception:  # noqa: BLE001
        return 0
