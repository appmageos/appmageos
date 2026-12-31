"""Durable Root1 job records and lifecycle reconciliation.

The owning domain creates jobs with typed, allowlisted inputs.  This module
never accepts a command line, executable, environment, or caller path.  A job
record is the authority for UI/RPC state; systemd is the process supervisor.
"""

from __future__ import annotations

import contextlib
import fcntl
import json
import logging
import os
import pathlib
import stat
import tempfile
import threading
import time
import uuid

import dbus

from . import authorization, owner_identity


LOG = logging.getLogger("appmage-dbus-server.jobs")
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
# A worker that starts and finds one of these has nothing to do (begin).
STOPPED = {"cancelling", "pausing", "paused"}
# What a record says after its unit ended without writing how. "queued" is left alone while a start may still come.
UNFINISHED = {
    "cancelling": {"state": "cancelled", "phase": "cancelled", "cancellable": False, "message": "Cancelled."},
    "pausing": {"state": "paused", "phase": "paused", "message": "Paused."},
    "running": {"state": "failed", "phase": "failed", "cancellable": False, "message": "The job was interrupted.",
                "reason": "interrupted"},
}


def _now_ms():
    return int(time.time() * 1000)


def _well_formed(record, job_id):
    return (isinstance(record, dict) and record.get("jobId") == job_id and record.get("state") in list(PUBLIC_STATES)
            and isinstance(record.get("kind"), str) and isinstance(record.get("metadata", {}), dict)
            and all(isinstance(record.get(field), int) for field in ("ownerUid", "generation", "createdAt", "updatedAt")))


def valid_job_id(value):
    try:
        return str(uuid.UUID(str(value))) == str(value)
    except (ValueError, TypeError, AttributeError):
        return False


class JobStore:
    """Atomic, root-owned JSON records. Root1, the worker and appmage-job-ended change the same record: each change
    reads and writes it under that record's lock, and nothing leaves an end state."""

    def __init__(self, root=DEFAULT_ROOT):
        self.root = pathlib.Path(root)
        self._lock = threading.RLock()
        self._held = []  # the records this thread has the lock of (a change within a change)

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
        if not _well_formed(record, job_id):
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
            except (OSError, ValueError, KeyError, RecursionError, dbus.exceptions.DBusException):
                continue
        return sorted(records, key=lambda item: (item["createdAt"], item["jobId"]), reverse=True)

    @contextlib.contextmanager
    def _changing(self, job_id):
        """This record's lock, between threads and between programs. A write replaces the file, so the lock counts
        only when the locked file is still the record."""
        path = self.path_for(job_id)
        with self._lock:
            while True:
                try:
                    descriptor = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
                except FileNotFoundError:
                    yield  # get() tells that there is no such job
                    return
                try:
                    if job_id not in self._held:
                        fcntl.flock(descriptor, fcntl.LOCK_EX)
                        if not self._same(descriptor, path):
                            continue
                    self._held.append(job_id)
                    try:
                        yield
                    finally:
                        self._held.remove(job_id)
                    return
                finally:
                    os.close(descriptor)

    @staticmethod
    def _same(descriptor, path):
        try:
            return os.path.samestat(os.fstat(descriptor), os.stat(path))
        except FileNotFoundError:
            return False

    def set_damaged_aside(self):
        """A file that was read and is no record, or that is no plain file, gets another name: nothing lists it any
        more, and it is kept. One that can't be read just now stays where it is: the next read may work."""
        self.ensure()
        for path in sorted(self.root.glob("*.json")):
            if not valid_job_id(path.stem):
                continue
            try:
                try:
                    if stat.S_ISREG(os.lstat(path).st_mode):
                        self.get(path.stem)
                        continue
                    wrong = "no plain file"
                except (ValueError, RecursionError, dbus.exceptions.DBusException) as problem:
                    wrong = type(problem).__name__
                os.replace(path, f"{path}.damaged")
                LOG.error("the damaged record of job %s was set aside: %s", path.stem, wrong)
            except FileNotFoundError:
                continue  # an account that is being removed took it along
            except Exception as problem:  # noqa: BLE001 - it may be a good record
                LOG.error("the record of job %s could not be read now and stays: %s", path.stem, problem)

    def update(self, job_id, **changes):
        """The changed record. A job that has ended keeps its end: a change to another state then changes nothing,
        and the caller sees the end in the record it gets."""
        allowed = {
            "state", "phase", "progress", "cancellable", "pausable",
            "message", "reason", "startedAt", "endedAt", "metadata", "files",
        }
        if set(changes) - allowed:
            raise ValueError("unsupported job field")
        if "state" in changes and changes["state"] not in PUBLIC_STATES:
            raise ValueError("invalid job state")
        with self._changing(job_id):
            record = self.get(job_id)
            if record["state"] in TERMINAL_STATES and changes.get("state", record["state"]) != record["state"]:
                return record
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

    def begin(self, job_id, message):
        """A worker starts on its job. None when there is nothing to do: the job has ended, or it was asked to stop
        before the worker could hear a signal. Decided under the lock, so no request to stop is written over."""
        with self._changing(job_id):
            state = self.get(job_id)["state"]
            if state in TERMINAL_STATES:
                return None
            if state in STOPPED:  # a resume says "queued"
                self.unit_ended(job_id)
                return None
            return self.update(job_id, state="running", phase="starting", startedAt=_now_ms(), message=message)

    def resume(self, job_id, message):
        """Asks a paused job, or one that is just being paused, to go on. None for any other: it runs, or its end or
        its cancelling stands."""
        with self._changing(job_id):
            if self.get(job_id)["state"] not in ("pausing", "paused"):
                return None
            return self.update(job_id, state="queued", phase="resuming", message=message)

    def stopped(self, job_id, state, **changes):
        """The worker stopped, as it was asked to or by an error. A job that was resumed meanwhile stays queued: its unit
        starts again."""
        with self._changing(job_id):
            record = self.get(job_id)
            return record if record["state"] == "queued" else self.update(job_id, **{"state": state, "phase": state, **changes})

    def unit_ended(self, job_id, failed=False, generation=None):
        """The job's unit is gone: a record that still says it is at work gets its end (appmage-job-ended).
        With GENERATION, only when nobody changed the record since."""
        with self._changing(job_id):
            record = self.get(job_id)
            if generation not in (None, record["generation"]):
                return record
            state = "running" if failed and record["state"] == "queued" else record["state"]
            return self.update(job_id, **UNFINISHED[state]) if state in UNFINISHED else record


