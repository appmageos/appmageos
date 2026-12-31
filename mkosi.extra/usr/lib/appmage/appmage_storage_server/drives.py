"""Administrator-owned Cloud Drive desired state and reconciliation."""
import http.client, json, os, pathlib, pwd, shutil, subprocess, tempfile, threading, time, uuid
import dbus
from appmage_dbus_server import owner_identity, record_files
from .schemas import DRIVE_ID, drive_request
from . import drive_uploads

ROOT = pathlib.Path("/var/lib/appmage/storage")

def eligible_user_uids():
    return sorted({entry.pw_uid for entry in pwd.getpwall()
                   if 1000<=entry.pw_uid<60000 and entry.pw_shell not in {"/usr/bin/nologin","/usr/sbin/nologin","/bin/false"}})

def normalize_drive(record):
    """Read schema-v1 single-UID records as schema-v2 selected assignments."""
    result=dict(record)
    if "assignedUids" not in result:
        uid=int(result["assignedUid"]);result.update(assignmentMode="selected",assignedUids=[uid])
    result.pop("assignedUid",None)
    result["schemaVersion"]=2
    uids=eligible_user_uids() if result["assignmentMode"]=="all-users" else result["assignedUids"]
    result["mountPaths"]={str(uid):f"/run/appmage/cloud-drives/{uid}/{result['driveId']}" for uid in uids}
    result["mountPath"]=next(iter(result["mountPaths"].values()),None)
    return result


ERASING = threading.Lock()


