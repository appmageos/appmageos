"""Administrator-owned Restic backup policies over classified state roots."""
from __future__ import annotations

import json,os,pathlib,pwd,secrets,shutil,tempfile,threading,time,uuid
import dbus
import appmage_user_dirs
from appmage_dbus_server import authorization,owner_identity,record_files
from contextlib import ExitStack, contextmanager

from .schemas import DRIVE_ID,attach_repository,backup_policy_request,backup_sources,own_data_only,recovery_passphrase
from .secrets import SecretStore
from .sync import active_home
from .account_identity import registered_account

ROOT=pathlib.Path("/var/lib/appmage/storage")

# Bindings version 2 (0.3): a whole-home or home-folder source of ANOTHER account is
# bound to that account's UUID too. Before, only Box and Android sources were: a plan an
# administrator made for someone's home kept backing up whoever got that UID next, into the
# administrator's repository. Plans written before version 2 keep their old bindings (nothing to
# rebind them to safely); new plans get the full set.
BINDINGS_VERSION = 2


def _foreign_home_uids(record):
    return {s["assignedUid"] for s in record.get("sources", []) if s.get("classId") == "user-home"
            and s.get("assignedUid") is not None and s["assignedUid"] != record["ownerUid"]}


def _bound_uids(record):
    sources = record.get("sources", [])
    bound = {"box-home", "android-user-data"}
    if record.get("bindingsVersion", 1) >= 2:
        uids = {s["assignedUid"] for s in sources if s.get("assignedUid") is not None and s["classId"] in bound}
        uids |= _foreign_home_uids(record)
        if any(s["classId"] in bound for s in sources) and record["ownerUid"] != 0:
            uids.add(record["ownerUid"])
        return uids
    # Version 1: Box and Android plans bind every assigned account and the owner. Another
    # account's home is bound only once bind_legacy_home_sources() has bound it.
    uids = {int(uid) for uid in record.get("accountBindings", {}) if int(uid) in _foreign_home_uids(record)}
    if any(s["classId"] in bound for s in sources):
        uids |= {s["assignedUid"] for s in sources if s.get("assignedUid") is not None}
        if record["ownerUid"] != 0:
            uids.add(record["ownerUid"])
    return uids


def _box_bindings(record):
    return _resolve_bindings(_bound_uids(record))


def bind_legacy_home_sources(uid, account_uuid, storage_root=ROOT):
    """One-time upgrade step (the account identity upgrade calls it with stamp_legacy): bind plans
    written before bindings version 2 that back up account `uid`'s home for ANOTHER owner to that
    account's UUID, so a later reuse of the UID stops them. Idempotent; never rebinds a plan
    already bound to another account. Returns the number of plans changed."""
    uid = int(uid)
    identity = uuid.UUID(str(account_uuid)).hex
    store = BackupStore(storage_root)
    changed = 0
    with store.lock:
        for record in list(store._stored()):
            if record.get("bindingsVersion", 1) >= 2 or uid not in _foreign_home_uids(record):
                continue
            bindings = dict(record.get("accountBindings", {}))
            if str(uid) in bindings:
                continue
            bindings[str(uid)] = identity
            record["accountBindings"] = bindings
            store._write(record)
            changed += 1
    return changed


def _resolve_bindings(uids):
    result = {}
    for uid in sorted(uids):
        account = registered_account(uid)
        if not account:
            raise ValueError("Backup account identity unavailable")
        result[str(uid)] = account.identity.hex
    return result