def job_unit(record):
    kind = str(record.get("kind", ""))
    template = ("appmage-disk-job" if kind.startswith("disk.") else
                "appmage-download-worker" if kind.startswith("download.") else "appmage-job")
    return f"{template}@{record['jobId']}.service"


def signal_job(service, store, record, name):
    """Send a signal to the job's unit. Nobody else ends the record of a job that has no unit (any more): a paused
    download, a worker that was still starting."""
    unit = job_unit(record)
    try:
        service.run_command(["systemctl", "kill", f"--signal={name}", unit], timeout=15)
    except Exception as problem:  # noqa: BLE001 - there may be nothing to signal; the state below decides
        LOG.info("no signal for %s: %s", unit, problem)
    return store.unit_ended(record["jobId"]) if unit_gone(service, unit) else record


def unit_gone(service, unit, start_counts=False):
    """Whether the unit runs no more. With START_COUNTS, a unit that waits for its start isn't gone."""
    try:
        answer = service.run_command(["systemctl", "show", "--property=ActiveState,Job", unit], timeout=15)
    except Exception as problem:  # noqa: BLE001 - not known: the unit's own end still settles the record
        LOG.warning("no state of %s: %s", unit, problem)
        return False
    has = dict(line.split("=", 1) for line in str(answer).splitlines() if "=" in line)
    return has.get("ActiveState") in ("inactive", "failed") and not (start_counts and has.get("Job", "0") not in ("", "0"))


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
        return job_unit(record)

    def left_over(self):
        """The jobs of before that have no end yet. Asked before Root1 answers anybody, so no new job is among them.
        Nothing about a record keeps Root1 from starting."""
        try:
            self.store.set_damaged_aside()
            return [record for record in self.store.list() if record["state"] in UNFINISHED or record["state"] == "queued"]
        except Exception as problem:  # noqa: BLE001 - see above
            LOG.error("the jobs of before could not be read: %s", problem)
            return []

    def settle(self, left_over):
        """At Root1's start: jobs that a power cut or a crash ended have a record that says they still run, or that
        they wait for a start that never comes. One that somebody resumes meanwhile is left alone."""
        for record in left_over:
            try:
                if unit_gone(self.service, job_unit(record), start_counts=True):
                    self.store.unit_ended(record["jobId"], failed=True, generation=record["generation"])
            except Exception as problem:  # noqa: BLE001 - the others still get their end
                LOG.error("job %s got no end: %s", record["jobId"], problem)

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
        self.service.require(sender, authorization.JOB_CANCEL)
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
        if record["state"] in TERMINAL_STATES:  # it ended just now
            return json.dumps(self.public(record))
        # The owning worker acknowledges the request and produces the terminal
        # state, or its unit's ExecStopPost does. Never report `cancelled`
        # merely because a signal was sent.
        return json.dumps(self.public(signal_job(self.service, self.store, record, "INT")))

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
