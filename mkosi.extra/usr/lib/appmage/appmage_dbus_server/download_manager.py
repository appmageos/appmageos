"""DownloadManager -- a reusable system-level transfer subsystem
(delta-upgrade-pipeline-latest §5-§7, §57-§58).

Layering (do not collapse, per big bro 2026-09-11):
  TaskRunner   -- broad long-running-work abstraction (jobs.py + UI)
  DownloadManager (this) -- transfer job lifecycle, provider abstraction,
                            policy, progress, retry, cache. Knows nothing
                            about A/B slots, dm-verity, UKIs or GPT.
  UpdateEngine  -- OS transaction authority (system_update.py), a consumer.

RAM: this is a *module* inside the already-running org.appmage.Root1
daemon -- no new resident process. Bytes move in transient
`appmage-download-worker@<jobid>.service` units that exit when done.

Destination classes constrain where a transfer may write (§7). Ordinary
apps can only target user/app/cache locations; `internal-update-target`
is reachable only through the in-process API used by UpdateEngine, never
over D-Bus.
"""

from __future__ import annotations

import json
import logging
import os
import pathlib
import pwd
import re
import shutil
import stat
import threading
import time

import dbus

from appmage_dbus_server import owner_identity
from appmage_dbus_server.authorization import DOWNLOAD_CONTROL
from appmage_dbus_server.jobs import JobStore, TERMINAL_STATES, signal_job

LOG = logging.getLogger("appmage-dbus-server.downloads")
CACHE_ROOT = pathlib.Path("/var/cache/appmage/downloads")
CHUNK_CACHE = pathlib.Path("/var/cache/appmage/chunk-store")
UPDATE_STAGING = pathlib.Path("/var/cache/appmage/system-update")

# destinationClass -> (base dir, callable-over-dbus?)
DESTINATION_CLASSES = {
    "user-cache": (CACHE_ROOT / "user", True),
    "system-cache": (CACHE_ROOT / "system", True),
    "app-artifact": (CACHE_ROOT / "apps", True),
    "machine-image": (CACHE_ROOT / "machine-images", True),
    # local-ai-engine (project/docs/architecture/specs/local-ai-engine-architecture.md §5):
    # LLM/STT/TTS/embed model files land here first for hash verification before
    # LocalModelCatalogService moves them into the shared, read-only
    # /var/lib/appmage/ai-models/{llm,stt,tts,embed}/ tree. Same allow_active:yes bar
    # as app-artifact -- no admin gate, matches how App Center installs already work.
    "ai-model-artifact": (CACHE_ROOT / "ai-models", True),
    # Asset Engine (project/docs/architecture/specs/environment-host-asset-engine.md):
    # downloaded Experience assets (3D models, textures, etc.) land here first for hash
    # verification/normalization before AssetEngineService moves them into the shared,
    # content-addressed /var/lib/appmage/assets/objects/sha256/<hash> tree. Same
    # allow_active:yes bar as ai-model-artifact/app-artifact.
    "asset-artifact": (CACHE_ROOT / "assets", True),
    "internal-update-target": (UPDATE_STAGING, False),
}

GIB = 1024 ** 3
# The most one transfer of a D-Bus caller may write; a caller that names a size gets that size.
MAX_BYTES = {"ai-model-artifact": 64 * GIB, "machine-image": 64 * GIB}
MAX_BYTES_DEFAULT = 16 * GIB
# A finished file is there to be put in its place, which its reader does at once. This long after anybody last
# read or wrote it, it goes. An unfinished transfer keeps its files as long as its job may still go on.
KEEP_FINISHED = 24 * 3600
KEEP_UNFINISHED = 30 * 24 * 3600
TIDY_EVERY = 6 * 3600
# What the worker keeps beside a file while it transfers it, and the reason it gives when only the network was missing.
PART_FILE = re.compile(r"\.part(?:\.validator|\.headers)?$")
WAITING_FOR_NETWORK = "network-unavailable"

# Transfers one account may have running at once (an experience loads its assets side by side).
MAX_RUNNING = 32

PROVIDERS = {
    "http": {
        "supportsPause": True, "supportsResume": True, "supportsCancel": True,
        "supportsEstimatedSize": True, "supportsMirrors": True,
        "supportsStreaming": False, "supportsSeed": False, "supportsCache": False,
        "supportsIntegrity": True,
    },
    "desync-blob": {
        "supportsPause": False, "supportsResume": True, "supportsCancel": True,
        "supportsEstimatedSize": True, "supportsMirrors": True,
        "supportsStreaming": True, "supportsSeed": True, "supportsCache": True,
        "supportsIntegrity": True,
    },
}


