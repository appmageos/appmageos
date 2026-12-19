"""Give homed accounts made before 0.3 their persistent UUID.

Accounts created by 0.2 have no `uuid` in their homed record. Account removal,
device content and record ownership (owner_identity) require one. This boot
step runs before systemd-homed and Root1 start:

1. For each local homed identity in /var/lib/systemd/home without a UUID,
   choose one and record it in a root-only marker first.
2. Add it to the host record, bump lastChangeUSec and sign it again with
   homed's own local key. homed copies the newer host record into the
   embedded one (directory or LUKS) at the next activation.
3. Bind the account's existing root-owned records to it (stamp_legacy), then the
   older backup plans that back up its home for another owner (backup-03).

Idempotent and crash-safe: a marker left by an interrupted run is finished
with the same UUID. A record whose current signature this code cannot
reproduce is left untouched, so homed never sees a record it would reject.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import pathlib
import re
import subprocess
import tempfile
import time
import uuid

from . import owner_identity

LOG = logging.getLogger("appmage-dbus-server.account-identity-upgrade")

HOME_STATE = pathlib.Path("/var/lib/systemd/home")
MARKERS = pathlib.Path("/var/lib/appmage/storage/identity-upgrade")
MACHINE_ID = pathlib.Path("/etc/machine-id")
USER_NAME = re.compile(r"[a-z_][a-z0-9_-]{0,30}")
# Sections systemd excludes from a user record's signature.
UNSIGNED = ("signature", "binding", "status", "secret")


def canonical(record):
    """systemd's signed form: unsigned sections removed, keys sorted, compact, UTF-8."""
    clean = {key: value for key, value in record.items() if key not in UNSIGNED}
    return json.dumps(clean, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def _openssl(args, payload):
    with tempfile.TemporaryDirectory() as scratch:
        data = pathlib.Path(scratch) / "data"
        data.write_bytes(payload)
        return subprocess.run(["openssl", "pkeyutl", *args, "-rawin", "-in", str(data)],
                              capture_output=True, timeout=15)


def sign(payload, private_key):
    result = _openssl(["-sign", "-inkey", str(private_key)], payload)
    if result.returncode != 0:
        raise RuntimeError("signing failed")
    return base64.b64encode(result.stdout).decode()


def verify(payload, signature_b64, public_key):
    with tempfile.TemporaryDirectory() as scratch:
        signature = pathlib.Path(scratch) / "sig"
        try:
            signature.write_bytes(base64.b64decode(signature_b64, validate=True))
        except ValueError:
            return False
        result = _openssl(["-verify", "-pubin", "-inkey", str(public_key), "-sigfile", str(signature)], payload)
    return result.returncode == 0


def _write_private(path, data):
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            descriptor = -1
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if descriptor >= 0:
            os.close(descriptor)
        pathlib.Path(temporary).unlink(missing_ok=True)


def _marker(markers, uid):
    try:
        return json.loads((markers / f"{uid}.json").read_text())
    except (FileNotFoundError, ValueError):
        return None


def _save_marker(markers, uid, value):
    markers.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(markers, 0o700)
    _write_private(markers / f"{uid}.json", json.dumps(value, sort_keys=True).encode())


def record_uid(record, machine_id):
    """The account's UID. Accounts created without one (0.2 Settings left the
    choice to homed) carry it only in this machine's binding section."""
    uid = record.get("uid")
    if uid is None and machine_id:
        uid = ((record.get("binding") or {}).get(machine_id) or {}).get("uid")
    return uid


def _machine_id(path):
    try:
        return path.read_text().strip()
    except OSError:
        return None


class AccountIdentityUpgrade:
    def __init__(self, home_state=HOME_STATE, markers=MARKERS, records_root=owner_identity.STATE, clock=time.time,
                 bind_backups=None, machine_id_file=MACHINE_ID, ensure_subids=None):
        self.home_state = pathlib.Path(home_state)
        self.markers = pathlib.Path(markers)
        self.records_root = records_root
        self.clock = clock
        self.machine_id = _machine_id(machine_id_file)
        self.ensure_subids = ensure_subids or allocate_subids
        self.bind_backups = bind_backups or bind_backup_plans

    def stamp(self, uid, identity):
        """Bind the account's records, then its old backup plans, to its new UUID.

        Runs once per account: in the upgrade itself, or when an interrupted
        upgrade completes. Never for an account that already had a UUID, since
        its UID may have been reused and old plans would follow the new person.
        A failure leaves the marker pending, so the next boot repeats both.
        """
        count = owner_identity.stamp_legacy(uid, identity, root=self.records_root)
        plans = self.bind_backups(uid, identity, pathlib.Path(self.records_root) / "storage")
        if plans:
            LOG.info("Bound %d backup plans for UID %d's home to its account", plans, uid)
        return count

    def run(self):
        """Upgrade every eligible account. Returns {userName: outcome}."""
        private_key, public_key = self.home_state / "local.private", self.home_state / "local.public"
        outcomes = {}
        for path in sorted(self.home_state.glob("*.identity")):
            name = path.name[:-len(".identity")]
            if not USER_NAME.fullmatch(name) or path.is_symlink():
                continue
            try:
                outcomes[name] = self.upgrade(path, name, private_key, public_key)
            except Exception as error:  # One account never blocks the others or the boot.
                LOG.error("Account %s was not upgraded: %s", name, type(error).__name__)
                outcomes[name] = "failed"
        return outcomes

    def upgrade(self, path, name, private_key, public_key):
        record = json.loads(path.read_text(encoding="utf-8"))
        uid = record_uid(record, self.machine_id)
        if (record.get("userName") != name or record.get("disposition", "regular") != "regular"
                or type(uid) is not int or not 1000 <= uid < 65534 or record.get("realm")):
            return "skipped"
        marker = _marker(self.markers, uid)
        current = owner_identity.normalize(record.get("uuid"))
        if current:
            if marker and marker.get("state") != "done" and marker.get("userName") == name \
                    and owner_identity.normalize(marker.get("uuid")) == current:
                self.stamp(uid, current)
                _save_marker(self.markers, uid, {**marker, "state": "done"})
                return "completed"
            # Accounts created with a UUID before records carried one.
            return "bound" if owner_identity.bind_unbound(uid, current, root=self.records_root) else "unchanged"

        signatures = record.get("signature") or []
        trusted = public_key.read_text()
        own = [item for item in signatures if isinstance(item, dict) and item.get("key", "").strip() == trusted.strip()]
        if len(own) != 1 or not verify(canonical(record), own[0].get("data", ""), public_key):
            # Never hand homed a record it might reject.
            LOG.error("Account %s: record signature not reproducible; left unchanged", name)
            return "unverifiable"

        if marker and marker.get("userName") == name and owner_identity.normalize(marker.get("uuid")):
            identity = uuid.UUID(hex=owner_identity.normalize(marker["uuid"]))
        else:
            identity = uuid.uuid4()
            _save_marker(self.markers, uid, {"uid": uid, "userName": name, "uuid": identity.hex, "state": "pending"})

        updated = dict(record)
        updated["uuid"] = str(identity)
        updated["lastChangeUSec"] = max(int(self.clock() * 1_000_000), int(record.get("lastChangeUSec", 0)) + 1)
        payload = canonical(updated)
        updated["signature"] = [{"data": sign(payload, private_key), "key": own[0]["key"]}]
        if not verify(payload, updated["signature"][0]["data"], public_key):
            raise RuntimeError("new signature did not verify")

        backup = path.with_name(path.name + ".pre-uuid")
        if not backup.exists():
            _write_private(backup, path.read_bytes())
        _write_private(path, (json.dumps(updated, indent=8, ensure_ascii=False) + "\n").encode())
        count = self.stamp(uid, identity.hex)
        _save_marker(self.markers, uid, {"uid": uid, "userName": name, "uuid": identity.hex, "state": "done"})
        LOG.info("Account %s received its persistent identity; %d records bound", name, count)
        return "upgraded"


    def after_homed(self, homed_uuid):
        """Root1 start, once homed runs: bind records of accounts that already
        had a UUID, and drop a pre-upgrade backup once homed serves the
        upgraded record (it holds the old password hash). homed_uuid(name)
        returns the UUID homed reports, or None."""
        outcomes = {}
        for path in sorted(self.home_state.glob("*.identity")):
            name = path.name[:-len(".identity")]
            if not USER_NAME.fullmatch(name) or path.is_symlink():
                continue
            try:
                record = json.loads(path.read_text(encoding="utf-8"))
                uid, current = record_uid(record, self.machine_id), owner_identity.normalize(record.get("uuid"))
                if type(uid) is not int or not 1000 <= uid < 65534 or record.get("userName") != name:
                    continue
                if record.get("disposition", "regular") == "regular" and not record.get("realm"):
                    # Accounts made with homectl alone (0.2 tooling) have no
                    # subordinate IDs, and rootless Boxes need them. Appends only.
                    try:
                        self.ensure_subids(name)
                    except Exception as error:
                        LOG.error("Account %s: subordinate IDs not allocated: %s", name, type(error).__name__)
                if not current:
                    continue
                bound = owner_identity.bind_unbound(uid, current, root=self.records_root)
                backup = path.with_name(path.name + ".pre-uuid")
                accepted = backup.exists() and owner_identity.normalize(homed_uuid(name)) == current
                if accepted:
                    backup.unlink()
                outcomes[name] = {"bound": bound, "backupRemoved": accepted}
            except Exception as error:
                LOG.error("Account %s: post-start identity check failed: %s", name, type(error).__name__)
        return outcomes


def allocate_subids(name):
    from .users import UserOperations
    UserOperations.allocate_subids(name)


def bind_backup_plans(uid, account_uuid, storage_root):
    """Bind backup plans made before bindings version 2 that back up this
    account's home for another owner, so a reused UID stops them."""
    from appmage_storage_server.backup import bind_legacy_home_sources
    return bind_legacy_home_sources(uid, account_uuid, storage_root)


def homed_uuid(name):
    import dbus
    manager = dbus.Interface(dbus.SystemBus().get_object("org.freedesktop.home1", "/org/freedesktop/home1"),
                             "org.freedesktop.home1.Manager")
    raw, _, _ = manager.GetUserRecordByName(name, timeout=5)
    return json.loads(str(raw)).get("uuid")


def main():
    logging.basicConfig(level=logging.INFO, format="%(name)s: %(message)s")
    outcomes = AccountIdentityUpgrade().run()
    LOG.info("Account identity upgrade: %s", ", ".join(f"{k}={v}" for k, v in sorted(outcomes.items())) or "no accounts")
    return 0