class BackupStore:
    def __init__(self,root=ROOT):self.root,self.lock=pathlib.Path(root),threading.RLock()
    def _dir(self,create=True):
        path=self.root/"backup-policies"
        if create:path.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(path,0o700)
        return path
    def _write(self,record):
        directory=self._dir();fd,temp=tempfile.mkstemp(prefix=".backup.",dir=directory)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w") as out:fd=-1;json.dump(record,out,sort_keys=True,separators=(",",":"));out.write("\n");out.flush();os.fsync(out.fileno())
            dest = directory/f"{record['backupId']}.json"
            os.replace(temp,dest)
            try:
                dir_fd = os.open(str(directory), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try: os.fsync(dir_fd)
                finally: os.close(dir_fd)
            except OSError: pass
        finally:
            if fd>=0:os.close(fd)
            pathlib.Path(temp).unlink(missing_ok=True)
    def create(self,data,owner_uid):return self.create_with_id(data,owner_uid,str(uuid.uuid4()))
    def create_with_id(self,data,owner_uid,identifier):
        """For BackupOperations.create, which seals the repository password under the new identifier first."""
        if (self._dir()/f"{identifier}.json").exists():raise ValueError("this backup identifier is in use")
        current=int(time.time()*1000)
        record={**data,"schemaVersion":1,"backupId":identifier,"ownerUid":int(owner_uid),"revision":1,"generation":1,
            "repositoryState":"needs-initialization","state":"idle","reason":"repository-not-initialized","lastJobId":None,
            "lastRunAt":None,"nextRunAt":None,"snapshots":[],"createdAt":current,"updatedAt":current,
            "bindingsVersion":BINDINGS_VERSION}
        owner_identity.stamp(record)
        bindings = _box_bindings(record)
        if bindings:
            record["accountBindings"] = bindings
        with self.lock:self._write(record)
        return record
    def _read(self,identifier):
        if not isinstance(identifier,str) or not DRIVE_ID.fullmatch(identifier):raise ValueError("invalid backup identifier")
        path = self._dir(create=False)/f"{identifier}.json"
        if not path.exists():raise dbus.exceptions.DBusException("Backup policy not found.",name="org.appmage.Root1.Error.InvalidArgument")
        record = record_files.read(path, "backupId", "invalid backup record", ("accountId",))
        return record

    def _stored(self):
        # Internal dependency and timer discovery only. Never pass these
        # records to a client or a worker without a fresh get().
        for path in self._dir().glob("*.json"):
            if ".corrupt." in path.name:
                continue
            try:
                yield self._read(path.stem)
            except (OSError, ValueError, dbus.exceptions.DBusException):
                continue

    def has_reference(self, account_id):
        # A locked or replaced home does not release its repository.
        return any(item.get("accountId") == account_id for item in self._stored())

    def schedules(self):
        fields = ("backupId", "schedule", "lastRunAt", "createdAt", "nextRunAt")
        return [{key: item.get(key) for key in fields} for item in self._stored()
                if item.get("enabled") and item.get("repositoryState") == "ready"
                and item.get("state") != "suspended"]

    @staticmethod
    def _verified(record):
        if record.get("accountBindings", {}) != _box_bindings(record):
            raise ValueError("Backup account identity changed")
        return record
    def get(self, identifier):
        return self._verified(self._read(identifier))

    def list(self):
        result=[]
        for record in self._stored():
            try:result.append(self._verified(record))
            except Exception:pass  # its fields say something else than ours do: it is no plan to run
        return record_files.oldest_first(result)
    def update(self,identifier,**changes):
        allowed={"enabled","repositoryState","state","reason","lastJobId","lastRunAt","nextRunAt","snapshots","recoveryKeyAddedAt"}
        if set(changes)-allowed:raise ValueError("unsupported backup field")
        with self.lock:
            record=self.get(identifier);record.update(changes);record["generation"]+=1;record["updatedAt"]=int(time.time()*1000);self._write(record);return record
    def delete(self,identifier):self.get(identifier);(self._dir()/f"{identifier}.json").unlink()
    def remove(self,identifier):self._read(identifier);(self._dir()/f"{identifier}.json").unlink()
    def references(self,account_id):return [item for item in self.list() if item["accountId"]==account_id]

def pin_backup_accounts(stack, store, policy, run=None):
    """Keep just the policy's account bindings stable through a data operation."""
    from appmage_dbus_server.account_storage import account_use
    guards = tuple(stack.enter_context(account_use(int(uid), run=run))
                   for uid in sorted(policy.get("accountBindings", {})))
    if guards:
        current = store.get(policy["backupId"])
        if (current["revision"] != policy["revision"] or current["ownerUid"] != policy["ownerUid"]
                or current.get("accountBindings") != policy["accountBindings"]):
            raise RuntimeError("backup-policy-revision-changed")
    return guards


@contextmanager
def pinned_restore(restore):
    metadata = restore["metadata"]
    store = BackupStore()
    policy = store.get(metadata.get("backupId"))
    if policy["ownerUid"] != restore["ownerUid"] or policy["revision"] != metadata.get("backupRevision"):
        raise RuntimeError("restore-owner-mismatch")
    with ExitStack() as stack:
        pin_backup_accounts(stack, store, policy)
        yield policy


def backup_secret_store(root=ROOT):return SecretStore(root=root,kind="backup",directory="backup-secrets")
# A recovery passphrase waiting for its job. The job runs with backup-secrets read-only
# (appmage-job@.service), so the passphrase is sealed beside the plan, where the job can delete it.
def recovery_key_store(root=ROOT):return SecretStore(root=root,kind="backup-recovery",directory="backup-policies")

from .accounts import use_account
from .store import shown
from appmage_dbus_server.auth import AuthResult, Decision, Subject, Resource, Context, authorize, enforce_authorization, validate_path_containment

# Per-account stores come from the one resolver (appmage_user_dirs.py); Waydroid data stays in /var.
USER_DATA_ROOT=pathlib.Path(appmage_user_dirs.VAR_USERS)

def resolve_backup_sources(policy,bus=None,*,exports=None):
    paths=[]
    fixed={"machine-config":pathlib.Path("/var/lib/appmage/etc"),"appmage-state":pathlib.Path("/var/lib/appmage/state")}
    for source in backup_sources(policy["sources"]):
        class_id=source["classId"];uid=source.get("assignedUid")
        if class_id in fixed:path=fixed[class_id]
        elif class_id=="shared-data":
            root=pathlib.Path("/var/lib/appmage/shared")
            path=validate_path_containment(source.get("relativePath", ""), root, must_exist=True)
        elif class_id=="user-home":
            owner=active_home(uid,bus)
            if not owner or owner.pw_dir != "/home/" + owner.pw_name:
                raise ValueError("home-inactive")
            root=pathlib.Path(owner.pw_dir)
            rel = source.get("relativePath", "")
            path = validate_path_containment(rel, root, must_exist=True) if rel else root
        elif class_id=="box-home":
            if uid!=policy["ownerUid"] or not exports or source["boxId"] not in exports:
                raise ValueError("Box home export unavailable")
            paths.append(exports[source["boxId"]])
            continue
        elif class_id=="android-user-data":
            path=validate_path_containment(str(pathlib.Path(appmage_user_dirs.resolve(int(uid))["waydroid"]).relative_to(appmage_user_dirs.VAR_USERS)), USER_DATA_ROOT, must_exist=True)
        else:raise ValueError("unsupported backup source class")
        if path.is_symlink() or not path.is_dir():raise ValueError("backup-source-unavailable")
        resolved=path.resolve(strict=True)
        if class_id=="shared-data":resolved.relative_to(pathlib.Path("/var/lib/appmage/shared").resolve(strict=True))
        if class_id=="user-home":resolved.relative_to(root.resolve(strict=True))
        paths.append(resolved)
    return paths

class BackupOperations:
    def __init__(self,service,store=None,credentials=None,recovery=None):
        self.service,self.store,self.credentials=service,store or BackupStore(),credentials or backup_secret_store()
        self.recovery=recovery or recovery_key_store(getattr(self.credentials,"root",ROOT))

    def _resource(self, record):
        has_system_sources = any(s.get("classId") in {"machine-config", "appmage-state"} for s in record.get("sources", []))
        return Resource(
            kind="storage.backup",
            id=record["backupId"],
            scope="device" if has_system_sources else "user",
            owner_id=record.get("ownerId"),
            owner_uid=record.get("ownerUid"),
            owner_uuid=record.get("ownerUuid"),
            assigned_uids=[s["assignedUid"] for s in record.get("sources", []) if s.get("assignedUid") is not None]
        )

    def _may_see(self, record, subject):
        """A plan with data of the computer names its folders: its owner and administrators see it, nobody else."""
        resource = self._resource(record)
        return authorize(subject, "read", resource).is_allowed() and (
            resource.scope != "device" or owner_identity.owns(record, subject.uid) or authorization.is_administrator(subject.uid))

    def _others_need_administrator(self, record, decision, sender):
        """The plan's owner may do this alone only while everything in the plan is the owner's own. With anything of the
        computer or of other people in the plan, root asks for an administrator, whatever the desktop asked."""
        if decision.decision == Decision.ALLOW and not own_data_only(record.get("sources"), record["ownerUid"]):
            enforce_authorization(self.service, sender, AuthResult(Decision.REQUIRE_ELEVATION))

    @staticmethod
    def public(record):
        result=dict(record);path=pathlib.Path("/run/appmage/backup-browse")/str(record["ownerUid"])/record["backupId"]
        result.pop("accountBindings", None)
        result.update(browseState="active" if os.path.ismount(path) else "inactive",browsePath=str(path) if os.path.ismount(path) else None)
        return result

    def list(self,sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        result = []
        for stored in sorted(self.store._stored(), key=lambda item: item.get("createdAt", 0)):
            try:
                item, changed = self.store._verified(stored), False
            except (OSError, ValueError, dbus.exceptions.DBusException):
                # A bound account was removed or replaced. The plan never runs again, but its
                # owner still sees it (and can remove it) instead of it vanishing.
                item, changed = stored, True
            if self._may_see(item, subject):
                public = self.public(shown(self.service.storage_accounts.store, item))
                if changed:
                    public.update(state="suspended", reason="account-identity-changed", enabled=False)
                result.append(public)
        return json.dumps(result)

    def _shown_to(self, identifier, sender):
        """The plan whose folders SENDER opens or closes: under the rule of reading it, and never one they may not see."""
        record = self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "read", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        if decision.is_allowed() and not self._may_see(record, subject):
            raise dbus.exceptions.DBusException("Backup policy not found.", name="org.appmage.Root1.Error.InvalidArgument")
        return record

    def get(self,identifier,sender):
        record = self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        if not self._may_see(record, subject):
            raise dbus.exceptions.DBusException("Backup policy not found.", name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps(self.public(shown(self.service.storage_accounts.store, record)))

    def create(self,payload_json,sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            raw = json.loads(str(payload_json))
            raw.pop("ownerUid", None)
            raw.pop("ownerId", None)
            # Attach an existing repository (recovery on a new computer): its id and the recovery
            # passphrase. The passphrase goes to the sealed credential store, never the plan.
            attach_id = raw.pop("attachRepositoryId", None)
            attach_password = raw.pop("recoveryPassphrase", None)
            if attach_id is not None or attach_password is not None:
                attach_id, attach_password = attach_repository(attach_id, attach_password)
            data=backup_policy_request(raw)
            account=use_account(self.service.storage_accounts.store, data["accountId"], subject)
            for source in data["sources"]:
                if source["classId"]=="box-home" and source["assignedUid"]!=subject.uid:
                    raise ValueError("Box owner mismatch")
                if source.get("assignedUid"):pwd.getpwuid(source["assignedUid"])
        except (ValueError,OSError,KeyError,json.JSONDecodeError,TypeError):
            raise dbus.exceptions.DBusException("Invalid backup policy.",name="org.appmage.Root1.Error.InvalidArgument")
        if account.get("health") not in {"usable","degraded","validating"}:
            raise dbus.exceptions.DBusException("Storage account is not usable.",name="org.appmage.Root1.Error.OperationFailed")

        has_system_sources = any(s.get("classId") in {"machine-config", "appmage-state"} for s in data.get("sources", []))
        res = Resource(
            kind="storage.backup",
            id="new",
            scope="device" if has_system_sources else "user",
            owner_uid=subject.uid,
            assigned_uids=[s["assignedUid"] for s in data.get("sources", []) if s.get("assignedUid") is not None]
        )
        decision = authorize(subject, "create", res)
        enforce_authorization(self.service, sender, decision)
        self._others_need_administrator({"sources": data["sources"], "ownerUid": subject.uid}, decision, sender)

        identifier=str(uuid.uuid4());owner=subject.uid
        try:
            self.credentials.put(identifier,{"repositoryPassword":attach_password or secrets.token_urlsafe(48)})
            record=self.store.create_with_id({**data, "ownerUid": owner, "ownerId": f"user:{owner}",
                                      **({"repositoryId": attach_id} if attach_id else {})},owner,identifier)
            job=self._start(record,"storage.backup.initialize","Initialize backup repository","Repository initialization queued.")
        except Exception:
            self.credentials.delete(identifier)
            try:self.store.delete(identifier)
            except Exception:pass
            raise
        self.service.log.event("info","storage.backup.created","Backup policy created.",backupId=identifier,accountId=record["accountId"],jobId=job["jobId"],actorUid=owner)
        return json.dumps({"backup":self.public(self.store.get(identifier)),"job":self.service.jobs.public(job)})

    def _start(self,record,kind,title,message):
        active=[item for item in self.service.jobs.store.list() if item.get("metadata",{}).get("backupId")==record["backupId"] and item["state"] not in {"cancelled","succeeded","failed"}]
        if active:return active[0]
        job=self.service.jobs.start(kind=kind,owner_uid=record["ownerUid"],title=title,message=message,metadata={"backupId":record["backupId"],"backupRevision":record["revision"]})
        self.store.update(record["backupId"],state="queued",reason="job-dispatched",lastJobId=job["jobId"])
        return job

    def initialize(self,identifier,sender):
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        return json.dumps(self.service.jobs.public(self._start(record,"storage.backup.initialize","Initialize backup repository","Repository initialization queued.")))

    def run(self,identifier,sender):
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        if not record.get("enabled") or record.get("repositoryState")!="ready":raise dbus.exceptions.DBusException("Backup policy is not ready.",name="org.appmage.Root1.Error.OperationFailed")
        return json.dumps(self.service.jobs.public(self._start(record,"storage.backup.run","Back up system state","Backup queued.")))

    def _active_jobs(self,identifier):
        return [item for item in self.service.jobs.store.list()
                if item.get("metadata",{}).get("backupId")==identifier and item["state"] not in {"cancelled","succeeded","failed"}]

    def _stop_active_jobs(self,identifier,sender,wait=False):
        active=self._active_jobs(identifier)
        for job in active:
            try:self.service.jobs.cancel(job["jobId"],sender)
            except Exception:pass
        if wait:
            for _ in range(40):
                if not self._active_jobs(identifier):return True
                time.sleep(0.5)
            return False
        return not active

    def set_enabled(self,identifier,enabled,sender):
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "update", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        if not enabled:self._stop_active_jobs(identifier,sender)
        updated=self.store.update(identifier,enabled=bool(enabled),state=record["state"] if enabled else "disabled",reason=record["reason"] if enabled else "administrator-disabled")
        return json.dumps(self.public(updated))

    def remove(self,identifier,sender):
        # Removal reads the plan unverified: a plan whose bound account changed can still go.
        record=self.store._read(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "delete", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        self._others_need_administrator(record, decision, sender)
        if not self._stop_active_jobs(identifier,sender,wait=True):
            raise dbus.exceptions.DBusException("Backup is still stopping — try removing again in a moment.",name="org.appmage.Root1.Error.OperationFailed")
        # Scans refer to the restore job, not directly to its policy. Keep
        # the identity proof while a scan or administrator decision uses it.
        jobs = self.service.jobs.store.list()
        stages = {job["jobId"]: job["metadata"].get("securityState") for job in jobs
                  if job.get("kind") == "storage.backup.restore-stage"
                  and job.get("metadata", {}).get("backupId") == identifier}
        if "quarantined" in stages.values() or any(
                job.get("kind") == "security.scan-restore"
                and stages.get(job.get("metadata", {}).get("restoreId")) == "pending-scan"
                and job["state"] not in {"succeeded", "failed", "cancelled"} for job in jobs):
            raise dbus.exceptions.DBusException(
                "Finish the restore scan or resolve its quarantine before removing this backup plan.",
                name="org.appmage.Root1.Error.OperationFailed")
        try:self.service.run_command(["systemctl","stop",f"appmage-storage-backup-browse@{identifier}.service"],timeout=45)
        except Exception:pass
        self.credentials.delete(identifier);self.recovery.delete(identifier);self.store.remove(identifier)
        shutil.rmtree(pathlib.Path("/var/lib/appmage/storage/backup-cache")/identifier,ignore_errors=True)
        return json.dumps({"success":True,"backupId":identifier})

    def refresh_snapshots(self,identifier,sender):
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        if record.get("repositoryState")!="ready":raise dbus.exceptions.DBusException("Backup repository is not ready.",name="org.appmage.Root1.Error.OperationFailed")
        return json.dumps(self.service.jobs.public(self._start(record,"storage.backup.snapshots","Refresh backup snapshots","Snapshot refresh queued.")))

    def maintain(self,identifier,sender):
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        self._others_need_administrator(record, decision, sender)
        if record.get("repositoryState")!="ready":raise dbus.exceptions.DBusException("Backup repository is not ready.",name="org.appmage.Root1.Error.OperationFailed")
        return json.dumps(self.service.jobs.public(self._start(record,"storage.backup.maintain","Apply backup retention","Retention maintenance queued.")))

    def add_recovery_key(self,identifier,payload_json,sender):
        """Adds a person-held passphrase as a second key of the plan's repository (restic `key add`),
        so the backup opens on another computer with Attach. The passphrase is sealed for the job
        and removed from the credential store once added; it is never kept in the plan."""
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "update", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        self._others_need_administrator(record, decision, sender)
        if record.get("repositoryState")!="ready":raise dbus.exceptions.DBusException("Backup repository is not ready.",name="org.appmage.Root1.Error.OperationFailed")
        try:
            passphrase=recovery_passphrase(json.loads(str(payload_json)).get("recoveryPassphrase"))
        except (ValueError,TypeError,AttributeError,json.JSONDecodeError):
            raise dbus.exceptions.DBusException("Invalid recovery passphrase.",name="org.appmage.Root1.Error.InvalidArgument")
        self.recovery.put(identifier,{"recoveryPassphrase":passphrase})
        return json.dumps(self.service.jobs.public(self._start(record,"storage.backup.recovery-key","Add backup recovery key","Recovery key queued.")))

    def check(self,identifier,sender):
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        if record.get("repositoryState")!="ready":raise dbus.exceptions.DBusException("Backup repository is not ready.",name="org.appmage.Root1.Error.OperationFailed")
        return json.dumps(self.service.jobs.public(self._start(record,"storage.backup.check","Verify backup repository","Repository verification queued.")))

    def restore(self,identifier,snapshot_id,sender):
        record=self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        self._others_need_administrator(record, decision, sender)
        snapshot=str(snapshot_id)
        if len(snapshot)!=64 or any(ch not in "0123456789abcdef" for ch in snapshot):raise dbus.exceptions.DBusException("Invalid snapshot identifier.",name="org.appmage.Root1.Error.InvalidArgument")
        if not any(item.get("snapshotId")==snapshot for item in record.get("snapshots",[])):raise dbus.exceptions.DBusException("Snapshot is not in the verified policy index.",name="org.appmage.Root1.Error.InvalidArgument")
        active=[item for item in self.service.jobs.store.list() if item.get("metadata",{}).get("backupId")==record["backupId"] and item["state"] not in {"cancelled","succeeded","failed"}]
        if active:return json.dumps(self.service.jobs.public(active[0]))
        job=self.service.jobs.start(kind="storage.backup.restore-stage",owner_uid=record["ownerUid"],title="Stage backup restore",message="Restore staging queued.",metadata={"backupId":record["backupId"],"backupRevision":record["revision"],"snapshotId":snapshot})
        self.store.update(record["backupId"],state="queued",reason="restore-staging-dispatched",lastJobId=job["jobId"])
        return json.dumps(self.service.jobs.public(job))

    def release(self,restore_id,mode,sender):
        """Put a scanned restore's home files back (worker_handlers.release_backup_restore)."""
        identifier=str(restore_id);mode=str(mode)
        if mode not in {"folder","replace"}:raise dbus.exceptions.DBusException("Choose a new folder or replace originals.",name="org.appmage.Root1.Error.InvalidArgument")
        try:restore=self.service.jobs.store.get(identifier)
        except Exception:raise dbus.exceptions.DBusException("Unknown restore.",name="org.appmage.Root1.Error.InvalidArgument")
        metadata=restore.get("metadata",{})
        if restore.get("kind")!="storage.backup.restore-stage" or restore.get("state")!="succeeded" or metadata.get("securityState") not in {"clean","allowed-once"} or metadata.get("releasedAt"):
            raise dbus.exceptions.DBusException("This restore has not passed its security scan, or it was already put back.",name="org.appmage.Root1.Error.InvalidArgument")
        record=self.store.get(str(metadata.get("backupId")))
        if record.get("ownerUid")!=restore.get("ownerUid"):raise dbus.exceptions.DBusException("Unknown restore.",name="org.appmage.Root1.Error.InvalidArgument")
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        self._others_need_administrator(record, decision, sender)
        active=[item for item in self.service.jobs.store.list() if item.get("kind")=="storage.backup.restore-release" and item.get("metadata",{}).get("restoreId")==identifier and item["state"] not in {"cancelled","succeeded","failed"}]
        if active:return json.dumps(self.service.jobs.public(active[0]))
        folder="Restored "+time.strftime("%Y-%m-%d")
        job=self.service.jobs.start(kind="storage.backup.restore-release",owner_uid=restore["ownerUid"],title="Put restored files back",message="Release queued.",metadata={"backupId":record["backupId"],"restoreId":identifier,"mode":mode,"folder":folder})
        return json.dumps(self.service.jobs.public(job))

    def browse_open(self,identifier,sender):
        record = self._shown_to(identifier, sender)
        if record.get("repositoryState")!="ready":raise dbus.exceptions.DBusException("Backup repository is not ready.",name="org.appmage.Root1.Error.OperationFailed")
        unit=f"appmage-storage-backup-browse@{record['backupId']}.service"
        try:self.service.run_command(["systemctl","reload-or-restart",unit],timeout=60)
        except Exception:raise dbus.exceptions.DBusException("Backup browser could not be mounted.",name="org.appmage.Root1.Error.OperationFailed")
        return json.dumps(self.public(self.store.get(identifier)))
    def browse_close(self,identifier,sender):
        record = self._shown_to(identifier, sender)
        # Idempotent: stopping an already-stopped browse unit is not an error.
        try:self.service.run_command(["systemctl","stop",f"appmage-storage-backup-browse@{record['backupId']}.service"],timeout=45)
        except Exception:pass
        return json.dumps(self.public(self.store.get(identifier)))
