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
import pathlib
import shutil

import dbus

from appmage_dbus_server.jobs import JobStore, TERMINAL_STATES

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
    if not (text.startswith("https://") or text.startswith("http://")):
        raise ValueError(f"unsupported source URL scheme: {text[:16]}")
    return text


class DownloadManagerOperations:
    WORKER_TEMPLATE = "appmage-download-worker@{job_id}.service"

    def __init__(self, service, store=None):
        self.service = service
        self.store = store or JobStore()

    # ---- introspection -------------------------------------------------
    def providers(self, sender):
        return json.dumps({"ok": True, "providers": PROVIDERS,
                           "destinationClasses": sorted(
                               k for k, (_b, dbus_ok) in DESTINATION_CLASSES.items() if dbus_ok)})

    # ---- job lifecycle (D-Bus) ---------------------------------------
    def create(self, spec_json, sender):
        self.service.authorize(sender, "org.appmage.download.create", session_agent=True)
        spec = json.loads(spec_json)
        dest_class = str(spec.get("destinationClass") or "")
        entry = DESTINATION_CLASSES.get(dest_class)
        if not entry or not entry[1]:
            raise dbus.exceptions.DBusException(
                f"destination class not permitted over D-Bus: {dest_class}",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        return self._create(spec, owner_uid=self.service.sender_uid(sender))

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
        if not dbus_ok and not allow_internal:
            raise ValueError(f"destination class requires internal caller: {dest_class}")
        base.mkdir(parents=True, exist_ok=True)

        sources = [_validate_url(s) for s in (spec.get("sources") or [])]
        if not sources:
            raise ValueError("at least one source URL is required")
        rel = pathlib.PurePosixPath(str(spec.get("artifact") or "").strip("/"))
        if not rel.name or ".." in rel.parts:
            raise ValueError("invalid artifact name")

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
            "expectedBytes": int(spec.get("expectedBytes") or 0) or None,
            "networkPolicy": str(spec.get("networkPolicy") or "any"),  # any | unmetered
            "caibxUrl": spec.get("caibxUrl"),
            "caibxSha256": spec.get("caibxSha256"),
            "seedDevice": spec.get("seedDevice") if allow_internal else None,
            "seedIndexUrl": spec.get("seedIndexUrl"),
            "chunkStoreUrl": spec.get("chunkStoreUrl"),
            "transactionId": spec.get("transactionId"),
            # Internal only (the update preview): a disk-backed chunk cache instead
            # of the tmpfs one under /var/cache.
            "chunkCacheDir": spec.get("chunkCacheDir") if allow_internal else None,
        }
        kind = f"download.{provider}"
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

    def get(self, job_id, sender):
        record = self.store.get(str(job_id))
        uid = self.service.sender_uid(sender)
        if uid not in {0, record["ownerUid"]}:
            raise dbus.exceptions.DBusException("Job not found.",
                                               name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps({"ok": True, "job": self._public(record)})

    def list(self, sender):
        uid = self.service.sender_uid(sender)
        rows = [self._public(r) for r in self.store.list(None if uid == 0 else uid)
                if str(r.get("kind", "")).startswith("download.")]
        return json.dumps({"ok": True, "jobs": rows})

    def cancel(self, job_id, sender):
        record = self.store.get(str(job_id))
        uid = self.service.sender_uid(sender)
        if uid not in {0, record["ownerUid"]}:
            raise dbus.exceptions.DBusException("Job not found.",
                                               name="org.appmage.Root1.Error.InvalidArgument")
        self.service.authorize(sender, "org.appmage.download.cancel", session_agent=True)
        return self._signal_worker(record, "INT", "cancelling", "Cancellation requested.")

    def pause(self, job_id, sender):
        record = self.store.get(str(job_id))
        if not record.get("pausable"):
            raise dbus.exceptions.DBusException("This transfer cannot be paused.",
                                               name="org.appmage.Root1.Error.OperationFailed")
        self.service.authorize(sender, "org.appmage.download.cancel", session_agent=True)
        return self._signal_worker(record, "USR1", "pausing", "Pause requested.")

    def resume(self, job_id, sender):
        record = self.store.get(str(job_id))
        self.service.authorize(sender, "org.appmage.download.cancel", session_agent=True)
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
        try:
            self.service.run_command(
                ["systemctl", "kill", f"--signal={sig}",
                 self.WORKER_TEMPLATE.format(job_id=record["jobId"])], timeout=15)
        except Exception:
            pass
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
            "bytesTotal": md.get("bytesTotal"), "bytesDone": md.get("bytesDone"),
            "bytesReused": md.get("bytesReused"), "speedBps": md.get("speedBps"),
            "etaSeconds": md.get("etaSeconds"),
        }
