"""Reading the root-owned <id>.json records of storage accounts, drives, sync and backup policies.

A file that was read and is no record gets another name: nothing lists it any more, and it is kept. One that can't be
read just now (a passing error of the disk) stays where it is. Either way the caller gets a ValueError, never another
error: nothing in a record keeps Root1 from starting.

Its owner is told at the next sign-in (SettingsDamagedNotice.js), through a failed job of the kind DAMAGED_JOB.
"""
from __future__ import annotations

import json
import logging
import os
import time

from . import owner_identity

LOG = logging.getLogger("appmage-dbus-server.records")
SET_ASIDE = ".corrupt."
DAMAGED_JOB = "storage.settings-damaged"


def read(path, id_field, wrong, texts=()):
    """The record in PATH. ID_FIELD names it; TEXTS are the fields that its readers take for text."""
    try:
        content = path.read_bytes()
    except OSError as problem:
        if not isinstance(problem, FileNotFoundError):
            LOG.error("%s could not be read now and stays: %s", path, problem)
        raise ValueError(wrong) from problem
    try:
        record = json.loads(content)
        if (isinstance(record, dict) and record.get(id_field) == path.stem and type(record.get("createdAt", 0)) is int
                and all(isinstance(record.get(field, ""), str) for field in texts)):
            return record
        problem = "no such record"
    except (ValueError, RecursionError) as error:
        problem = type(error).__name__
    try:
        aside = path.with_name(f"{path.name}{SET_ASIDE}{time.time_ns() // 1_000_000}")
        os.replace(path, aside)
        LOG.error("the damaged record %s was set aside: %s", path, problem)
        _tell_owner(aside)
    except OSError as error:
        LOG.error("the damaged record %s stays: %s", path, error)
    raise ValueError(wrong)


def _tell_owner(aside):
    from .jobs import JobStore
    try:
        owner = owner_identity.owner_in(aside)
        if owner is None:
            return
        store = JobStore(aside.parent.parent / "jobs")
        job = store.create(kind=DAMAGED_JOB, owner_uid=owner, title="Storage settings damaged", metadata={"what": aside.parent.name},
                           message="They could not be read and are no longer used.")
        store.update(job["jobId"], state="failed", phase="failed", cancellable=False, reason="settings-damaged")
    except Exception as problem:  # noqa: BLE001 - the other records still have to be read
        LOG.error("the owner of %s can't be told: %s", aside, problem)


def oldest_first(records):
    return sorted(records, key=lambda record: record.get("createdAt", 0))
