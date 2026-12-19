"""Durable Root1 job records and lifecycle reconciliation.

The owning domain creates jobs with typed, allowlisted inputs.  This module
never accepts a command line, executable, environment, or caller path.  A job
record is the authority for UI/RPC state; systemd is the process supervisor.
"""

from __future__ import annotations

import json
import os
import pathlib
import tempfile
import threading
import time
import uuid

import dbus

from . import owner_identity


DEFAULT_ROOT = pathlib.Path("/var/lib/appmage/storage/jobs")
PUBLIC_STATES = {
    "queued",
    "blocked",
    "running",
    "pausing",
    "paused",
    "cancelling",
    "cancelled",
    "succeeded",
    "failed",
    "needs-attention",
}
TERMINAL_STATES = {"cancelled", "succeeded", "failed"}


def _now_ms():
    return int(time.time() * 1000)


def valid_job_id(value):
    try:
        return str(uuid.UUID(str(value))) == str(value)
    except (ValueError, TypeError, AttributeError):
        return False


class JobStore:
    """Atomic, root-owned JSON records with a process-local mutation lock."""

    def __init__(self, root=DEFAULT_ROOT):
        self.root = pathlib.Path(root)
        self._lock = threading.RLock()

    def ensure(self):
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.root, 0o700)

    def path_for(self, job_id):
        if not valid_job_id(job_id):
            raise dbus.exceptions.DBusException(
                "Invalid job identifier.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        return self.root / f"{job_id}.json"

    def _write(self, record):
        self.ensure()
        payload = json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n"
        descriptor, temporary = tempfile.mkstemp(
            prefix=f".{record['jobId']}.", dir=self.root
        )
        try:
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                descriptor = -1
                output.write(payload)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, self.path_for(record["jobId"]))
        finally:
            if descriptor >= 0:
                os.close(descriptor)
            pathlib.Path(temporary).unlink(missing_ok=True)

    def create(self, *, kind, owner_uid, title, message, revision=1, metadata=None):
        if not kind or not all(ch.islower() or ch.isdigit() or ch in ".-" for ch in kind):
            raise ValueError("invalid job kind")
        now = _now_ms()
        record = {
            "schemaVersion": 1,
            "jobId": str(uuid.uuid4()),
            "kind": kind,
            "ownerUid": int(owner_uid),
            "revision": int(revision),
            "state": "queued",
            "phase": "queued",
            "progress": None,
            "cancellable": True,
            "pausable": False,
            "title": str(title),
            "message": str(message),
            "reason": None,
            "createdAt": now,
            "updatedAt": now,
            "startedAt": None,
            "endedAt": None,
            "generation": 1,
            "metadata": dict(metadata or {}),
        }
        owner_identity.stamp(record)
        with self._lock:
            self._write(record)
        return record

    def get(self, job_id):
        path = self.path_for(job_id)
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            raise dbus.exceptions.DBusException(
                "Job not found.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        if record.get("jobId") != job_id or record.get("state") not in PUBLIC_STATES:
            raise dbus.exceptions.DBusException(
                "Job record is invalid.", name="org.appmage.Root1.Error.OperationFailed"
            )
        return record

    def list(self, owner_uid=None):
        self.ensure()
        records = []
        # A reused UID must not see the previous account's history.
        account = None if owner_uid is None else owner_identity.resolve(owner_uid)
        for path in sorted(self.root.glob("*.json")):
            try:
                record = self.get(path.stem)
                if owner_uid is None or owner_identity.owns(record, owner_uid, account, resolved=True):
                    records.append(record)
            except (OSError, ValueError, KeyError, dbus.DBusException):
                continue
        return sorted(records, key=lambda item: (item["createdAt"], item["jobId"]), reverse=True)

    def update(self, job_id, **changes):
        allowed = {
            "state", "phase", "progress", "cancellable", "pausable",
            "message", "reason", "startedAt", "endedAt", "metadata", "files",
        }
        if set(changes) - allowed:
            raise ValueError("unsupported job field")
        with self._lock:
            record = self.get(job_id)
            if "state" in changes and changes["state"] not in PUBLIC_STATES:
                raise ValueError("invalid job state")
            if "progress" in changes and changes["progress"] is not None:
                progress = int(changes["progress"])
                if not 0 <= progress <= 100:
                    raise ValueError("invalid job progress")
                changes["progress"] = progress
            record.update(changes)
            record["generation"] += 1
            record["updatedAt"] = _now_ms()
            if record["state"] in TERMINAL_STATES and record["endedAt"] is None:
                record["endedAt"] = record["updatedAt"]
            self._write(record)
            return record


class JobOperations:
    def __init__(self, service, store=None):
        self.service = service
        self.store = store or JobStore()

    @staticmethod
    def public(record):
        # Future handler inputs and secret references deliberately never enter
        # the public record. Metadata is required to be safe at creation time.
        return record

    @staticmethod
    def unit(record):
        template="appmage-disk-job" if str(record.get("kind","")).startswith("disk.") else "appmage-job"
        return f"{template}@{record['jobId']}.service"

    def list(self, sender):
        uid = self.service.sender_uid(sender)
        return json.dumps([self.public(item) for item in self.store.list(None if uid == 0 else uid)])

    def get(self, job_id, sender):
        record = self.store.get(str(job_id))
        uid = self.service.sender_uid(sender)
        if uid != 0 and not owner_identity.owns(record, uid):
            raise dbus.exceptions.DBusException(
                "Job not found.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        return json.dumps(self.public(record))

    def cancel(self, job_id, sender):
        record = self.store.get(str(job_id))
        uid = self.service.sender_uid(sender)
        if uid != 0 and not owner_identity.owns(record, uid):
            raise dbus.exceptions.DBusException(
                "Job not found.", name="org.appmage.Root1.Error.InvalidArgument"
            )
        self.service.authorize(sender, "org.appmage.jobs.cancel", session_agent=True)
        if record["state"] in TERMINAL_STATES:
            return json.dumps(self.public(record))
        if not record["cancellable"]:
            raise dbus.exceptions.DBusException(
                "Job is in a non-cancellable phase.",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        record = self.store.update(
            record["jobId"], state="cancelling", phase="cancelling",
            message="Cancellation requested."
        )
        # The owning worker acknowledges the request and produces the terminal
        # state. Never report `cancelled` merely because a signal was sent.
        self.service.run_command(
            ["systemctl", "kill", "--signal=INT", self.unit(record)],
            timeout=15,
        )
        return json.dumps(self.public(record))

    def start(self, *, kind, owner_uid, title, message, metadata=None):
        """Create and dispatch a typed job for an owning Root1 domain."""
        record = self.store.create(
            kind=kind, owner_uid=owner_uid, title=title, message=message,
            metadata=metadata,
        )
        try:
            self.service.run_command(
                ["systemctl", "start", self.unit(record)],
                timeout=15,
            )
        except Exception as error:
            self.store.update(
                record["jobId"], state="failed", phase="dispatch",
                cancellable=False, message="The job could not be started.",
                reason=str(error),
            )
            raise
        return self.store.get(record["jobId"])
