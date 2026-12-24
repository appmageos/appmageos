"""General Sync policy state; callers select brokered roots, never paths."""
import json, os, pathlib, pwd, tempfile, threading, time, uuid
import dbus
from appmage_dbus_server import owner_identity
from .schemas import DRIVE_ID, sync_policy_request

ROOT=pathlib.Path("/var/lib/appmage/storage")

def home_manager(bus=None):
    connection = bus or dbus.SystemBus()
    return dbus.Interface(connection.get_object("org.freedesktop.home1", "/org/freedesktop/home1"),
                          "org.freedesktop.home1.Manager")


def active_home(uid, bus=None, *, allow_online_resize=False):
    """Return the local owner only if NSS and the active homed record agree."""
    try:
        uid = int(uid)
        result = home_manager(bus).GetHomeByUID(dbus.UInt32(uid), timeout=5)
        # GetHomeByUID returns a GID in field 2. UID is the lookup key.
        # Only device content may use the account during online resizing.
        # Backup and home sync still require a stable, active home.
        state = str(result[1])
        if state != "active" and not (allow_online_resize and state == "resizing-while-active"):
            return None
        account = pwd.getpwuid(uid)
        if (account.pw_uid == uid and account.pw_name == str(result[0])
                and account.pw_gid == int(result[2]) and account.pw_dir == str(result[4])):
            return account
    except Exception:
        return None
    return None


def home_is_active(uid, bus=None):
    return active_home(uid, bus) is not None


