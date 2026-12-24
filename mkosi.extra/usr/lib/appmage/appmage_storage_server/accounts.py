import json, pathlib, stat
import dbus
from .schemas import account_request, s3_request
from .store import AccountStore
from .secrets import SecretStore
from appmage_dbus_server import owner_identity
from appmage_dbus_server.auth import Subject, Resource, Context, authorize, enforce_authorization


def account_resource(record):
    return Resource(
        kind="storage.account",
        id=record["accountId"],
        scope=record.get("scope", "user"),
        owner_id=record.get("ownerId"),
        owner_uid=record.get("ownerUid"),
        owner_uuid=record.get("ownerUuid"),
    )


def use_account(store, account_id, subject):
    """The account a new drive, sync policy or backup names. Someone else's is the same ValueError
    as one that does not exist."""
    account = store.get(account_id)
    if not owner_identity.owns(account, subject.uid, subject.account_uuid, resolved=True):
        raise ValueError("invalid account identifier")
    return account


class AccountOperations:
    def __init__(self, service, store=None, secrets=None, import_root=pathlib.Path("/var/lib/appmage/storage/import"), required_import_uid=0, root=None):
        self.root = pathlib.Path(root or "/var/lib/appmage/storage")
        self.service, self.store, self.secrets, self.import_root, self.required_import_uid = service, store or AccountStore(self.root), secrets or SecretStore(self.root), pathlib.Path(import_root), required_import_uid

    @staticmethod
    def public(record): return dict(record)

    def _resource(self, record): return account_resource(record)

    def list(self, sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        result = []
        for item in self.store.list():
            decision = authorize(subject, "read", self._resource(item))
            if decision.is_allowed():
                result.append(self.public(item))
        return json.dumps(result)

    def get(self, account_id, sender):
        record = self.store.get(str(account_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "read", self._resource(record))
        if not decision.is_allowed():
            raise dbus.exceptions.DBusException("Account not found.", name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps(self.public(record))

    def add(self, payload_json, sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            raw = json.loads(str(payload_json))
            # Strip client-supplied owner identity to prevent spoofing
            raw.pop("ownerUid", None)
            raw.pop("ownerId", None)
            data = s3_request(raw)
        except (ValueError, json.JSONDecodeError, TypeError) as error:
            raise dbus.exceptions.DBusException(str(error), name="org.appmage.Root1.Error.InvalidArgument")

        res = Resource(kind="storage.account", id="new", scope=data.get("scope", "user"), owner_uid=subject.uid)
        decision = authorize(subject, "create", res)
        enforce_authorization(self.service, sender, decision)
        return self._add_data(data, subject)

    def _add_data(self, data, subject):
        platform = self.service.platform.refresh(emit=False)
        readiness = platform["operational"]["storage.objectAccounts"]
        if readiness["state"] != "available":
            raise dbus.exceptions.DBusException("Object storage is unavailable on this platform.", name="org.appmage.Root1.Error.OperationFailed")
        if data["provider"] in {"s3", "backblaze-b2"}:
            secret = {"accessKeyId": data.pop("accessKeyId"), "secretAccessKey": data.pop("secretAccessKey")}
        else:
            secret = {"token": data.pop("token"), "clientId": data.pop("clientId"), "clientSecret": data.pop("clientSecret")}
        
        # Bind strictly to subject.uid and stable ownerId
        record_data = {
            **data,
            "scope": data.get("scope", "user"),
            "ownerUid": subject.uid,
            "ownerId": f"user:{subject.uid}",
        }
        # Settings mirrors an Online Account under its own identifier; any other gets a new one.
        account_id = record_data.pop("accountId", None)
        renewed = next((item for item in self.store.list() if item["accountId"] == account_id), None)
        try:
            record = self.store.create_with_id(record_data, account_id) if account_id else self.store.create(record_data)
        except ValueError as error:
            raise dbus.exceptions.DBusException(str(error), name="org.appmage.Root1.Error.InvalidArgument")
        try:
            self.secrets.put(record["accountId"], secret)
        except Exception:
            if renewed: self.store.restore(renewed)
            else: self.store.delete(record["accountId"])
            raise dbus.exceptions.DBusException("Credential encryption failed.", name="org.appmage.Root1.Error.OperationFailed")
        
        job = self.service.jobs.start(
            kind="storage.account.validate",
            owner_uid=record["ownerUid"],
            title="Validate storage account",
            message="Validation queued.",
            metadata={"accountId": record["accountId"]},
        )
        self.service.log.event("info", "storage.account.added", "Storage account added for validation.", accountId=record["accountId"], jobId=job["jobId"], actorUid=record["ownerUid"])
        return json.dumps({"account": self.public(record), "job": self.service.jobs.public(job)})

    def import_staged(self, import_id, sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        if not isinstance(import_id, str) or not __import__("re").fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", import_id):
            raise dbus.exceptions.DBusException("Invalid import identifier.", name="org.appmage.Root1.Error.InvalidArgument")
        path = self.import_root / f"{import_id}.json"
        try:
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != self.required_import_uid or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 16384:
                raise ValueError("staged credential file must be a root-owned 0600 regular file")
            raw = json.loads(path.read_text(encoding="utf-8"))
            raw.pop("ownerUid", None)
            raw.pop("ownerId", None)
            data = account_request(raw)
        except (OSError, ValueError, json.JSONDecodeError) as error:
            raise dbus.exceptions.DBusException(str(error), name="org.appmage.Root1.Error.InvalidArgument")
        finally:
            path.unlink(missing_ok=True)

        res = Resource(kind="storage.account", id="import", scope=data.get("scope", "user"), owner_uid=subject.uid)
        decision = authorize(subject, "create", res)
        enforce_authorization(self.service, sender, decision)
        return self._add_data(data, subject)

    def validate(self, account_id, sender):
        record = self.store.get(str(account_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        if not decision.is_allowed():
            if decision.requires_elevation():
                enforce_authorization(self.service, sender, decision)
            else:
                raise dbus.exceptions.DBusException("Account not found.", name="org.appmage.Root1.Error.InvalidArgument")
        
        job = self.service.jobs.start(
            kind="storage.account.validate",
            owner_uid=record["ownerUid"],
            title="Validate storage account",
            message="Validation queued.",
            metadata={"accountId": record["accountId"]},
        )
        return json.dumps(self.service.jobs.public(job))

    def revoke(self, account_id, sender):
        record = self.store.get(str(account_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "delete", self._resource(record))
        if not decision.is_allowed():
            if decision.requires_elevation():
                enforce_authorization(self.service, sender, decision)
            else:
                raise dbus.exceptions.DBusException("Account not found.", name="org.appmage.Root1.Error.InvalidArgument")

        from .drives import DriveStore
        from .sync import SyncPolicyStore
        from .backup import BackupStore
        if DriveStore().references(record["accountId"]) or SyncPolicyStore().references(record["accountId"]) or BackupStore().has_reference(record["accountId"]):
            raise dbus.exceptions.DBusException("Storage account is still referenced.", name="org.appmage.Root1.Error.OperationFailed")
        
        self.secrets.delete(record["accountId"])
        self.store.delete(record["accountId"])
        self.service.log.event("info", "storage.account.revoked", "Storage account revoked.", accountId=record["accountId"], actorUid=subject.uid)
        return json.dumps({"success": True, "accountId": record["accountId"]})

    def sync_state(self, payload_json, sender):
        """Broker Online Account lifecycle transitions (paused, resumed, removed) from Node runtime."""
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            payload = json.loads(str(payload_json))
            account_id = str(payload.get("accountId", ""))
            action = str(payload.get("action", ""))
            if action not in {"paused", "resumed", "removed"}: raise ValueError("unknown account state")
        except (ValueError, AttributeError, TypeError) as error:
            raise dbus.exceptions.DBusException(str(error), name="org.appmage.Root1.Error.InvalidArgument")

        from .drives import DriveStore
        from .sync import SyncPolicyStore
        from .backup import BackupStore

        drive_store = DriveStore(self.root)
        sync_store = SyncPolicyStore(self.root)
        backup_store = BackupStore(self.root)

        # An Online Account without a mirror here has no record of its own; what names it still counts.
        mirrored = [item for item in self.store.list() if item["accountId"] == account_id]
        if any(not authorize(subject, "suspend", self._resource(item)).is_allowed() for item in mirrored):
            raise dbus.exceptions.DBusException("Account not found.", name="org.appmage.Root1.Error.NotAuthorized")
        # Only the caller's own; an administrator is not needed for a drive the owner shares.
        def own(store):
            return [item for item in store.references(account_id)
                    if subject.is_root or owner_identity.owns(item, subject.uid, subject.account_uuid, resolved=True)]
        drives, syncs, backups = own(drive_store), own(sync_store), own(backup_store)

        if action == "paused":
            for drive in drives:
                try:
                    self.service.storage_drives._transition("stop", drive)
                    drive_store.update(drive["driveId"], serviceState="inactive", reason="account-paused")
                except Exception: pass
            for sync in syncs:
                try: sync_store.update(sync["policyId"], state="suspended", reason="account-paused")
                except Exception: pass
            for backup in backups:
                try: backup_store.update(backup["backupId"], state="idle", reason="account-paused")
                except Exception: pass
            self.service.log.event("info", "storage.account.paused", "Dependent storage resources paused.", accountId=account_id)
        elif action == "resumed":
            for drive in drives:
                if drive.get("enabled"):
                    try:
                        self.service.storage_drives._transition("start", drive)
                        drive_store.update(drive["driveId"], serviceState="active", reason="account-resumed")
                    except Exception: pass
            for sync in syncs:
                if sync.get("enabled"):
                    try: sync_store.update(sync["policyId"], state="idle", reason="account-resumed")
                    except Exception: pass
            for backup in backups:
                try: backup_store.update(backup["backupId"], state="idle", reason="account-resumed")
                except Exception: pass
            self.service.log.event("info", "storage.account.resumed", "Dependent storage resources resumed.", accountId=account_id)
        elif action == "removed":
            for drive in drives:
                try:
                    self.service.storage_drives._transition("stop", drive)
                    drive_store.update(drive["driveId"], serviceState="inactive", reason="account_unavailable")
                except Exception: pass
            for sync in syncs:
                try: sync_store.update(sync["policyId"], state="suspended", reason="account_unavailable")
                except Exception: pass
            for backup in backups:
                try: backup_store.update(backup["backupId"], state="idle", reason="account_unavailable")
                except Exception: pass
            self.service.log.event("info", "storage.account.removed", "Dependent storage resources marked unavailable.", accountId=account_id)

        return json.dumps({"success": True, "accountId": account_id, "action": action, "affected": {"drives": len(drives), "sync": len(syncs), "backups": len(backups)}})

