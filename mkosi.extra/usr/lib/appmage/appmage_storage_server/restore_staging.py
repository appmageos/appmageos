"""Where a backup restore is staged.

A restore is first staged, then scanned, before anything is released. Every restore, a home's
included, is staged in /var/lib/appmage/storage/restores/<job> (root only, 0700) and a detection
is held in /var/lib/appmage/storage/restores/.quarantine. On a protected install that folder is
inside the encrypted var partition like everything a person keeps
(disk-encryption-and-home-storage.md §4), so no home needs a staging area of its own.
Spec: backup-restore-and-snapshot-browsing.md.
"""
from __future__ import annotations

import pathlib

VAR_RESTORES = pathlib.Path("/var/lib/appmage/storage/restores")


def staging_paths(restore):
    """(staging root, quarantine directory) of a staged restore, from its root-owned job record."""
    return VAR_RESTORES / str(restore["jobId"]), VAR_RESTORES / ".quarantine"