class DriveStore:
    def __init__(self, root=ROOT): self.root, self.lock = pathlib.Path(root), threading.RLock()
    def _dir(self,create=True):
        path=self.root/"drives"
        if create:path.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(path,0o700)
        return path
    def _write(self, record):
        directory=self._dir(); fd,temp=tempfile.mkstemp(prefix=".drive.",dir=directory)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w") as out:
                fd=-1; json.dump(record,out,sort_keys=True,separators=(",",":")); out.write("\n"); out.flush(); os.fsync(out.fileno())
            dest = directory/f"{record['driveId']}.json"
            os.replace(temp,dest)
            try:
                dir_fd = os.open(str(directory), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try: os.fsync(dir_fd)
                finally: os.close(dir_fd)
            except OSError: pass
        finally:
            if fd >= 0: os.close(fd)
            pathlib.Path(temp).unlink(missing_ok=True)
    def create(self, data, owner_uid):
        now=int(time.time()*1000); drive_id=str(uuid.uuid4())
        record={**data,"schemaVersion":2,"driveId":drive_id,"ownerUid":owner_uid,"revision":1,
                "serviceState":"inactive","reason":"not-reconciled","createdAt":now,"updatedAt":now}
        owner_identity.stamp(record)
        with self.lock: self._write(record)
        return normalize_drive(record)
    def get(self, drive_id):
        if not isinstance(drive_id,str) or not DRIVE_ID.fullmatch(drive_id): raise ValueError("invalid drive identifier")
        path = self._dir(create=False)/f"{drive_id}.json"
        if not path.exists():raise dbus.exceptions.DBusException("Cloud Drive not found.",name="org.appmage.Root1.Error.InvalidArgument")
        record = record_files.read(path, "driveId", "invalid drive record", ("accountId",))
        try: return normalize_drive(record)
        except Exception as problem: raise ValueError("invalid drive record") from problem
    def list(self):
        result=[]
        for path in self._dir().glob("*.json"):
            if ".corrupt." in path.name: continue
            try: result.append(self.get(path.stem))
            except (OSError,ValueError,json.JSONDecodeError,dbus.exceptions.DBusException): pass
        return record_files.oldest_first(result)
    def update(self, drive_id, **changes):
        allowed={"enabled","serviceState","reason","assignmentMode","assignedUids"}
        if set(changes)-allowed: raise ValueError("unsupported drive field")
        with self.lock:
            record=self.get(drive_id); record.update(changes); record.pop("mountPaths",None);record.pop("mountPath",None);record["revision"]+=1; record["updatedAt"]=int(time.time()*1000); self._write(record); return normalize_drive(record)
    def delete(self, drive_id): self.get(drive_id); (self._dir()/f"{drive_id}.json").unlink()
    def references(self, account_id): return [item for item in self.list() if item["accountId"]==account_id]


from .accounts import use_account
from .store import shown
from appmage_dbus_server.auth import Subject, Resource, Context, authorize, enforce_authorization

class DriveOperations:
    def __init__(self, service, store=None): self.service, self.store, self._asking=service, store or DriveStore(), drive_uploads.OneAtATime()
    @staticmethod
    def public(record): return dict(record)
    @staticmethod
    def _uids(record):return eligible_user_uids() if record.get("assignmentMode")=="all-users" else record.get("assignedUids", [])

    def _resource(self, record):
        return Resource(
            kind="storage.drive",
            id=record["driveId"],
            scope=record.get("scope", "user"),
            owner_id=record.get("ownerId"),
            owner_uid=record.get("ownerUid"),
            owner_uuid=record.get("ownerUuid"),
            assigned_uids=self._uids(record),
            metadata={"assignmentMode": record.get("assignmentMode", "selected")}
        )

    def list(self, sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        result = []
        for item in self.store.list():
            decision = authorize(subject, "read", self._resource(item))
            if decision.is_allowed():
                result.append(self.public(shown(self.service.storage_accounts.store, item)))
        return json.dumps(result)

    def get(self, drive_id, sender):
        record = self.store.get(str(drive_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "read", self._resource(record))
        if not decision.is_allowed():
            raise dbus.exceptions.DBusException("Drive not found.", name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps(self.public(shown(self.service.storage_accounts.store, record)))

    def _systemctl(self, action, drive_id, uid):
        completed=subprocess.run(["/usr/bin/systemctl",*action.split(),f"appmage-storage-drive@{drive_id}:{uid}.service"],text=True,capture_output=True,timeout=90,check=False)
        if completed.returncode: raise dbus.exceptions.DBusException("Cloud Drive transition failed.",name="org.appmage.Root1.Error.OperationFailed")

    def _transition(self,action,record,uids=None):
        for uid in uids if uids is not None else self._uids(record):self._systemctl(action,record["driveId"],uid)

    def _stop_legacy(self,record):
        unit=f"appmage-storage-drive@{record['driveId']}.service"
        subprocess.run(["/usr/bin/systemctl","stop",unit],text=True,capture_output=True,timeout=90,check=False)
        subprocess.run(["/usr/bin/systemctl","reset-failed",unit],text=True,capture_output=True,timeout=90,check=False)

    def create(self, payload_json, sender):
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            raw = json.loads(str(payload_json))
            raw.pop("ownerUid", None)
            raw.pop("ownerId", None)
            data = drive_request(raw)
            for uid in data["assignedUids"]: pwd.getpwuid(uid)
            account = use_account(self.service.storage_accounts.store, data["accountId"], subject)
        except (ValueError, OSError, json.JSONDecodeError, TypeError):
            raise dbus.exceptions.DBusException("Invalid Cloud Drive configuration.", name="org.appmage.Root1.Error.InvalidArgument")
        if account.get("health") not in {"usable", "degraded", "validating"}:
            raise dbus.exceptions.DBusException("Storage account is not usable.", name="org.appmage.Root1.Error.OperationFailed")

        res = Resource(
            kind="storage.drive",
            id="new",
            scope=data.get("scope", "user"),
            owner_uid=subject.uid,
            assigned_uids=data.get("assignedUids", []),
            metadata={"assignmentMode": data.get("assignmentMode", "selected")}
        )
        decision = authorize(subject, "create", res)
        enforce_authorization(self.service, sender, decision)

        record = self.store.create({**data, "ownerUid": subject.uid, "ownerId": f"user:{subject.uid}"}, subject.uid)
        try:
            if record["enabled"]:
                self._transition("start", record)
                record = self.store.update(record["driveId"], serviceState="active", reason="started")
        except Exception:
            self.store.update(record["driveId"], serviceState="failed", reason="start-failed")
            raise
        self.service.log.event("info", "storage.drive.created", "Cloud Drive configured.", driveId=record["driveId"], accountId=record["accountId"], actorUid=record["ownerUid"])
        self.service.platform.refresh()
        return json.dumps(self.public(record))

    def set_enabled(self, drive_id, enabled, sender):
        record = self.store.get(str(drive_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "update", self._resource(record))
        enforce_authorization(self.service, sender, decision)

        self._transition("start" if enabled else "stop", record)
        updated = self.store.update(record["driveId"], enabled=bool(enabled), serviceState="active" if enabled else "inactive", reason="started" if enabled else "stopped")
        self.service.platform.refresh()
        return json.dumps(self.public(updated))

    def refresh(self, drive_id, sender):
        record = self.store.get(str(drive_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "use", self._resource(record))
        if not decision.is_allowed():
            raise dbus.exceptions.DBusException("Drive not found.", name="org.appmage.Root1.Error.InvalidArgument")
        if not record.get("enabled") or record.get("serviceState") != "active":
            raise dbus.exceptions.DBusException("Cloud Drive is not active.", name="org.appmage.Root1.Error.OperationFailed")
        
        targets = [subject.uid] if subject.uid in self._uids(record) else self._uids(record)
        self._transition("kill --kill-who=main --signal=HUP", record, targets)
        paths = {str(item): record["mountPaths"][str(item)] for item in targets if str(item) in record.get("mountPaths", {})}
        return json.dumps({"success": True, "driveId": record["driveId"], "mountPaths": paths, "mountPath": next(iter(paths.values()), None)})

    def uploads(self, drive_id, items_json, sender):
        """What of these items the caller's own mount still has to upload. The answer comes from the network, so the
        checks are made here and the returned function asks (on a worker thread)."""
        record = self.store.get(str(drive_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        if not authorize(subject, "use", self._resource(record)).is_allowed() or subject.uid not in self._uids(record):
            raise dbus.exceptions.DBusException("Drive not found.", name="org.appmage.Root1.Error.InvalidArgument")
        try: items = drive_uploads.item_names(items_json)
        except (ValueError, TypeError): raise dbus.exceptions.DBusException("Invalid items.", name="org.appmage.Root1.Error.InvalidArgument")
        key = (record["driveId"], subject.uid)
        def ask():
            try: return json.dumps(self._asking.run(key, lambda: drive_uploads.uploads(drive_uploads.socket_path(*key), items)))
            except drive_uploads.Busy: raise dbus.exceptions.DBusException("Cloud Drive is being asked already.", name="org.appmage.Root1.Error.Busy")
            except (OSError, ValueError, http.client.HTTPException): raise dbus.exceptions.DBusException("Cloud Drive did not answer.", name="org.appmage.Root1.Error.OperationFailed")
        return ask

    def set_assignments(self, drive_id, payload_json, sender):
        record = self.store.get(str(drive_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            payload = json.loads(str(payload_json))
            normalized = drive_request({"label": record["label"], "accountId": record["accountId"], "cacheMode": record["cacheMode"], "enabled": record["enabled"], **payload})
            for uid in normalized["assignedUids"]: pwd.getpwuid(uid)
        except (ValueError, OSError, json.JSONDecodeError, TypeError):
            raise dbus.exceptions.DBusException("Invalid Cloud Drive assignment.", name="org.appmage.Root1.Error.InvalidArgument")

        res = Resource(
            kind="storage.drive",
            id=drive_id,
            scope=record.get("scope", "user"),
            owner_uid=record.get("ownerUid"),
            owner_uuid=record.get("ownerUuid"),
            assigned_uids=normalized.get("assignedUids", []),
            metadata={"assignmentMode": normalized.get("assignmentMode", "selected")}
        )
        decision = authorize(subject, "assign", res)
        enforce_authorization(self.service, sender, decision)

        old = set(self._uids(record))
        new = set(eligible_user_uids() if normalized["assignmentMode"] == "all-users" else normalized["assignedUids"])
        self._none_waiting(record["driveId"], sorted(old - new))
        if record["enabled"]:
            self._transition("stop", record, sorted(old - new))
        updated = self.store.update(drive_id, assignmentMode=normalized["assignmentMode"], assignedUids=normalized["assignedUids"])
        if updated["enabled"]:
            self._transition("start", updated, sorted(new - old))
        return json.dumps(self.public(updated))

    def _none_waiting(self, drive_id, uids=("*",)):
        files = sum(drive_uploads.waiting_files(self.store.root, drive_id, uid) for uid in uids)
        if files:
            raise dbus.exceptions.DBusException(f"{files} files are still waiting to be uploaded.", name="org.appmage.Root1.Error.UploadsWaiting")

    def waiting(self, query_json, sender):
        """How many files would be lost with a drive, or with an account of this computer: a number, never names."""
        subject = Subject(self.service.sender_uid(sender), sender)
        try:
            query = json.loads(str(query_json))
            if set(query) == {"driveId"} and DRIVE_ID.fullmatch(str(query["driveId"])): drive_id, uid = str(query["driveId"]), "*"
            elif set(query) == {"uid"} and type(query["uid"]) is int and query["uid"] > 0: drive_id, uid = "*", query["uid"]
            else: raise ValueError("unknown query")
        except (ValueError, TypeError):
            raise dbus.exceptions.DBusException("Invalid query.", name="org.appmage.Root1.Error.InvalidArgument")
        if uid == "*":
            if not authorize(subject, "read", self._resource(self.store.get(drive_id))).is_allowed():
                raise dbus.exceptions.DBusException("Drive not found.", name="org.appmage.Root1.Error.InvalidArgument")
        elif uid != subject.uid and not self.service.is_administrator(subject.uid):
            raise dbus.exceptions.DBusException("Only an administrator can ask about another account.", name="org.appmage.Root1.Error.NotAuthorized")
        # Only drives that are still there: what is left of a removed one is given up already.
        drives = [drive_id] if uid == "*" else [record["driveId"] for record in self.store.list()]
        def count():
            try: return json.dumps(self._asking.run(("waiting", subject.uid), lambda: {"files": sum(drive_uploads.waiting_files(self.store.root, drive, uid) for drive in drives)}))
            except drive_uploads.Busy: raise dbus.exceptions.DBusException("The files are being counted already.", name="org.appmage.Root1.Error.Busy")
        return count

    def remove(self, drive_id, sender, anyway=False):
        """`anyway`: files that wait for their upload are lost. Without it the drive stays while there are any."""
        record = self.store.get(str(drive_id))
        subject = Subject(self.service.sender_uid(sender), sender)
        decision = authorize(subject, "delete", self._resource(record))
        enforce_authorization(self.service, sender, decision)

        if anyway: self.service.require_session_agent(sender)  # the desktop asked the person; no other program decides this
        else: self._none_waiting(record["driveId"])
        self._stop_legacy(record)
        self._transition("stop", record)
        try:
            if not anyway: self._none_waiting(record["driveId"])  # written while it was stopping
        except dbus.exceptions.DBusException:
            if record["enabled"]: self._transition("start", record)
            raise
        self.store.delete(record["driveId"])
        self._forget_cache(record["driveId"])
        self.service.log.event("info", "storage.drive.removed", "Cloud Drive removed.", driveId=record["driveId"], actorUid=subject.uid)
        self.service.platform.refresh()
        return json.dumps({"success": True, "driveId": record["driveId"]})
    def _forget_cache(self, drive_id):
        """The copies on this computer go with the drive. Setting them aside first marks them, so a start that finds some goes on."""
        root = pathlib.Path(self.store.root); aside = root/"vfs-removed"
        try:
            aside.mkdir(mode=0o700, exist_ok=True)
            os.rename(root/"vfs"/drive_id, aside/drive_id)
        except FileNotFoundError: return
        except OSError as error: self._cache_left(error); return
        self._erase_removed()
    def _cache_left(self, error):
        self.service.log.event("warning", "storage.drive.cache-left", "The cache of a removed Cloud Drive stays on the disk.", error=type(error).__name__)
    def _erase_removed(self):
        """They can be many files, so this never holds up an answer or the start."""
        aside = pathlib.Path(self.store.root)/"vfs-removed"
        def erase():
            with ERASING:
                for cache in list(aside.iterdir()) if aside.is_dir() else []:
                    try: shutil.rmtree(cache)
                    except OSError as error: self._cache_left(error)
        threading.Thread(target=erase, name="drive-cache", daemon=True).start()
    def reconcile_all(self):
        self._erase_removed()
        for record in self.store.list():
            if not record.get("enabled"): continue
            try:self._stop_legacy(record);self._transition("start",record); self.store.update(record["driveId"],serviceState="active",reason="reconciled")
            except Exception: self.store.update(record["driveId"],serviceState="failed",reason="reconcile-failed")
        return False