def _validate_url(value):
    text = str(value)
    if not (text.startswith("https://") or text.startswith("http://")) or any(ord(c) < 33 for c in text):
        raise ValueError(f"unsupported source URL scheme: {text[:16]}")
    return text


class DownloadManagerOperations:
    WORKER_TEMPLATE = "appmage-download-worker@{job_id}.service"

    def __init__(self, service, store=None):
        self.service = service
        self.store = store or JobStore()
        self._files = threading.Lock()  # a new transfer's record and the clean-up take turns

    # ---- introspection -------------------------------------------------
    def providers(self, sender):
        return json.dumps({"ok": True, "providers": PROVIDERS,
                           "destinationClasses": sorted(
                               k for k, (_b, dbus_ok) in DESTINATION_CLASSES.items() if dbus_ok)})

    # ---- job lifecycle (D-Bus) ---------------------------------------
    def create(self, spec_json, sender):
        spec = json.loads(spec_json)
        dest_class = str(spec.get("destinationClass") or "")
        entry = DESTINATION_CLASSES.get(dest_class)
        if not entry or not entry[1]:
            raise dbus.exceptions.DBusException(
                f"destination class not permitted over D-Bus: {dest_class}",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        # The worker runs as root: a caller gets plain transfers only. Rebuilding a file from an
        # index and a chunk store belongs to the update engine, which calls _create itself.
        if str(spec.get("provider") or "http") != "http":
            raise dbus.exceptions.DBusException(
                "provider not permitted over D-Bus",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        uid = int(self.service.sender_uid(sender))
        if self._running(uid) >= MAX_RUNNING:
            raise dbus.exceptions.DBusException(
                "Too many downloads are running. Wait until one has finished.",
                name="org.appmage.Root1.Error.LimitsExceeded",
            )
        return self._create(spec, owner_uid=uid)

    # ---- cleaning up -----------------------------------------------
    def tidy_soon(self):
        """The timer's tick (and once at start): off the D-Bus thread, a large file takes a while to delete."""
        threading.Thread(target=self._tidy_quietly, name="downloads-tidy", daemon=True).start()
        return True

    def _tidy_quietly(self):
        try:
            removed = self.tidy()
            if removed:
                LOG.info("Removed %d finished downloads nobody came for", removed)
        except Exception as error:
            LOG.warning("Finished downloads could not be removed: %s", type(error).__name__)

    def _still_wanted(self, now):
        """The files of transfers that go on: running, paused, or ended only because there was no network (the
        session starts those again, and they resume)."""
        wanted, last = set(), {}
        for record in self.store.list():
            path = (record.get("metadata") or {}).get("destinationPath")
            if not path or not str(record.get("kind", "")).startswith("download.") or now - record["updatedAt"] / 1000 >= KEEP_UNFINISHED:
                continue
            if record["state"] not in TERMINAL_STATES:
                wanted.add(str(path))
            elif str(path) not in last or record["updatedAt"] > last[str(path)]["updatedAt"]:
                last[str(path)] = record
        return wanted | {path for path, record in last.items() if record["state"] == "failed" and record.get("reason") == WAITING_FOR_NETWORK}

    def tidy(self, now=None):
        """Removes what nobody came for from the folders accounts download to. Returns how many files went.
        A program that has a file open keeps reading it: only its name goes."""
        now = time.time() if now is None else now
        removed = 0
        for base, over_dbus in DESTINATION_CLASSES.values():
            if not over_dbus:
                continue
            for folder, _folders, files in os.walk(base, topdown=False):  # follows no link
                # A file and what belongs to its transfer have one age: a part without its validator can't be resumed safely.
                groups = {}
                for name in files:
                    groups.setdefault(PART_FILE.sub("", name), []).append(os.path.join(folder, name))
                for name, paths in groups.items():
                    if self._unused(paths, now):
                        with self._files:  # no transfer to these files can be added between the look and the removal
                            if os.path.join(folder, name) not in self._still_wanted(now) and self._unused(paths, now):
                                removed += self._remove(paths)
                # A folder inside an account's own (a model's, an asset's). A transfer that starts now makes it again.
                if len(pathlib.PurePath(folder).relative_to(base).parts) > 1:
                    with self._files:
                        try:
                            if now - os.lstat(folder).st_mtime > KEEP_FINISHED and not any(path.startswith(f"{folder}/") for path in self._still_wanted(now)):
                                os.rmdir(folder)
                        except OSError:
                            pass  # not empty
        return removed

    @staticmethod
    def _unused(paths, now):
        """True when these are ordinary files and nobody read or wrote any of them for a day."""
        newest = None
        for path in paths:
            try:
                info = os.lstat(path)
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(info.st_mode):
                return False
            newest = max(newest or 0, info.st_mtime, info.st_atime, info.st_ctime)
        return newest is not None and now - newest > KEEP_FINISHED

    @staticmethod
    def _remove(paths):
        removed = 0
        for path in paths:
            try:
                os.unlink(path)
                removed += 1
            except FileNotFoundError:
                pass
        return removed

    def _running(self, uid):
        """How many of the account's workers run now, asked of systemd: a record can outlive its worker."""
        active = set(re.findall(r"appmage-download-worker@([0-9a-f-]{36})\.service", self.service.run_command(
            ["systemctl", "list-units", "--plain", "--no-legend", "--state=active,activating",
             "appmage-download-worker@*.service"], timeout=15) or ""))
        return sum(1 for record in self.store.list(uid) if record["jobId"] in active) if active else 0

    @staticmethod
    def _account_folder(base, uid):
        """The account's own folder in a class: two accounts never share or replace a file. Root writes in it,
        so it stays root's; the account reads it through its own group, and nobody else enters."""
        folder = base / f"u{uid}"
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.chown(folder, 0, pwd.getpwuid(uid).pw_gid)
            os.chmod(folder, 0o750)
        except (KeyError, PermissionError):
            pass  # an unknown account reads nothing
        return folder

    def _create(self, spec, *, owner_uid, allow_internal=False):
        """In-process entry (UpdateEngine): allow_internal=True permits the
        internal-update-target destination class."""
        provider = str(spec.get("provider") or "http")
        if provider not in PROVIDERS:
            raise ValueError(f"unknown provider: {provider}")
        dest_class = str(spec.get("destinationClass") or "")
        entry = DESTINATION_CLASSES.get(dest_class)
        if not entry:
            raise ValueError(f"unknown destination class: {dest_class}")
        base, dbus_ok = entry
        if provider != "http" and not allow_internal:
            raise ValueError(f"provider requires internal caller: {provider}")
        if not dbus_ok and not allow_internal:
            raise ValueError(f"destination class requires internal caller: {dest_class}")
        sources = [_validate_url(s) for s in (spec.get("sources") or [])]
        if not sources:
            raise ValueError("at least one source URL is required")
        rel = pathlib.PurePosixPath(str(spec.get("artifact") or "").strip("/"))
        if not rel.name or ".." in rel.parts:
            raise ValueError("invalid artifact name")
        expected_bytes = int(spec.get("expectedBytes") or 0) or None
        if expected_bytes is not None and expected_bytes < 0:
            raise ValueError("invalid size")
        max_bytes = None
        base.mkdir(parents=True, exist_ok=True)
        if not allow_internal:
            ceiling = MAX_BYTES.get(dest_class, MAX_BYTES_DEFAULT)
            if expected_bytes and expected_bytes > ceiling:
                raise ValueError("the download is larger than allowed")
            max_bytes = expected_bytes or ceiling
            base = self._account_folder(base, int(owner_uid))

        def internal_url(key):
            value = spec.get(key) if allow_internal else None
            return _validate_url(value) if value else None

        # internal-update-target reconstructs straight into a block device
        # the privileged caller has already validated as the inactive slot.
        target_override = spec.get("targetDevicePath") if allow_internal else None
        metadata = {
            # A caller's own metadata first: it can never override the keys the
            # worker trusts (destinationPath, seedDevice, chunkCacheDir, ...).
            # Merged after them, a D-Bus caller could name any path as its
            # destination and have the root worker write it.
            **(spec.get("metadata") or {}),
            "provider": provider,
            "sources": sources,
            "destinationClass": dest_class,
            "destinationPath": str(target_override or (base / rel)),
            "expectedSha256": str(spec.get("expectedSha256") or "") or None,
            "expectedBytes": expected_bytes,
            "maxBytes": max_bytes,
            "accountFolder": None if allow_internal else str(base),
            "networkPolicy": str(spec.get("networkPolicy") or "any"),  # any | unmetered
            "caibxUrl": internal_url("caibxUrl"),
            "caibxSha256": spec.get("caibxSha256") if allow_internal else None,
            "seedDevice": spec.get("seedDevice") if allow_internal else None,
            "seedIndexUrl": internal_url("seedIndexUrl"),
            "chunkStoreUrl": internal_url("chunkStoreUrl"),
            "transactionId": spec.get("transactionId"),
            # Internal only (the update preview): a disk-backed chunk cache instead
            # of the tmpfs one under /var/cache.
            "chunkCacheDir": spec.get("chunkCacheDir") if allow_internal else None,
        }
        kind = f"download.{provider}"
        with self._files:
            record = self.store.create(
                kind=kind, owner_uid=int(owner_uid),
                title=str(spec.get("title") or rel.name),
                message="Queued.", metadata=metadata,
            )
        self.store.update(record["jobId"], pausable=PROVIDERS[provider]["supportsPause"])
        try:
            self.service.run_command(
                ["systemctl", "start", self.WORKER_TEMPLATE.format(job_id=record["jobId"])],
                timeout=15,
            )
        except Exception as error:
            self.store.update(record["jobId"], state="failed", phase="dispatch",
                              cancellable=False, message="The transfer could not be started.",
                              reason=str(error))
            raise
        return json.dumps({"ok": True, "jobId": record["jobId"]})

    def _own(self, job_id, sender):
        """The transfer, when it is the caller's own (or the caller is root)."""
        record = self.store.get(str(job_id))
        uid = self.service.sender_uid(sender)
        if uid != 0 and not owner_identity.owns(record, uid):
            raise dbus.exceptions.DBusException("Job not found.",
                                               name="org.appmage.Root1.Error.InvalidArgument")
        return record

    def _control(self, job_id, sender):
        record = self._own(job_id, sender)
        self.service.require(sender, DOWNLOAD_CONTROL)
        return record

    def get(self, job_id, sender):
        return json.dumps({"ok": True, "job": self._public(self._own(job_id, sender))})

    def list(self, sender):
        uid = self.service.sender_uid(sender)
        rows = [self._public(r) for r in self.store.list(None if uid == 0 else uid)
                if str(r.get("kind", "")).startswith("download.")]
        return json.dumps({"ok": True, "jobs": rows})

    def cancel(self, job_id, sender):
        record = self._control(job_id, sender)
        return self._signal_worker(record, "INT", "cancelling", "Cancellation requested.")

    def pause(self, job_id, sender):
        record = self._control(job_id, sender)
        if not record.get("pausable"):
            raise dbus.exceptions.DBusException("This transfer cannot be paused.",
                                               name="org.appmage.Root1.Error.OperationFailed")
        return self._signal_worker(record, "USR1", "pausing", "Pause requested.")

    def resume(self, job_id, sender):
        record = self._control(job_id, sender)
        if record["state"] in TERMINAL_STATES:
            return json.dumps({"ok": True, "job": self._public(record)})
        self.store.update(record["jobId"], state="queued", phase="resuming", message="Resuming.")
        self.service.run_command(
            ["systemctl", "start", self.WORKER_TEMPLATE.format(job_id=record["jobId"])], timeout=15)
        return json.dumps({"ok": True, "job": self._public(self.store.get(record["jobId"]))})

    # ---- helpers ----------------------------------------------------
    def _signal_worker(self, record, sig, state, message):
        if record["state"] in TERMINAL_STATES:
            return json.dumps({"ok": True, "job": self._public(record)})
        record = self.store.update(record["jobId"], state=state, phase=state, message=message)
        if record["state"] not in TERMINAL_STATES:  # else it ended just now
            record = signal_job(self.service, self.store, record, sig)
        return json.dumps({"ok": True, "job": self._public(record)})

    @staticmethod
    def _public(record):
        md = record.get("metadata") or {}
        return {
            "jobId": record["jobId"], "kind": record["kind"], "state": record["state"],
            "phase": record["phase"], "progress": record["progress"],
            "message": record["message"], "reason": record.get("reason"),
            "title": record["title"], "createdAt": record["createdAt"],
            "updatedAt": record["updatedAt"], "endedAt": record.get("endedAt"),
            "transactionId": md.get("transactionId"),
            "path": md.get("destinationPath") if md.get("accountFolder") else None,
            "bytesTotal": md.get("bytesTotal"), "bytesDone": md.get("bytesDone"),
            "bytesReused": md.get("bytesReused"), "speedBps": md.get("speedBps"),
            "etaSeconds": md.get("etaSeconds"),
        }
