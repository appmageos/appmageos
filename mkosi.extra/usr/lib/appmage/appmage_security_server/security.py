"""Typed endpoint-security events and restore-ingress dispatch."""
from __future__ import annotations
import json,os,pathlib,shutil,tempfile,threading,time,uuid
import dbus
from contextlib import ExitStack, contextmanager
from appmage_dbus_server.jobs import valid_job_id
from appmage_dbus_server import owner_identity

ROOT=pathlib.Path("/var/lib/appmage/security")
RESTORES=pathlib.Path("/var/lib/appmage/storage/restores")
QUARANTINE=ROOT/"quarantine"

def restore_quarantine(restores):
    # Separate systemd writable mounts and Btrfs subvolumes cannot exchange
    # directories by rename. Keep staged restores under the same root.
    return restores / ".quarantine"

class SecurityEventStore:
    def __init__(self,root=ROOT):self.root=pathlib.Path(root);self.lock=threading.RLock()
    def directory(self):
        path=self.root/"events";path.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(path,0o700);return path
    def write(self,record):
        directory=self.directory();fd,name=tempfile.mkstemp(prefix=".event.",dir=directory)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w",encoding="utf-8") as output:fd=-1;json.dump(record,output,separators=(",",":"),sort_keys=True);output.write("\n");output.flush();os.fsync(output.fileno())
            os.replace(name,directory/f"{record['eventId']}.json")
        finally:
            if fd>=0:os.close(fd)
            pathlib.Path(name).unlink(missing_ok=True)
    def create(self,**fields):
        now=int(time.time()*1000);record={"schemaVersion":1,"eventId":str(uuid.uuid4()),"generation":1,"createdAt":now,"updatedAt":now,**fields}
        owner_identity.stamp(record)
        with self.lock:self.write(record)
        return record
    def update(self,identifier,**changes):
        allowed={"state","decision","quarantineId"}
        if set(changes)-allowed:raise ValueError("unsupported security event field")
        with self.lock:
            record=self.get(identifier);record.update(changes);record["generation"]+=1;record["updatedAt"]=int(time.time()*1000);self.write(record);return record
    def get(self,identifier):
        if not valid_job_id(str(identifier)):raise ValueError("invalid security event identifier")
        record=json.loads((self.directory()/f"{identifier}.json").read_text())
        if record.get("eventId")!=identifier:raise ValueError("invalid security event")
        return record
    def delete(self, identifier):
        if not valid_job_id(str(identifier)): raise ValueError("invalid security event identifier")
        with self.lock:
            try:
                event = self.get(identifier)
                quarantine_id = event.get("quarantineId")
                if quarantine_id and valid_job_id(str(quarantine_id)):
                    qpath = QUARANTINE / str(quarantine_id)
                    if qpath.exists():
                        if qpath.is_dir() and not qpath.is_symlink():
                            shutil.rmtree(qpath)
                        elif not qpath.is_symlink():
                            qpath.unlink()
            except Exception: pass
            event_path = self.directory() / f"{identifier}.json"
            if event_path.exists():
                event_path.unlink()
            return {"success": True, "eventId": identifier}

    def list(self,owner_uid):
        result=[];account=owner_identity.resolve(owner_uid)
        for path in self.directory().glob("*.json"):
            try:
                event=self.get(path.stem)
                if owner_identity.owns(event,owner_uid,account,resolved=True):result.append(event)
            except Exception:pass
        return sorted(result,key=lambda item:(item["createdAt"],item["eventId"]),reverse=True)[:1000]