class SyncPolicyStore:
    def __init__(self,root=ROOT): self.root,self.lock=pathlib.Path(root),threading.RLock()
    def _dir(self,create=True):
        path=self.root/"sync-policies"
        if create:path.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(path,0o700)
        return path
    def _write(self,record):
        directory=self._dir(); fd,temp=tempfile.mkstemp(prefix=".sync.",dir=directory)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w") as out: fd=-1; json.dump(record,out,sort_keys=True,separators=(",",":")); out.write("\n"); out.flush(); os.fsync(out.fileno())
            dest = directory/f"{record['policyId']}.json"
            os.replace(temp,dest)
            try:
                dir_fd = os.open(str(directory), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try: os.fsync(dir_fd)
                finally: os.close(dir_fd)
            except OSError: pass
        finally:
            if fd>=0: os.close(fd)
            pathlib.Path(temp).unlink(missing_ok=True)
    def create(self,data,owner_uid):
        now=int(time.time()*1000); record={**data,"schemaVersion":1,"policyId":str(uuid.uuid4()),"ownerUid":owner_uid,
            "revision":1,"generation":1,"state":"needs-initialization","reason":"sentinel-not-established","sentinelEstablished":False,
            "lastJobId":None,"dirty":False,"dueAt":None,"nextRemoteCheckAt":None,"triggerGeneration":0,
            "createdAt":now,"updatedAt":now}
        owner_identity.stamp_assigned(owner_identity.stamp(record))
        with self.lock:self._write(record)
        return record
    def get(self,policy_id):
        if not isinstance(policy_id,str) or not DRIVE_ID.fullmatch(policy_id): raise ValueError("invalid sync policy identifier")
        path = self._dir(create=False)/f"{policy_id}.json"
        if not path.exists():raise dbus.exceptions.DBusException("Sync policy not found.",name="org.appmage.Root1.Error.InvalidArgument")
        try:
            record=json.loads(path.read_text())
        except Exception:
            try:
                corrupt_path = path.with_name(f"{path.name}.corrupt.{int(time.time()*1000)}")
                path.rename(corrupt_path)
            except OSError: pass
            raise ValueError("invalid sync policy record")
        if record.get("policyId")!=policy_id: raise ValueError("invalid sync policy record")
        return record
    def list(self):
        result=[]
        for path in self._dir().glob("*.json"):
            if ".corrupt." in path.name: continue
            try:result.append(self.get(path.stem))
            except (OSError,ValueError,json.JSONDecodeError,dbus.exceptions.DBusException):pass
        return sorted(result,key=lambda x:x["createdAt"])
    def update(self,policy_id,**changes):
        allowed={"enabled","state","reason","sentinelEstablished","lastJobId","lastRunAt",
                 "dirty","dueAt","nextRemoteCheckAt","triggerGeneration","recentFiles","remoteIntervalMs"}
        if set(changes)-allowed:raise ValueError("unsupported sync policy field")
        with self.lock:
            record=self.get(policy_id);record.update(changes);record["generation"]+=1;record["updatedAt"]=int(time.time()*1000);self._write(record);return record
    def delete(self,policy_id):self.get(policy_id);(self._dir()/f"{policy_id}.json").unlink()
    def references(self,account_id):return [x for x in self.list() if x["accountId"]==account_id]


from .accounts import use_account
from .store import shown
from appmage_dbus_server.auth import Subject, Resource, Context, authorize, enforce_authorization, validate_path_containment

def resolve_source(policy):
    if policy["sourceKind"]=="shared-data": root=pathlib.Path("/var/lib/appmage/shared")
    else: root=pathlib.Path(pwd.getpwuid(policy["assignedUid"]).pw_dir)
    if policy["sourceKind"]=="user-home" and not owner_identity.serves(policy): raise ValueError("the account of this sync was removed")
    if policy["sourceKind"]=="user-home" and not home_is_active(policy["assignedUid"]): raise ValueError("user home is not active")
    resolved = root.resolve(strict=True) if not policy["relativePath"] else validate_path_containment(policy["relativePath"], root, must_exist=True)
    if not resolved.is_dir(): raise ValueError("sync source must be a directory")
    return resolved


class SyncOperations:
    def __init__(self,service,store=None):self.service,self.store=service,store or SyncPolicyStore()

    def _resource(self, record):
        return Resource(
            kind="storage.sync",
            id=record["policyId"],
            scope="device" if record.get("sourceKind") == "shared-data" else "user",
            owner_id=record.get("ownerId"),
            owner_uid=record.get("ownerUid"),
            owner_uuid=record.get("ownerUuid"),
            assigned_uids=[record.get("assignedUid")] if record.get("assignedUid") is not None else [],
            assigned_uuid=record.get("assignedUuid")
        )

    def list(self,sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        result = []
        for item in self.store.list():
            decision = authorize(subject, "read", self._resource(item))
            if decision.is_allowed():
                result.append(shown(self.service.storage_accounts.store, item))
        return json.dumps(result)

    def get(self,policy_id,sender):
        record = self.store.get(str(policy_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "read", self._resource(record))
        if not decision.is_allowed():
            raise dbus.exceptions.DBusException("Sync policy not found.", name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps(shown(self.service.storage_accounts.store, record))

    def create(self,payload_json,sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            raw = json.loads(str(payload_json))
            raw.pop("ownerUid", None)
            raw.pop("ownerId", None)
            data=sync_policy_request(raw)
            account=use_account(self.service.storage_accounts.store, data["accountId"], subject)
            if data["sourceKind"]=="user-home": pwd.getpwuid(data["assignedUid"])
        except (ValueError,OSError,KeyError,json.JSONDecodeError,TypeError):
            raise dbus.exceptions.DBusException("Invalid Sync policy.",name="org.appmage.Root1.Error.InvalidArgument")
        if account.get("health") not in {"usable","degraded","validating"}:
            raise dbus.exceptions.DBusException("Storage account is not usable.",name="org.appmage.Root1.Error.OperationFailed")

        res = Resource(
            kind="storage.sync",
            id="new",
            scope="device" if data.get("sourceKind") == "shared-data" else "user",
            owner_uid=subject.uid,
            assigned_uids=[data.get("assignedUid")] if data.get("assignedUid") is not None else []
        )
        decision = authorize(subject, "create", res)
        enforce_authorization(self.service, sender, decision)

        record=self.store.create({**data, "ownerUid": subject.uid, "ownerId": f"user:{subject.uid}"}, subject.uid)
        if hasattr(self.service,"storage_scheduler"):self.service.storage_scheduler.policy_changed(record)
        self.service.log.event("info","storage.sync.created","Sync policy created.",policyId=record["policyId"],accountId=record["accountId"],actorUid=record["ownerUid"])
        return json.dumps(record)

    def create_batch(self,payload_json,sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            payload=json.loads(str(payload_json))
            if not isinstance(payload,list) or not payload or len(payload)>64:raise ValueError("invalid sync batch")
            items=[]
            for item in payload:
                item.pop("ownerUid", None)
                item.pop("ownerId", None)
                items.append(sync_policy_request(item))
            for data in items:
                account=use_account(self.service.storage_accounts.store, data["accountId"], subject)
                if account.get("health") not in {"usable","degraded","validating"}:raise ValueError("storage account unavailable")
                if data["sourceKind"]=="user-home":pwd.getpwuid(data["assignedUid"])
        except (ValueError,OSError,KeyError,json.JSONDecodeError,TypeError):
            raise dbus.exceptions.DBusException("Invalid Sync policy batch.",name="org.appmage.Root1.Error.InvalidArgument")

        for data in items:
            res = Resource(
                kind="storage.sync",
                id="batch_item",
                scope="device" if data.get("sourceKind") == "shared-data" else "user",
                owner_uid=subject.uid,
                assigned_uids=[data.get("assignedUid")] if data.get("assignedUid") is not None else []
            )
            decision = authorize(subject, "create", res)
            enforce_authorization(self.service, sender, decision)

        owner=subject.uid
        created=[]
        try:
            for data in items:
                created.append(self.store.create({**data, "ownerUid": owner, "ownerId": f"user:{owner}"}, owner))
        except Exception:
            for record in created:
                try:self.store.delete(record["policyId"])
                except Exception:pass
            raise
        if hasattr(self.service,"storage_scheduler"):
            for record in created:self.service.storage_scheduler.policy_changed(record)
        self.service.log.event("info","storage.sync.batch-created","Sync policy set created.",policyCount=len(created),actorUid=owner)
        return json.dumps(created)

    def _start(self,record,initialize=False):
        if not record["enabled"]:raise dbus.exceptions.DBusException("Sync policy is disabled.",name="org.appmage.Root1.Error.OperationFailed")
        if record.get("sourceKind")=="user-home" and not owner_identity.serves(record):raise dbus.exceptions.DBusException("The account of this sync was removed.",name="org.appmage.Root1.Error.OperationFailed")
        if not initialize and not record["sentinelEstablished"]:raise dbus.exceptions.DBusException("Sync policy requires explicit initialization.",name="org.appmage.Root1.Error.OperationFailed")
        active=[x for x in self.service.jobs.store.list() if x.get("metadata",{}).get("policyId")==record["policyId"] and x["state"] not in {"cancelled","succeeded","failed"}]
        if active:return active[0]
        job=self.service.jobs.start(kind="storage.sync.initialize" if initialize else "storage.sync.run",owner_uid=record["ownerUid"],title="Initialize Sync" if initialize else "Synchronize files",message="Sync queued.",metadata={"policyId":record["policyId"],"policyRevision":record["revision"]})
        self.store.update(record["policyId"],state="queued",reason="job-dispatched",lastJobId=job["jobId"])
        return job

    def initialize(self,policy_id,sender):
        record=self.store.get(str(policy_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        job=self._start(record,True)
        if hasattr(self.service,"storage_scheduler"):self.service.storage_scheduler.policy_changed(record)
        return json.dumps(self.service.jobs.public(job))

    def run(self,policy_id,sender):
        record=self.store.get(str(policy_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        return json.dumps(self.service.jobs.public(self._start(record,False)))

    def _active_jobs(self,policy_id):
        return [x for x in self.service.jobs.store.list()
                if x.get("metadata",{}).get("policyId")==policy_id and x["state"] not in {"cancelled","succeeded","failed"}]

    def _stop_active_jobs(self,policy_id,sender,wait=False):
        active=self._active_jobs(policy_id)
        for job in active:
            try:self.service.jobs.cancel(job["jobId"],sender)
            except Exception:pass
        if wait:
            for _ in range(40):
                if not self._active_jobs(policy_id):return True
                time.sleep(0.5)
            return False
        return not active

    def set_enabled(self,policy_id,enabled,sender):
        record=self.store.get(str(policy_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "update", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        # Disabling means "stop now": cancel any in-flight reconciliation so it
        # is not left churning after the user turned the policy off.
        if not enabled:self._stop_active_jobs(record["policyId"],sender)
        updated=self.store.update(record["policyId"],enabled=bool(enabled),state=record["state"] if enabled else "disabled",reason=record["reason"] if enabled else "administrator-disabled")
        if hasattr(self.service,"storage_scheduler"):self.service.storage_scheduler.policy_changed(updated)
        return json.dumps(updated)

    def remove(self,policy_id,sender):
        record=self.store.get(str(policy_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "delete", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        if not self._stop_active_jobs(record["policyId"],sender,wait=True):
            raise dbus.exceptions.DBusException("Sync is still stopping — try removing again in a moment.",name="org.appmage.Root1.Error.OperationFailed")
        self.store.delete(record["policyId"])
        if hasattr(self.service,"storage_scheduler"):self.service.storage_scheduler.policy_removed(record["policyId"])
        return json.dumps({"success":True,"policyId":record["policyId"]})
