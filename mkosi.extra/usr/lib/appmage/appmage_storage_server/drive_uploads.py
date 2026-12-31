"""What a Cloud Drive still has to upload, asked from its own rclone.

A write to a Cloud Drive ends in a cache on this computer and is uploaded later; rclone answers "yes" to a sync before
that. So a move gives up its original only when this module says that the service itself lists the copy. rclone's control
socket can do anything rclone can, with the drive's credentials: it stays in a root-only folder, and callers name items only.
"""
import http.client, json, os, pathlib, socket, threading, time

SOCKETS = pathlib.Path("/run/appmage/storage")
MAX_ITEMS = 50
LIMIT_S = 75      # for the whole question; appmage-rootctl waits 90 s

class Busy(Exception): """This drive is being asked for this user already."""

class OneAtATime:
    """One running question for each drive and user, so that no program can fill Root1 with waiting threads."""
    def __init__(self): self._lock, self._running = threading.Lock(), set()
    def run(self, key, work):
        with self._lock:
            if key in self._running: raise Busy()
            self._running.add(key)
        try: return work()
        finally:
            with self._lock: self._running.discard(key)

def socket_path(drive_id, uid, root=None):
    return pathlib.Path(root or SOCKETS)/f"drive-{drive_id}.{int(uid)}.sock"

class _Control(http.client.HTTPConnection):
    def __init__(self, path, timeout): super().__init__("rclone", timeout=timeout); self._path=str(path)
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); self.sock.settimeout(self.timeout); self.sock.connect(self._path)

def _ask(path, method, payload=None, timeout=60):
    """rclone's answer within `timeout` seconds in all; a socket's own time limit starts again with every byte."""
    connection=_Control(path,timeout);late=threading.Event()
    connection.connect();wire=connection.sock
    def stop():
        late.set()
        try: wire.shutdown(socket.SHUT_RDWR)
        except OSError: pass
    timer=threading.Timer(timeout,stop);timer.daemon=True;timer.start()
    try:
        connection.request("POST",f"/{method}",json.dumps(payload or {}),{"Content-Type":"application/json"})
        answer=connection.getresponse(); body=json.loads(answer.read())
        if answer.status!=200: raise OSError("the Cloud Drive did not answer")
        return body
    except Exception:
        if late.is_set(): raise TimeoutError() from None
        raise
    finally: timer.cancel();connection.close()

def item_names(payload_json):
    items=json.loads(str(payload_json))
    if not isinstance(items,list) or not 1<=len(items)<=MAX_ITEMS: raise ValueError("invalid items")
    for item in items:
        if not isinstance(item,str) or not item or len(item)>4096 or "\0" in item or any(part in {"",".",".."} for part in item.split("/")):
            raise ValueError("invalid item")
    return items

def _on_service(ask, fs, item):
    """Number and size of the files the service itself has under this name, or None."""
    entry=ask("operations/stat",{"fs":fs,"remote":item}).get("item")
    if not entry: return None
    if not entry.get("IsDir"): return {"files":1,"bytes":int(entry.get("Size",-1))}
    listed=ask("operations/list",{"fs":fs,"remote":item,"opt":{"recurse":True,"filesOnly":True,"noModTime":True,"noMimeType":True}}).get("list") or []
    return {"files":len(listed),"bytes":sum(int(file.get("Size",-1)) for file in listed)}

def uploads(path, items, limit=LIMIT_S, clock=time.monotonic):
    """{item: {"state": "waiting"|"uploaded"|"missing", "files", "bytes"}} for paths relative to the drive. A slow service
    does not hold up the answer: what was not reached in `limit` seconds is answered as "waiting"."""
    end=clock()+limit
    def ask(method,payload=None):
        left=end-clock()
        if left<=0: raise TimeoutError()
        return _ask(path,method,payload,timeout=left)
    queue=[str(entry.get("name","")) for entry in ask("vfs/queue").get("queue") or []]
    fs=(ask("vfs/list").get("vfses") or [None])[0]
    if not fs: raise OSError("the Cloud Drive is not mounted")
    result={item:{"state":"waiting"} for item in items}
    for item in items:
        if any(name==item or name.startswith(f"{item}/") for name in queue): continue
        try: found=_on_service(ask,fs,item)
        except TimeoutError: break
        result[item]={"state":"uploaded",**found} if found else {"state":"missing"}
    return result

def waiting_files(root, drive_id="*", uid="*"):
    """How many files are only in the cache on this computer. rclone marks them on disk, so this also counts for a drive
    that is turned off or has no network. A mark that cannot be read counts as waiting."""
    count=0
    for cache in pathlib.Path(root).glob(f"vfs/{drive_id}/{uid}/cache/vfsMeta"):
        for folder,_folders,names in os.walk(cache):
            for name in names:
                try: count+=json.loads((pathlib.Path(folder)/name).read_bytes()).get("Dirty") is not False
                except FileNotFoundError: pass
                except (OSError,ValueError,AttributeError): count+=1
    return count