class SecurityOperations:
    def __init__(self,service,store=None):self.service=service;self.store=store or SecurityEventStore()
    def list(self,sender):return json.dumps(self.store.list(self.service.sender_uid(sender)),separators=(",",":"))
    def get(self,identifier,sender):
        try:event=self.store.get(str(identifier))
        except Exception:raise dbus.exceptions.DBusException("Security event not found.",name="org.appmage.Root1.Error.InvalidArgument")
        uid=self.service.sender_uid(sender)
        if uid!=0 and not owner_identity.owns(event,uid):raise dbus.exceptions.DBusException("Security event not found.",name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps(event,separators=(",",":"))
    def _event_for_action(self, identifier, sender, action):
        try:
            event = self.store.get(str(identifier))
        except Exception:
            raise dbus.exceptions.DBusException("Security event not found.", name="org.appmage.Root1.Error.InvalidArgument")
        uid = self.service.sender_uid(sender)
        if uid != 0 and not owner_identity.owns(event, uid):
            self.service.authorize(sender, "org.appmage.security.manage", session_agent=True)
        if event.get("origin") == "backup-restore" and event.get("quarantineId"):
            # The Settings buttons and the original prompt must change the
            # same restore, event and interaction under the same authority.
            interactions = self.service.interactions
            request = interactions.store.get(event["interactionId"])
            if (request["origin"] != "security" or request["requiredAuthority"] != "administrator"
                    or request["parameters"].get("eventId") != event["eventId"] or uid != event["ownerUid"]):
                raise dbus.exceptions.DBusException("Invalid restore decision.", name="org.appmage.Root1.Error.InvalidArgument")
            if request["state"] == "pending":
                interactions.respond(request["requestId"], request["generation"], action, sender)
            elif (request["state"] == "resolved" and request["resolution"]["action"] == "keep-blocked"
                  and event.get("decision") == "keep-blocked"):
                self.service.authorize(sender, "org.appmage.storage.manage", session_agent=True)
                self.apply_interaction(request, action, uid)
            else:
                raise dbus.exceptions.DBusException("Restore decision is stale.", name="org.appmage.Root1.Error.InvalidArgument")
            return None
        return event

    def delete(self,identifier,sender):
        if self._event_for_action(identifier, sender, "delete") is None:
            return json.dumps({"success": True, "eventId": str(identifier), "state": "deleted"})
        res=self.store.delete(str(identifier))
        return json.dumps(res,separators=(",",":"))
    def release(self,identifier,sender):
        event = self._event_for_action(identifier, sender, "ignore-once")
        if event is None:
            return json.dumps({"success": True, "eventId": str(identifier), "state": "allowed-once"})
        quarantine_id=event.get("quarantineId")
        orig_path=event.get("path")
        if quarantine_id and orig_path:
            qpath=QUARANTINE/str(quarantine_id)
            dest=pathlib.Path(orig_path)
            if qpath.exists() and not qpath.is_symlink():
                dest.parent.mkdir(parents=True,exist_ok=True)
                shutil.move(str(qpath),str(dest))
        self.store.update(str(identifier),state="released",decision="ignore-once",quarantineId=None)
        return json.dumps({"success":True,"eventId":identifier,"state":"released"},separators=(",",":"))
    def config_get(self,sender):
        cfg_path=ROOT/"ingress-config.json"
        try:
            if cfg_path.is_file():
                return cfg_path.read_text(encoding="utf-8")
        except Exception:pass
        return json.dumps({"enabled":True,"downloads":True,"removable":True,"cloudSync":True,"appCenter":True,"backupRestores":True},separators=(",",":"))
    def config_set(self,payload_json,sender):
        self.service.authorize(sender,"org.appmage.security.manage",session_agent=True)
        try:data=json.loads(str(payload_json))
        except Exception as e:raise dbus.exceptions.DBusException(f"Invalid payload: {e}",name="org.appmage.Root1.Error.InvalidArgument")
        ROOT.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(ROOT,0o700)
        cfg_path=ROOT/"ingress-config.json"
        fd,name=tempfile.mkstemp(prefix=".ingress.",dir=ROOT)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w",encoding="utf-8") as output:
                fd=-1;json.dump(data,output,separators=(",",":"),sort_keys=True);output.write("\n");output.flush();os.fsync(output.fileno())
            os.replace(name,cfg_path)
        finally:
            if fd>=0:os.close(fd)
            pathlib.Path(name).unlink(missing_ok=True)
        return json.dumps(data,separators=(",",":"))
    def scan_restore(self,restore_id,sender):
        identifier=str(restore_id)
        if not valid_job_id(identifier):raise dbus.exceptions.DBusException("Invalid restore identifier.",name="org.appmage.Root1.Error.InvalidArgument")
        restore=self.service.jobs.store.get(identifier);uid=self.service.sender_uid(sender)
        if (uid!=0 and not owner_identity.owns(restore,uid)) or restore["kind"]!="storage.backup.restore-stage" or restore["state"]!="succeeded" or restore.get("metadata",{}).get("securityState")!="pending-scan":raise dbus.exceptions.DBusException("Restore is not awaiting a scan.",name="org.appmage.Root1.Error.InvalidArgument")
        self.service.authorize(sender,"org.appmage.storage.manage",session_agent=True)
        with self._restore_access(restore):
            return self._start_scan(identifier, restore["ownerUid"])

    def _start_scan(self, identifier, owner_uid):
        if not pathlib.Path("/run/clamav/clamd.ctl").is_socket():
            # Bootstrap is asynchronous: a fresh/live image may not have its
            # mutable signature database yet. The scan job records `blocked`
            # until platform capability reconciliation observes readiness.
            self.service.run_command(["systemctl","start","--no-block","appmage-security-signatures.service"],timeout=15)
        active=[job for job in self.service.jobs.store.list() if job.get("metadata",{}).get("restoreId")==identifier and job["state"] not in {"cancelled","succeeded","failed"}]
        if active:return json.dumps(self.service.jobs.public(active[0]))
        job=self.service.jobs.start(kind="security.scan-restore",owner_uid=owner_uid,title="Scan restored data",message="Security scan queued.",metadata={"restoreId":identifier})
        return json.dumps(self.service.jobs.public(job))
    def signatures_refresh(self,sender):
        self.service.authorize(sender,"org.appmage.security.manage",session_agent=True)
        self.service.run_command(["systemctl","start","appmage-security-signatures.service"],timeout=120)
        return json.dumps({"success":True})
    def apply_interaction(self,request,action,responder_uid):
        """Apply a typed malware decision before resolving its prompt.

        Paths and relationships are re-derived from root-owned records. Each
        action is idempotent, so a crash before the prompt commit remains
        safely retryable.
        """
        if request.get("origin")!="security" or action not in {"delete","keep-blocked","ignore-once"}:return
        event_id=str(request.get("parameters",{}).get("eventId",""));event=self.store.get(event_id)
        if event.get("interactionId")!=request.get("requestId") or event.get("ownerUid")!=int(responder_uid) or event.get("verdict")!="malicious":raise dbus.exceptions.DBusException("Security interaction relationship is invalid.",name="org.appmage.Root1.Error.OperationFailed")
        restore_id=str(event.get("objectId",""));restore=self.service.jobs.store.get(restore_id);metadata=dict(restore.get("metadata",{}))
        if restore.get("ownerUid") != int(responder_uid) or restore.get("kind") != "storage.backup.restore-stage":
            raise dbus.exceptions.DBusException("Restore owner mismatch.", name="org.appmage.Root1.Error.OperationFailed")
        with self._restore_access(restore):
            self._decide_restore(restore_id, metadata, event_id, event, action)

    @staticmethod
    @contextmanager
    def _restore_access(restore):
        from appmage_storage_server.backup import pinned_restore
        with ExitStack() as locks:
            try:
                locks.enter_context(pinned_restore(restore))
            except (ValueError, RuntimeError, OSError, dbus.exceptions.DBusException) as exc:
                raise dbus.exceptions.DBusException("Restore account is unavailable.",
                                                    name="org.appmage.Root1.Error.OperationFailed") from exc
            yield

    def _decide_restore(self, restore_id, metadata, event_id, event, action):
        if event.get("decision")==action and metadata.get("securityDecision")==action:return
        quarantine_id=str(event.get("quarantineId") or metadata.get("quarantineId") or "")
        if metadata.get("securityEventId")!=event_id or metadata.get("quarantineId")!=quarantine_id or not valid_job_id(quarantine_id):raise dbus.exceptions.DBusException("Quarantined restore relationship is invalid.",name="org.appmage.Root1.Error.OperationFailed")
        directory = restore_quarantine(RESTORES) if event.get("stagedQuarantine") is True else QUARANTINE
        target=RESTORES/restore_id
        source=directory/quarantine_id;decided=int(time.time()*1000)
        if action=="delete":
            if source.exists():
                if source.is_symlink() or not source.is_dir():raise dbus.exceptions.DBusException("Quarantine object is invalid.",name="org.appmage.Root1.Error.OperationFailed")
                shutil.rmtree(source)
            metadata.update(securityState="deleted",securityDecision="delete",securityDecidedAt=decided);metadata.pop("quarantineId",None)
            self.service.jobs.store.update(restore_id,metadata=metadata);self.store.update(event_id,state="deleted",decision="delete",quarantineId=None)
        elif action=="ignore-once":
            if not (target.exists() and not source.exists()):
                if target.exists() or source.is_symlink() or not source.is_dir():raise dbus.exceptions.DBusException("Quarantined restore cannot be released.",name="org.appmage.Root1.Error.OperationFailed")
                target.parent.mkdir(parents=True,exist_ok=True,mode=0o700);os.replace(source,target)
            metadata.update(securityState="allowed-once",securityDecision="ignore-once",securityDecidedAt=decided);metadata.pop("quarantineId",None)
            self.service.jobs.store.update(restore_id,metadata=metadata);self.store.update(event_id,state="closed",decision="ignore-once",quarantineId=None)
        else:
            metadata.update(securityState="quarantined",securityDecision="keep-blocked",securityDecidedAt=decided)
            self.service.jobs.store.update(restore_id,metadata=metadata);self.store.update(event_id,state="quarantined",decision="keep-blocked")
