"""Durable, typed human-decision requests for privileged backend owners."""
from __future__ import annotations
import json,os,pathlib,tempfile,threading,time,uuid
import dbus

from . import owner_identity

ROOT=pathlib.Path("/var/lib/appmage/storage/interactions")
SAFE_ACTIONS={"quarantine","delete","keep-blocked","ignore-once","cancel","confirm","retry","reauthenticate"}
STATES={"pending","resolved","expired"}

def _uuid(value):
    try:return str(uuid.UUID(str(value)))==str(value)
    except (ValueError,TypeError,AttributeError):return False

class InteractionStore:
    def __init__(self,root=ROOT):self.root=pathlib.Path(root);self._lock=threading.RLock()
    def ensure(self):self.root.mkdir(parents=True,exist_ok=True,mode=0o700);os.chmod(self.root,0o700)
    def path(self,identifier):
        if not _uuid(identifier):raise ValueError("invalid interaction identifier")
        return self.root/f"{identifier}.json"
    def write(self,record):
        self.ensure();fd,name=tempfile.mkstemp(prefix=f".{record['requestId']}.",dir=self.root)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,"w",encoding="utf-8") as output:fd=-1;json.dump(record,output,separators=(",",":"),sort_keys=True);output.write("\n");output.flush();os.fsync(output.fileno())
            os.replace(name,self.path(record["requestId"]))
        finally:
            if fd>=0:os.close(fd)
            pathlib.Path(name).unlink(missing_ok=True)
    def create(self,*,origin,owner_uid,severity,message_token,actions,default_action="keep-blocked",required_authority="user",related_job_id=None,parameters=None):
        if origin not in {"security","storage","disk","firewall","sync"} or severity not in {"info","warning","critical"}:raise ValueError("invalid interaction classification")
        if not isinstance(actions,list) or not actions or len(actions)>8 or len(set(actions))!=len(actions) or any(action not in SAFE_ACTIONS for action in actions):raise ValueError("invalid interaction actions")
        if default_action not in actions or required_authority not in {"user","administrator"}:raise ValueError("invalid interaction policy")
        if not isinstance(message_token,str) or not message_token.startswith("appmage.") or len(message_token)>160:raise ValueError("invalid interaction message")
        if related_job_id is not None and not _uuid(related_job_id):raise ValueError("invalid related job")
        now=int(time.time()*1000);identifier=str(uuid.uuid4())
        record={"schemaVersion":1,"requestId":identifier,"origin":origin,"ownerUid":int(owner_uid),"severity":severity,"presentation":"decision",
            "messageToken":message_token,"parameters":dict(parameters or {}),"actions":actions,"defaultAction":default_action,"requiredAuthority":required_authority,
            "relatedJobId":related_job_id,"state":"pending","resolution":None,"generation":1,"createdAt":now,"updatedAt":now}
        owner_identity.stamp(record)
        encoded=json.dumps(record)
        if len(encoded)>16*1024:raise ValueError("interaction is too large")
        with self._lock:self.write(record)
        return record
    def get(self,identifier):
        try:record=json.loads(self.path(identifier).read_text())
        except (FileNotFoundError,ValueError,json.JSONDecodeError):raise dbus.exceptions.DBusException("Interaction not found.",name="org.appmage.Root1.Error.InvalidArgument")
        if record.get("requestId")!=identifier or record.get("state") not in STATES:raise dbus.exceptions.DBusException("Interaction record is invalid.",name="org.appmage.Root1.Error.OperationFailed")
        return record
    def list(self,owner_uid):
        self.ensure();result=[]
        # A reused UID must not see or answer the previous account's decisions.
        account=owner_identity.resolve(owner_uid)
        for path in self.root.glob("*.json"):
            try:
                item=self.get(path.stem)
                if owner_identity.owns(item,owner_uid,account,resolved=True) and item["state"]=="pending":result.append(item)
            except Exception:pass
        return sorted(result,key=lambda item:(item["createdAt"],item["requestId"]),reverse=True)[:1000]
    def resolve(self,identifier,generation,action,responder_uid,before_resolve=None):
        with self._lock:
            record=self.get(identifier)
            if record["state"]!="pending" or record["generation"]!=int(generation):raise dbus.exceptions.DBusException("Interaction response is stale.",name="org.appmage.Root1.Error.InvalidArgument")
            if action not in record["actions"]:raise dbus.exceptions.DBusException("Interaction action is not permitted.",name="org.appmage.Root1.Error.InvalidArgument")
            # The effect must run only after preconditions, under the same lock
            # as resolution. A thrown effect leaves the decision pending.
            if before_resolve is not None:before_resolve(record)
            now=int(time.time()*1000);record.update(state="resolved",resolution={"action":action,"responderUid":int(responder_uid),"resolvedAt":now},generation=record["generation"]+1,updatedAt=now);self.write(record);return record

class InteractionOperations:
    def __init__(self,service,store=None):self.service=service;self.store=store or InteractionStore()
    def list(self,sender):return json.dumps(self.store.list(self.service.sender_uid(sender)),separators=(",",":"))
    def get(self,identifier,sender):
        record=self.store.get(str(identifier));uid=self.service.sender_uid(sender)
        if uid!=0 and not owner_identity.owns(record,uid):raise dbus.exceptions.DBusException("Interaction not found.",name="org.appmage.Root1.Error.InvalidArgument")
        return json.dumps(record,separators=(",",":"))
    def respond(self,identifier,generation,action,sender):
        record=self.store.get(str(identifier));uid=self.service.sender_uid(sender)
        account=owner_identity.resolve(uid)
        if not owner_identity.owns(record,uid,account,resolved=True):raise dbus.exceptions.DBusException("Interaction not found.",name="org.appmage.Root1.Error.InvalidArgument")
        policy="org.appmage.storage.manage" if record["requiredAuthority"]=="administrator" else "org.appmage.interactions.respond"
        self.service.authorize(sender,policy,session_agent=True)
        def apply(current):
            if not owner_identity.owns(current,uid,account,resolved=True):raise dbus.exceptions.DBusException("Interaction not found.",name="org.appmage.Root1.Error.InvalidArgument")
            current_policy="org.appmage.storage.manage" if current["requiredAuthority"]=="administrator" else "org.appmage.interactions.respond"
            if current_policy!=policy:raise dbus.exceptions.DBusException("Interaction authorization is stale.",name="org.appmage.Root1.Error.InvalidArgument")
            if current.get("origin")=="security":self.service.security.apply_interaction(current,str(action),uid)
        result=self.store.resolve(str(identifier),int(generation),str(action),uid,before_resolve=apply)
        self.service.InteractionChanged(json.dumps(result,separators=(",",":")))
        return json.dumps(result,separators=(",",":"))
