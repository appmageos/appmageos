"""Homed-aware User Home Sync layered on managed general Sync policies."""
import json,os,pathlib,pwd,tempfile,threading,time,uuid
import dbus
from appmage_dbus_server import owner_identity
from .schemas import DRIVE_ID,HOME_SYNC_CLASSES,home_sync_request
from .sync import SyncPolicyStore,home_is_active

ROOT=pathlib.Path("/var/lib/appmage/storage")
class HomeSyncStore:
    def __init__(self,root=ROOT):self.root,self.lock=pathlib.Path(root),threading.RLock()
    def _dir(self,create=True):
        path=self.root/"home-sync"
        if create:path.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(path,0o700)
        return path
    def _write(self,record):
        directory=self._dir();fd,temp=tempfile.mkstemp(prefix=".home-sync.",dir=directory)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w") as out:fd=-1;json.dump(record,out,sort_keys=True,separators=(",",":"));out.write("\n");out.flush();os.fsync(out.fileno())
            dest = directory/f"{record['homeSyncId']}.json"
            os.replace(temp,dest)
            try:
                dir_fd = os.open(str(directory), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try: os.fsync(dir_fd)
                finally: os.close(dir_fd)
            except OSError: pass
        finally:
            if fd>=0:os.close(fd)
            pathlib.Path(temp).unlink(missing_ok=True)
    def create(self,data,owner_uid,policy_ids):
        now=int(time.time()*1000);record={**data,"schemaVersion":1,"homeSyncId":str(uuid.uuid4()),"ownerUid":owner_uid,"revision":1,"generation":1,"managedPolicyIds":policy_ids,"state":"needs-initialization","reason":"managed-policies-created","createdAt":now,"updatedAt":now}
        owner_identity.stamp_assigned(owner_identity.stamp(record))
        with self.lock:self._write(record)
        return record
    def get(self,identifier):
        if not isinstance(identifier,str) or not DRIVE_ID.fullmatch(identifier):raise ValueError("invalid Home Sync identifier")
        path = self._dir(create=False)/f"{identifier}.json"
        if not path.exists():raise dbus.exceptions.DBusException("User Home Sync profile not found.",name="org.appmage.Root1.Error.InvalidArgument")
        try:
            record=json.loads(path.read_text())
        except Exception:
            try:
                corrupt_path = path.with_name(f"{path.name}.corrupt.{int(time.time()*1000)}")
                path.rename(corrupt_path)
            except OSError: pass
            raise ValueError("invalid Home Sync record")
        if record.get("homeSyncId")!=identifier:raise ValueError("invalid Home Sync record")
        return record
    def list(self):
        result=[]
        for path in self._dir().glob("*.json"):
            if ".corrupt." in path.name: continue
            try:result.append(self.get(path.stem))
            except (OSError,ValueError,json.JSONDecodeError,dbus.exceptions.DBusException):pass
        return sorted(result,key=lambda x:x["createdAt"])
    def update(self,identifier,**changes):
        if set(changes)-{"enabled","state","reason","lastRunAt"}:raise ValueError("unsupported Home Sync field")
        with self.lock:
            record=self.get(identifier);record.update(changes);record["generation"]+=1;record["updatedAt"]=int(time.time()*1000);self._write(record);return record
    def delete(self,identifier):self.get(identifier);(self._dir()/f"{identifier}.json").unlink()

from .accounts import use_account
from appmage_dbus_server.auth import Subject, Resource, Context, authorize, enforce_authorization

class HomeSyncOperations:
    def __init__(self,service,store=None,policies=None):self.service,self.store,self.policies=service,store or HomeSyncStore(),policies or SyncPolicyStore()

    def _resource(self, record):
        return Resource(
            kind="storage.home-sync",
            id=record["homeSyncId"],
            scope="user",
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
                result.append(item)
        return json.dumps(result)

    def get(self,identifier,sender):
        record = self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "read", self._resource(record))
        if not decision.is_allowed():
            raise dbus.exceptions.DBusException("Home Sync not found.", name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps(record)

    def _active(self,record):return owner_identity.serves(record) and home_is_active(record["assignedUid"],self.service.bus)

    def create(self,payload_json,sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            raw = json.loads(str(payload_json))
            raw.pop("ownerUid", None)
            raw.pop("ownerId", None)
            data=home_sync_request(raw)
            pwd.getpwuid(data["assignedUid"])
            account=use_account(self.service.storage_accounts.store, data["accountId"], subject)
        except (ValueError,OSError,KeyError,json.JSONDecodeError,TypeError):
            raise dbus.exceptions.DBusException("Invalid Home Sync configuration.",name="org.appmage.Root1.Error.InvalidArgument")
        if account.get("health") not in {"usable","degraded","validating"}:
            raise dbus.exceptions.DBusException("Storage account is not usable.",name="org.appmage.Root1.Error.OperationFailed")
        if any(x["assignedUid"]==data["assignedUid"] and owner_identity.serves(x) for x in self.store.list()):
            raise dbus.exceptions.DBusException("Home Sync is already configured for this user.",name="org.appmage.Root1.Error.OperationFailed")

        res = Resource(
            kind="storage.home-sync",
            id="new",
            scope="user",
            owner_uid=subject.uid,
            assigned_uids=[data.get("assignedUid")] if data.get("assignedUid") is not None else []
        )
        decision = authorize(subject, "create", res)
        enforce_authorization(self.service, sender, decision)

        owner=subject.uid
        policy_ids=[]
        try:
            for class_id in data["classes"]:
                policy=self.policies.create({
                    "label":f"Home Sync: {HOME_SYNC_CLASSES[class_id]}",
                    "accountId":data["accountId"],
                    "sourceKind":"user-home",
                    "assignedUid":data["assignedUid"],
                    "relativePath":HOME_SYNC_CLASSES[class_id],
                    "remotePrefix":f"{data['remotePrefix']}/{class_id}",
                    "mode":"two-way",
                    "deleteLimit":data["deleteLimit"],
                    "ignoreRules":data["ignoreRules"],
                    "enabled":data["enabled"],
                    "ownerUid": owner,
                    "ownerId": f"user:{owner}"
                },owner)
                policy_ids.append(policy["policyId"])
            record=self.store.create({**data, "ownerUid": owner, "ownerId": f"user:{owner}"},owner,policy_ids)
        except Exception:
            for policy_id in policy_ids:
                try:self.policies.delete(policy_id)
                except Exception:pass
            raise
        self.service.log.event("info","storage.home-sync.created","User Home Sync configured.",homeSyncId=record["homeSyncId"],assignedUid=record["assignedUid"],actorUid=owner)
        return json.dumps(record)

    def _start_all(self,record,sender,initialize):
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "run", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        if not self._active(record):raise dbus.exceptions.DBusException("The homed volume is not active.",name="org.appmage.Root1.Error.OperationFailed")
        jobs=[]
        for policy_id in record["managedPolicyIds"]:
            policy=self.policies.get(policy_id)
            jobs.append(self.service.storage_sync._start(policy,initialize))
        self.store.update(record["homeSyncId"],state="queued",reason="managed-jobs-dispatched")
        return json.dumps([self.service.jobs.public(x) for x in jobs])

    def initialize(self,identifier,sender):
        record = self.store.get(str(identifier))
        return self._start_all(record,sender,True)

    def run(self,identifier,sender):
        record = self.store.get(str(identifier))
        return self._start_all(record,sender,False)

    def set_enabled(self,identifier,enabled,sender):
        record = self.store.get(str(identifier))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "update", self._resource(record))
        enforce_authorization(self.service, sender, decision)
        for policy_id in record["managedPolicyIds"]:
            self.policies.update(policy_id,enabled=bool(enabled),state="idle" if enabled else "disabled",reason="administrator-enabled" if enabled else "administrator-disabled")
        return json.dumps(self.store.update(identifier,enabled=bool(enabled),state="idle" if enabled else "disabled",reason="administrator-enabled" if enabled else "administrator-disabled"))
