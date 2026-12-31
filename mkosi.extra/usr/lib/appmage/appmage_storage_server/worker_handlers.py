from contextlib import ExitStack
import json, os, pathlib, pwd, shutil, signal, subprocess, sys, tempfile, time, urllib.parse, uuid
from .box_archives import export_directory
from .schemas import BOX_HOME_HEADERS, BOX_HOME_PROFILES, DRIVE_ID, backup_sources, effective_ignore_rules, own_data_only, repository_id
from .providers import rclone_config, validate_cloud, validate_s3
from . import db_export, restore_staging, shared_store, tool_unit
from .tool_unit import Place, base_folder


def validate_account(record, update, _is_cancelled=lambda:False):
    account_id=record.get("metadata",{}).get("accountId")
    if not isinstance(account_id,str): raise ValueError("missing account identifier")
    from .store import AccountStore
    account=AccountStore().get(account_id)
    return (validate_s3 if account["provider"] in {"s3","backblaze-b2"} else validate_cloud)(account_id,update)


def _sync_error(text):
    value=text.lower()
    if "check file check failed" in value or "check-access" in value:return "access-check-failed"
    if "path1 and path2 are out of sync" in value or "check sync failed" in value:return "integrity-check-failed"
    if "failed to load prior" in value or "listing files are missing" in value:return "state-missing"
    if "lock file" in value:return "state-locked"
    if "cannot sync to an empty directory" in value:return "empty-listing"
    if "permission denied" in value or "accessdenied" in value:return "permission-denied"
    if "directory not found" in value or "not found" in value:return "root-missing"
    if "failed to copy" in value:return "transfer-failed"
    if "must run --resync" in value:return "resync-required"
    return "provider-error"

def _start(args, *, as_uid, reason, place, environment=None, **streams):
    """Starts a tool as `as_uid` (tool_unit.py) and returns (process, stop). Without a place the tool
    touches no folder of a person, only the remote side or root's own staging: it runs in this worker."""
    if place is None:
        if as_uid or not reason:
            raise ValueError("a storage tool in the root worker needs as_uid=0 and a reason")
        process = subprocess.Popen(args, env=environment, **streams)

        def stop():
            process.send_signal(signal.SIGINT)
            try: process.wait(timeout=20)
            except subprocess.TimeoutExpired: process.terminate(); process.wait(timeout=10)
        return process, stop
    unit = f"appmage-{pathlib.PurePath(args[0]).name}-{uuid.uuid4()}"
    process = subprocess.Popen(tool_unit.command(args, place, unit=unit, as_uid=as_uid, reason=reason, environment=environment), **streams)

    def stop():
        subprocess.run(["systemctl", "stop", f"{unit}.service"], capture_output=True, timeout=60, check=False)
        process.wait(timeout=60)
    return process, stop


def _run(args, is_cancelled, *, as_uid, reason=None, place=None, on_file_transfer=None):
    import select
    cmd = list(args)
    if cmd and cmd[0] == "rclone" and "--use-json-log" not in cmd:
        cmd.extend(["--use-json-log", "-v"])

    process, stop = _start(cmd, as_uid=as_uid, reason=reason, place=place, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, bufsize=1)
    error_lines = []

    def parse_rclone_line(line_str):
        if line_str.startswith("{") and line_str.endswith("}"):
            try:
                entry = json.loads(line_str)
                msg = entry.get("msg", "")
                obj = entry.get("object", "")
                if obj and ("Copied" in msg or "Transferred" in msg or "Deleted" in msg or "Updated" in msg):
                    if callable(on_file_transfer):
                        on_file_transfer({
                            "name": os.path.basename(obj),
                            "path": obj,
                            "size": entry.get("size", 0),
                            "action": "deleted" if "Deleted" in msg else "synced",
                            "timestamp": int(time.time() * 1000)
                        })
            except Exception:
                pass

    while process.poll() is None:
        if is_cancelled():
            stop()
            return False

        rlist, _, _ = select.select([process.stderr], [], [], 0.1)
        if process.stderr in rlist:
            line = process.stderr.readline()
            if line:
                error_lines.append(line)
                parse_rclone_line(line.strip())

    for line in process.stderr.readlines():
        error_lines.append(line)
        parse_rclone_line(line.strip())

    if process.returncode:
        err_text = "".join(error_lines[-80:])
        # rclone never prints credentials; paths/bucket are not secret. Surface
        # the real failure instead of only an opaque category.
        print(f"appmage-sync: {cmd[0]} {cmd[1] if len(cmd)>1 else ''} failed rc={process.returncode}: {err_text[-6000:]}",file=sys.stderr,flush=True)
        raise RuntimeError(f"sync-provider-command-failed:{_sync_error(err_text)}")
    return True


def _remote(account,policy):
    parts=[]
    if account["provider"] in {"s3","backblaze-b2"}:parts.extend([account["bucket"],account.get("prefix","")])
    parts.append(policy.get("remotePrefix",""))
    return "remote:"+"/".join(part.strip("/") for part in parts if part)


def _sync_place(policy,source,state,config,filter_path,job):
    """Who syncs, and what they can reach: a person's own folder is synced by that person. Everything else
    is root, which then sees that folder and nothing else. Returns run(command, writes=...)."""
    own=policy["sourceKind"]=="user-home" and policy["assignedUid"]==policy["ownerUid"]
    credentials={"rclone":config,**({"filter":filter_path} if filter_path else {})}
    folder=base_folder(source)
    def run(command,is_cancelled,writes=True,**more):
        place=Place(credentials,folders=() if writes else (folder,),writable=(str(state),*((folder,) if writes else ())),job=job,
                    shared=policy["sourceKind"]=="shared-data")
        return _run(command,is_cancelled,as_uid=policy["ownerUid"] if own else 0,place=place,
                    reason=None if own else "the folder is shared" if policy["sourceKind"]=="shared-data"
                    else "the account is of another person, who must not get its keys",**more)
    return run,own


def sync_policy(record,update,is_cancelled,initialize=False):
    from .store import AccountStore, account_for
    from .secrets import SecretStore
    from .sync import SyncPolicyStore, resolve_source
    policy_id=record.get("metadata",{}).get("policyId"); pinned=record.get("metadata",{}).get("policyRevision")
    policy_store=SyncPolicyStore();policy=policy_store.get(policy_id)
    if policy["revision"]!=pinned:raise RuntimeError("sync-policy-revision-changed")
    account=account_for(AccountStore(),policy)
    if account.get("health") not in {"usable","degraded"}:raise RuntimeError("storage-account-unavailable")
    source=resolve_source(policy);credentials=SecretStore().get(account["accountId"])
    runtime=pathlib.Path("/run/appmage/storage");runtime.mkdir(parents=True,exist_ok=True,mode=0o700)
    fd,name=tempfile.mkstemp(prefix=f"sync-{policy_id}.",suffix=".conf",dir=runtime);config=pathlib.Path(name);filter_path=None
    state=pathlib.Path("/var/lib/appmage/storage/sync")/policy_id;state.mkdir(parents=True,exist_ok=True,mode=0o700)
    # Each person reaches their own state in it; the folders themselves stay private.
    os.chmod(state.parent,0o711)
    transferred_files = []
    def handle_file(file_obj):
        transferred_files.append(file_obj)
        meta = dict(record.get("metadata", {}))
        meta["files"] = transferred_files[-20:]
        meta["lastFile"] = file_obj
        update(progress=50, message=f"Syncing: {file_obj['name']}", metadata=meta, files=transferred_files[-20:])

    try:
        os.fchmod(fd,0o600)
        with os.fdopen(fd,"w") as stream:fd=-1;stream.write(rclone_config(account,credentials))
        # A live home directory always has files being written mid-run (logs,
        # SQLite, sockets). --local-no-check-updated stops a size change during
        # upload from being a fatal error (bisync otherwise aborts the whole
        # run and demands --resync). --skip-links quietly ignores symlinks
        # (a document sync has no need to serialise them as .rclonelink blobs).
        common=["--local-no-check-updated","--skip-links"]
        if policy.get("ignoreRules"):
            filter_fd,filter_name=tempfile.mkstemp(prefix=f"sync-{policy_id}.",suffix=".filter",dir=runtime);filter_path=pathlib.Path(filter_name)
            os.fchmod(filter_fd,0o600)
            with os.fdopen(filter_fd,"w") as stream:
                stream.write("+ /.appmage-sync-access\n")
                # A rule already carrying an rclone filter sign ("+ " / "- ")
                # is written verbatim (the quick "whole home" path is an
                # allowlist ending in "- **"); a bare pattern is an exclude.
                for rule in policy["ignoreRules"]:
                    stream.write(rule+"\n" if rule[:2] in ("+ ","- ") else f"- {rule}\n")
            common+=["--filter-from",str(filter_path)]
        run,own=_sync_place(policy,source,state,config,filter_path,record.get("jobId"))
        person=pwd.getpwuid(policy["assignedUid"]) if policy["sourceKind"]=="user-home" else None
        writes=policy["mode"]!="upload-replica"
        if own and not state.stat().st_uid:
            # Until 0.3.1 root did this sync: what it downloaded into the folder, and its state, change hands once.
            tool_unit.hand_over(source,person);tool_unit.hand_over(state,person)
        def settle():
            if person and not own and writes:tool_unit.hand_over(source,person)
        only_remote="only the account's side is touched"
        remote=_remote(account,policy);access_name=".appmage-sync-access";remote_access=f"{remote.rstrip('/')}/{access_name}"
        if initialize:
            update(phase="establishing-access-sentinel",progress=10,message="Establishing Sync safety sentinel.")
            if not run(["touch","--",str(source/access_name)],is_cancelled):return False
            if not _run(["rclone","touch",remote_access,"--config",str(config)],is_cancelled,as_uid=0,reason=only_remote):return False
            update(phase="initial-reconciliation",progress=25,message="Performing explicit initial reconciliation.")
            if policy["mode"]=="two-way":
                command=["rclone","bisync",str(source),remote,"--config",str(config),*common,"--workdir",str(state),"--resync","--resilient","--compare","size,checksum","--check-access","--check-filename",access_name]
            elif policy["mode"]=="upload-replica":command=["rclone","copy",str(source),remote,"--config",str(config),*common]
            else:command=["rclone","copy",remote,str(source),"--config",str(config),*common]
            if not run(command,is_cancelled,writes,on_file_transfer=handle_file):return False
            settle()
            policy_store.update(policy_id,sentinelEstablished=True,state="idle",reason="initialized",lastRunAt=int(time.time()*1000),recentFiles=transferred_files[-20:])
            meta = dict(record.get("metadata", {}))
            meta["files"] = transferred_files[-20:]
            update(phase="completed",progress=100,message="Sync initialized.",metadata=meta,files=transferred_files[-20:])
            return True
        update(phase="checking-access-sentinel",progress=10,message="Checking Sync safety sentinel.")
        if not _run(["rclone","cat",remote_access,"--config",str(config)],is_cancelled,as_uid=0,reason=only_remote):return False
        update(phase="reconciling",progress=25,message="Reconciling Sync policy.")
        if policy["mode"]=="two-way":
            command=["rclone","bisync",str(source),remote,"--config",str(config),*common,"--workdir",str(state),"--resilient","--recover","--max-lock","2m","--conflict-resolve","newer","--compare","size,checksum","--check-access","--check-filename",access_name]
            if not run(command,is_cancelled,writes,on_file_transfer=handle_file):return False
        elif policy["mode"]=="upload-replica":
            command=["rclone","sync",str(source),remote,"--config",str(config),*common]
            if not run(command,is_cancelled,writes,on_file_transfer=handle_file):return False
        else:
            command=["rclone","sync",remote,str(source),"--config",str(config),*common]
            if not run(command,is_cancelled,writes,on_file_transfer=handle_file):return False
        settle()

        existing_recent = policy.get("recentFiles", [])
        if transferred_files:
            merged = (existing_recent + transferred_files)[-20:]
            policy_store.update(policy_id,state="idle",reason="synchronized",lastRunAt=int(time.time()*1000),recentFiles=merged)
        else:
            policy_store.update(policy_id,state="idle",reason="synchronized",lastRunAt=int(time.time()*1000))
        meta = dict(record.get("metadata", {}))
        meta["files"] = transferred_files[-20:] if transferred_files else existing_recent[-20:]
        update(phase="completed",progress=100,message="Sync completed.",metadata=meta,files=meta["files"])
        return True
    except Exception:
        # The worker owns the authoritative failure transition. Do not depend
        # on a later ledger event to suspend a broken recurring policy: if
        # that notification is delayed or lost, an `idle` policy would retry
        # the same unsafe operation forever at every remote deadline.
        try:policy_store.update(policy_id,state="needs-initialization" if initialize else "suspended",reason="initialization-failed" if initialize else "worker-failed",dirty=False,dueAt=None)
        except Exception:pass
        raise
    finally:
        if fd>=0:os.close(fd)
        config.unlink(missing_ok=True)
        if filter_path:filter_path.unlink(missing_ok=True)


def initialize_sync(record,update,is_cancelled):return sync_policy(record,update,is_cancelled,True)
def run_sync(record,update,is_cancelled):return sync_policy(record,update,is_cancelled,False)


def _backup_error(text):
    value=text.lower()
    if "repository does not exist" in value:return "repository-missing"
    if "wrong password" in value or "no key found" in value:return "repository-key-rejected"
    if "repository is already locked" in value or "unable to create lock" in value:return "repository-locked"
    if "access denied" in value or "accessdenied" in value:return "provider-permission-denied"
    if "fusermount" in value or "/dev/fuse" in value:return "fuse-unavailable"
    if "operation not permitted" in value:return "fuse-mount-not-permitted"
    if "failed to mount" in value or "mount failed" in value:return "fuse-mount-failed"
    if "transport endpoint is not connected" in value:return "fuse-transport-disconnected"
    if "invalid argument" in value and "mount" in value:return "fuse-mount-invalid"
    if "mountpoint" in value and ("not empty" in value or "must be empty" in value):return "mountpoint-not-empty"
    if "mountpoint" in value and "directory is not empty" in value:return "mountpoint-not-empty"
    if "mountpoint" in value and ("does not exist" in value or "doesn't exist" in value):return "mountpoint-missing"
    if "mountpoint" in value and "not a directory" in value:return "mountpoint-not-directory"
    if "mountpoint" in value and ("not writeable" in value or "not writable" in value or "not executable" in value):return "mountpoint-inaccessible"
    if "permission denied" in value:return "local-permission-denied"
    if "no space left" in value:return "local-space-exhausted"
    if "unable to open config file" in value:return "repository-config-unavailable"
    markers=[name for name,terms in {
        "fuse":("fuse",),"mount":("mount",),"permission":("permission",),"repository":("repository",),
        "config":("config",),"transport":("connection","network","timeout"),"argument":("unknown flag","usage:")
    }.items() if any(term in value for term in terms)]
    if markers:return "diagnostic-"+"-".join(markers)
    return "repository-operation-failed"


class Unreadable(str):
    """restic made the snapshot, but could not read some files (its exit status 3)."""
    files=0


def _unreadable(detail):
    """How many files restic's messages name as unreadable."""
    items=set()
    for line in detail.splitlines():
        try:message=json.loads(line)
        except ValueError:continue
        if isinstance(message,dict) and message.get("message_type")=="error":items.add(str(message.get("item","")))
    return max(1,len(items))


def _restic(args,env,is_cancelled,capture=False,*,as_uid,reason=None,place=None,pass_fds=()):
    with tempfile.TemporaryFile(mode="w+",encoding="utf-8") as output,tempfile.TemporaryFile(mode="w+",encoding="utf-8") as errors:
        process,stop=_start(args,as_uid=as_uid,reason=reason,place=place,environment=env,pass_fds=pass_fds,stdin=subprocess.DEVNULL,
                            stdout=output if capture else subprocess.DEVNULL,stderr=errors,text=True)
        while process.poll() is None:
            if is_cancelled():
                stop()
                return None
            time.sleep(.1)
        if process.returncode==3 and "backup" in args:
            errors.seek(0);detail=errors.read();result=Unreadable();result.files=_unreadable(detail)
            print(f"appmage-backup: {result.files} files could not be read: {detail[:4000]}",file=sys.stderr,flush=True)
            return result
        if process.returncode:
            errors.seek(0);detail=errors.read(65536)
            # restic never echoes credentials; endpoint/bucket/repo path are not
            # secret. Surface the real failure -- every backup error was
            # otherwise reduced to an opaque diagnostic- code.
            print(f"appmage-backup: restic {args[-1] if args else '?'} failed rc={process.returncode}: {detail[:4000]}",file=sys.stderr,flush=True)
            raise RuntimeError(f"backup-provider-command-failed:{_backup_error(detail)}")
        if capture:output.seek(0);return output.read(4*1024*1024)
        return ""


def _backup_context(policy,account,account_secret,repository_secret):
    runtime=pathlib.Path("/run/appmage/storage")
    directory=pathlib.Path(tempfile.mkdtemp(prefix=f"backup-{policy['backupId']}.",dir=runtime))
    os.chmod(directory,0o700)
    # restic's local cache (pack index / metadata) must persist between runs or
    # every backup re-downloads the full index from the provider -- slow and
    # billable. Keep it on disk per policy, like the Sync workdir and Drive VFS
    # cache; restic prunes it itself. The transient dir above only ever holds
    # the credential/repository files, wiped in backup_job's finally.
    cache_root=pathlib.Path("/var/lib/appmage/storage/backup-cache")/policy["backupId"]
    try:
        cache_root.mkdir(parents=True,exist_ok=True,mode=0o700)
    except OSError:
        cache_root=directory/"cache"  # constrained/test env: fall back to transient
    endpoint=account.get("endpoint","").rstrip("/")
    parsed=urllib.parse.urlsplit(endpoint)
    if account.get("provider") not in {"s3","backblaze-b2"} or parsed.scheme!="https" or not parsed.hostname:raise RuntimeError("backup-provider-not-supported")
    parts=[account["bucket"],account.get("prefix",""),policy["remotePrefix"],repository_id(policy)]
    repository="s3:"+endpoint+"/"+"/".join(part.strip("/") for part in parts if part)
    files={"repository":repository+"\n","password":repository_secret["repositoryPassword"]+"\n",
        "aws":"[default]\naws_access_key_id = "+account_secret["accessKeyId"]+"\naws_secret_access_key = "+account_secret["secretAccessKey"]+"\n"}
    for name,value in files.items():
        path=directory/name;path.write_text(value,encoding="utf-8");os.chmod(path,0o600)
    environment={key:value for key,value in os.environ.items() if not key.startswith("RESTIC_") and not key.startswith("AWS_")}
    environment.update(RESTIC_REPOSITORY_FILE=str(directory/"repository"),RESTIC_PASSWORD_FILE=str(directory/"password"),
        AWS_SHARED_CREDENTIALS_FILE=str(directory/"aws"),AWS_PROFILE="default",AWS_REGION=account["region"],AWS_DEFAULT_REGION=account["region"])
    base=["restic","--repository-file",str(directory/"repository"),"--password-file",str(directory/"password"),
          "--cache-dir",str(cache_root),"--option",f"s3.region={account['region']}","--option","s3.bucket-lookup=path"]
    return directory,environment,base


REPOSITORY = "only the repository and root's own staging are touched"


def _snapshot_index(base,environment,is_cancelled,tag):
    """The policy's verified snapshot index: restic's own list for this policy's tag, ids checked."""
    raw=_restic([*base,"snapshots","--json","--tag",f"appmage-policy:{tag}"],environment,is_cancelled,capture=True,as_uid=0,reason=REPOSITORY)
    safe=[]
    for item in (json.loads(raw) or [])[:1000]:
        snapshot_id=str(item.get("id",""))
        if len(snapshot_id)==64 and all(ch in "0123456789abcdef" for ch in snapshot_id):
            safe.append({"snapshotId":snapshot_id,"time":str(item.get("time",""))[:64],"paths":[str(path)[:1024] for path in item.get("paths",[])[:32]]})
    return safe

RUN = pathlib.Path("/run")
RESTORES = pathlib.Path("/var/lib/appmage/storage/restores")


def _box_exports(stack, sources, owner, is_cancelled, update):
    """Receive opaque stopped-home archives. Never follow a user-provided path."""
    import hashlib
    import socket
    import struct

    selected = [source for source in sources if source["classId"] == "box-home"]
    exports = {}
    if not selected:
        return exports, ()
    if any(source["assignedUid"] != owner for source in selected):
        raise ValueError("Box owner mismatch")
    directory, guard = export_directory(stack, RESTORES)
    for source in selected:
        box_id = source["boxId"]
        update(phase="exporting-box-home", progress=15, message="Exporting stopped Box home.")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(30)
            try:
                client.connect(str(RUN / "appmage/sessions" / str(owner) / "box-backup/home.sock"))
            except OSError as exc:
                raise RuntimeError("Open Machines in the Box owner's session before backup.") from exc
            _, uid, _ = struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != owner:
                raise RuntimeError("Box export session owner mismatch")
            client.sendall((box_id + "\n").encode("ascii"))
            with client.makefile("rb") as stream:
                header = stream.readline(32)
                if header == b"busy\n":
                    raise RuntimeError("Stop the Box and finish pending changes before backup.")
                if header not in BOX_HOME_HEADERS:
                    raise RuntimeError("Box unavailable for backup")
                profile = BOX_HOME_HEADERS[header]
                archive = directory / f"{profile}.{box_id}.tar"
                with archive.open("xb") as output:
                    digest = hashlib.sha256()
                    tail = b""
                    deadline = time.monotonic() + 1800
                    while True:
                        if is_cancelled():
                            return None
                        if time.monotonic() >= deadline:
                            raise RuntimeError("Box export timed out")
                        chunk = stream.read1(1024 * 1024)
                        if not chunk:
                            break
                        if shutil.disk_usage(directory).free < 512 * 1024**2 + len(chunk):
                            raise RuntimeError("Insufficient space for Box backup")
                        data = tail + chunk
                        body, tail = data[:-32], data[-32:]
                        digest.update(body)
                        output.write(body)
                    if output.tell() < 1024 or tail != digest.digest():
                        raise RuntimeError(f"Incomplete Box home export ({output.tell()} bytes)")
        exports[box_id] = archive
    return exports, (guard,)


def _backup_place(policy, sources, paths, directory, job):
    """Who reads the files of a backup, and what they can reach: (as_uid, reason, Place). Somebody's own
    home and Box homes are read by that person. Other people's files and the system's need root, which
    then sees those folders and nothing else."""
    owner = policy["ownerUid"]
    own = own_data_only(sources, owner)
    credentials = {name: directory / name for name in ("repository", "password", "aws", "excludes") if (directory / name).exists()}
    exports = sorted({str(pathlib.Path(path).parent) for path, source in zip(paths, sources) if source["classId"] == "box-home"})
    if own:
        for folder in exports:
            # Only this unit gets past the root-only folder above them.
            os.chmod(folder, 0o755)
            for archive in pathlib.Path(folder).iterdir():
                os.chmod(archive, 0o644)
        return owner, None, Place(credentials, folders=exports, hidden=str(RESTORES) if exports else None, job=job)
    folders = {str(pathlib.Path(path).parent) if source["classId"] == "box-home" else base_folder(path) for path, source in zip(paths, sources)}
    return 0, "the plan holds files of the system or of other people", Place(credentials, folders=sorted(folders), job=job)


def _staged_box_homes(target, policy):
    # Only entries at the provider's exact snapshot location qualify. Never
    # release similarly named files found in a home or another source class.
    selected = {s["boxId"] for s in backup_sources(policy["sources"])
                if s["classId"] == "box-home" and s["assignedUid"] == policy["ownerUid"]}
    staged = {}
    if selected:
        prefix = target / RESTORES.relative_to("/") / ".box-exports"
        for archive in prefix.glob("*/*.tar"):
            parts = archive.name.split(".")
            if len(parts) != 3 or parts[0] not in BOX_HOME_PROFILES or parts[1] not in selected:
                continue
            profile, box_id, _ = parts
            if box_id in staged or not archive.is_file() or archive.stat().st_nlink != 1:
                raise RuntimeError("ambiguous-box-archive")
            staged[box_id] = {"boxId":box_id,"profile":profile,"batch":archive.parent.name}
    return list(staged.values())


def _restore_snapshot(record, policy):
    # Recheck the worker's persisted job against the pinned policy before
    # allocating anything.
    job_id = record.get("jobId")
    snapshot = record.get("metadata", {}).get("snapshotId")
    if not isinstance(job_id, str) or not DRIVE_ID.fullmatch(job_id):
        raise RuntimeError("invalid-restore-id")
    if record.get("ownerUid") != policy["ownerUid"]:
        raise RuntimeError("restore-owner-mismatch")
    if (not isinstance(snapshot, str) or len(snapshot) != 64
            or any(ch not in "0123456789abcdef" for ch in snapshot)
            or not any(item.get("snapshotId") == snapshot for item in policy["snapshots"])):
        raise RuntimeError("invalid-backup-snapshot")
    return snapshot


def _restore_destination(record, policy):
    # Never adopt a directory from an earlier attempt.
    snapshot = _restore_snapshot(record, policy)
    job_id = record["jobId"]
    destination = RESTORES / job_id
    destination.mkdir(parents=True, exist_ok=False, mode=0o700)
    return destination, snapshot


def backup_job(record,update,is_cancelled,action):
    from .backup import BackupStore,backup_secret_store,resolve_backup_sources
    from .secrets import SecretStore
    from .store import AccountStore, account_for
    identifier=record.get("metadata",{}).get("backupId");pinned=record.get("metadata",{}).get("backupRevision")
    store=BackupStore();policy=store.get(identifier)
    if policy["revision"]!=pinned:raise RuntimeError("backup-policy-revision-changed")
    # Snapshots are tagged with the repository's id: an attached plan lists the first plan's.
    tag=repository_id(policy)
    account=account_for(AccountStore(),policy)
    if account.get("health") not in {"usable","degraded"}:raise RuntimeError("storage-account-unavailable")
    directory=environment=base=target=None
    try:
        directory,environment,base=_backup_context(policy,account,SecretStore().get(account["accountId"]),backup_secret_store().get(identifier))
        if action=="initialize":
            update(phase="initializing-repository",progress=20,message="Initializing encrypted backup repository.")
            try:
                # Idempotent: a repository that already exists (e.g. re-created
                # policy over the same prefix, or quick-setup re-run) is a
                # success, not a failure. "restic init" hard-errors on that.
                _restic([*base,"cat","config"],environment,is_cancelled,capture=True,as_uid=0,reason=REPOSITORY)
            except RuntimeError:
                # An attached plan never creates a repository: a wrong id or passphrase fails here.
                if policy.get("repositoryId"):raise RuntimeError("backup-attach-repository-unavailable")
                _restic([*base,"init"],environment,is_cancelled,as_uid=0,reason=REPOSITORY)
            store.update(identifier,repositoryState="ready",state="idle",reason="repository-ready")
            if policy.get("repositoryId"):
                store.update(identifier,snapshots=_snapshot_index(base,environment,is_cancelled,tag))
        elif action=="recovery-key":
            update(phase="adding-recovery-key",progress=30,message="Adding the recovery key to the backup repository.")
            from .backup import recovery_key_store
            pending=recovery_key_store()
            try:
                try:passphrase=pending.get(identifier).get("recoveryPassphrase")
                except (OSError,ValueError,subprocess.CalledProcessError):passphrase=None
                if not passphrase:raise RuntimeError("backup-recovery-key-missing")
                key_file=directory/"recovery";key_file.write_text(passphrase+"\n",encoding="utf-8");os.chmod(key_file,0o600)
                try:
                    _restic([*base,"key","add","--new-password-file",str(key_file)],environment,is_cancelled,as_uid=0,reason=REPOSITORY)
                finally:
                    key_file.unlink(missing_ok=True)
            finally:
                # Never kept: added or failed, the sealed passphrase is deleted (the person retries).
                pending.delete(identifier)
            store.update(identifier,state="idle",reason="recovery-key-added",recoveryKeyAddedAt=int(time.time()*1000))
        elif action=="run":
            update(phase="resolving-classified-sources",progress=10,message="Resolving classified backup sources.")
            from appmage_dbus_server.android_box import android_data_guard
            from .backup import pin_backup_accounts
            with ExitStack() as stack:
                accounts = pin_backup_accounts(stack, store, policy, run=RUN)
                sources = backup_sources(policy["sources"])
                prepared = _box_exports(stack, sources, policy["ownerUid"], is_cancelled, update)
                if prepared is None:
                    store.update(identifier,state="idle",reason="backup-cancelled")
                    return False
                exports, archive_guards = prepared
                guards = accounts + archive_guards + tuple(stack.enter_context(android_data_guard(source["assignedUid"], RUN, backup=True)).fileno()
                               for source in sources if source["classId"] == "android-user-data")
                paths=resolve_backup_sources(policy,exports=exports)
                rules=effective_ignore_rules(policy.get("ignoreRules"))
                # Consistent copies of each whole home's app databases, made as the account inside
                # its home; the live files they replace are left out (db_export.py).
                live=[]
                for source in sources:
                    if source["classId"]!="user-home" or source.get("relativePath"):continue
                    account=pwd.getpwuid(source["assignedUid"])
                    update(phase="copying-databases",progress=20,message="Copying app databases consistently.")
                    stack.callback(db_export.clean_as_user,account,identifier)
                    copied=db_export.export_as_user(account,rules,identifier,is_cancelled)
                    if copied is None:
                        store.update(identifier,state="idle",reason="backup-cancelled")
                        return False
                    if copied["failed"]:
                        print(f"appmage-backup: {len(copied['failed'])} app databases backed up live: "
                              f"{','.join(item.get('reason','') for item in copied['failed'][:20])}",file=sys.stderr,flush=True)
                    live+=db_export.live_exclusions(account.pw_dir,copied["exported"])
                update(phase="backing-up",progress=25,message="Backing up classified system state.")
                exclude=[]
                rules=rules+live
                if rules:
                    exclude_path=directory/"excludes";exclude_path.write_text("\n".join(rules)+"\n",encoding="utf-8");os.chmod(exclude_path,0o600)
                    exclude=["--exclude-file",str(exclude_path)]
                as_uid,reason,place=_backup_place(policy,sources,paths,directory,record.get("jobId"))
                # The tool's own temporary folder: it can't write root's.
                tool=["/tmp/restic-cache" if before=="--cache-dir" else part for before,part in zip([None,*base],base)]
                result=_restic([*tool,"backup","--json","--skip-if-unchanged",*exclude,"--tag",f"appmage-policy:{tag}",*[str(path) for path in paths]],environment,is_cancelled,capture=True,pass_fds=guards,as_uid=as_uid,reason=reason,place=place)
                if result is None or is_cancelled():
                    store.update(identifier,state="idle",reason="backup-cancelled")
                    return False
            # The new snapshot belongs in the policy's index at once: without this, Backup &
            # Restore kept showing the old snapshot list after "Back up now" until the person
            # pressed Snapshots (2026-12-09).
            update(phase="listing-snapshots",progress=90,message="Refreshing backup snapshot index.")
            unreadable=getattr(result,"files",0)
            if unreadable:
                update(message=f"Backup finished, but {unreadable} files could not be read.")
            store.update(identifier,state="idle",reason="backup-complete-unreadable" if unreadable else "backup-complete",lastRunAt=int(time.time()*1000),snapshots=_snapshot_index(base,environment,is_cancelled,tag))
        elif action=="snapshots":
            update(phase="listing-snapshots",progress=30,message="Refreshing backup snapshot index.")
            store.update(identifier,snapshots=_snapshot_index(base,environment,is_cancelled,tag),state="idle",reason="snapshots-refreshed")
        elif action=="maintain":
            update(phase="applying-retention",progress=20,message="Applying backup retention policy.")
            if policy["retention"]=="standard":retention=["--keep-daily","7","--keep-weekly","4","--keep-monthly","6"]
            else:retention=["--keep-daily","30","--keep-monthly","12","--keep-yearly","3"]
            _restic([*base,"forget","--prune","--tag",f"appmage-policy:{tag}",*retention],environment,is_cancelled,capture=True,as_uid=0,reason=REPOSITORY)
            store.update(identifier,state="idle",reason="retention-complete")
        elif action=="check":
            update(phase="verifying-repository",progress=20,message="Verifying backup repository metadata and data.")
            _restic([*base,"check","--read-data-subset","5%"],environment,is_cancelled,as_uid=0,reason=REPOSITORY)
            store.update(identifier,state="idle",reason="repository-verified")
        elif action=="restore":
            target,snapshot=_restore_destination(record,policy)
            update(phase="restoring-to-staging",progress=20,message="Restoring snapshot to protected staging.")
            result=_restic([*base,"restore",snapshot,"--verify","--target",str(target)],environment,is_cancelled,as_uid=0,reason=REPOSITORY)
            if result is None or is_cancelled():
                shutil.rmtree(target)
                target=None
                store.update(identifier,state="idle",reason="restore-cancelled")
                return False
            # Database copies made for the backup go back to their apps' paths (db_export.py).
            db_export.unfold_restored(target)
            manifest=[]
            for path in target.rglob("*"):
                if path.is_symlink():raise RuntimeError("restore-staging-symlink-rejected")
                if len(manifest)<10_000:manifest.append(str(path.relative_to(target))[:2048])
            record_metadata=dict(record.get("metadata",{}));record_metadata.update({"restoreId":record["jobId"],"stagedEntries":len(manifest),"securityState":"pending-scan"})
            record_metadata["boxHomes"]=_staged_box_homes(target,policy)
            update(metadata=record_metadata,phase="awaiting-security-scan",progress=90,message="Restore staged and awaiting security scan.")
            store.update(identifier,state="idle",reason="restore-staged")
        else:raise RuntimeError("unsupported-backup-action")
        return True
    except Exception:
        if target is not None:shutil.rmtree(target,ignore_errors=True)
        try:store.update(identifier,state="suspended",reason=f"{action}-failed")
        except Exception:pass
        raise
    finally:
        if directory:
            for path in sorted(directory.rglob("*"),reverse=True):
                try:path.unlink() if path.is_file() or path.is_symlink() else path.rmdir()
                except OSError:pass
            try:directory.rmdir()
            except OSError:pass


def initialize_backup(record,update,is_cancelled):return backup_job(record,update,is_cancelled,"initialize")
def run_backup(record,update,is_cancelled):return backup_job(record,update,is_cancelled,"run")
def list_backup_snapshots(record,update,is_cancelled):return backup_job(record,update,is_cancelled,"snapshots")
def maintain_backup(record,update,is_cancelled):return backup_job(record,update,is_cancelled,"maintain")
def check_backup(record,update,is_cancelled):return backup_job(record,update,is_cancelled,"check")
def add_backup_recovery_key(record,update,is_cancelled):return backup_job(record,update,is_cancelled,"recovery-key")
def stage_backup_restore(record,update,is_cancelled):return backup_job(record,update,is_cancelled,"restore")


RELEASABLE = {"clean", "allowed-once"}


def _release_accounts(restore, policy):
    """The accounts whose home is in this restore: only user-home sources are put back."""
    uids = sorted({int(s["assignedUid"]) for s in policy["sources"] if s.get("classId") == "user-home" and s.get("assignedUid") is not None})
    return [pwd.getpwuid(uid) for uid in uids]


def release_backup_restore(record, update, is_cancelled):
    """Put a scanned restore's home files back, as each account (db_export.release). Mode "folder"
    writes a new "Restored <date>" folder; "replace" puts files at their paths and keeps every
    replaced version in that folder. Other staged classes (system data, Box homes) are not touched."""
    from appmage_dbus_server.jobs import JobStore
    from .backup import pinned_restore
    metadata = record.get("metadata", {})
    restore_id, mode, folder = str(metadata.get("restoreId", "")), metadata.get("mode"), metadata.get("folder", "")
    if mode not in {"folder", "replace"} or not db_export.RELEASE_FOLDER.fullmatch(folder):
        raise RuntimeError("invalid-restore-release")
    jobs = JobStore()
    restore = jobs.get(restore_id)
    if restore["ownerUid"] != record["ownerUid"] or restore["kind"] != "storage.backup.restore-stage" or restore["state"] != "succeeded":
        raise RuntimeError("restore-owner-mismatch")
    if restore["metadata"].get("securityState") not in RELEASABLE or restore["metadata"].get("releasedAt"):
        raise RuntimeError("restore-not-releasable")
    root, _ = restore_staging.staging_paths(restore)
    if root.is_symlink() or not root.is_dir():
        raise RuntimeError("restore-staging-invalid")
    released = []
    with pinned_restore(restore) as policy:
        accounts = _release_accounts(restore, policy)
    for index, account in enumerate(accounts):
        if is_cancelled():
            return False
        update(phase="releasing", progress=10 + 80 * index // max(1, len(accounts)), message="Putting restored files back.")
        source = root / account.pw_dir.lstrip("/")
        if source.is_symlink() or not source.is_dir():
            continue
        result = db_export.release_as_user(account, restore_id, source, mode, folder, is_cancelled)
        if result is None:
            return False
        released.append({"user": account.pw_name, "uid": account.pw_uid, **result})
        shutil.rmtree(source)
    if root.is_dir() and not any(path.is_file() for path in root.rglob("*")):
        shutil.rmtree(root)
    restore_metadata = dict(restore["metadata"])
    restore_metadata.update(releasedAt=int(time.time() * 1000), releaseMode=mode, releasedTo=released)
    jobs.update(restore_id, metadata=restore_metadata)
    update(metadata={**metadata, "releasedTo": released}, phase="released", progress=100, message="Restored files are back in the home.")
    return True


HANDLERS={"storage.account.validate":validate_account,"storage.sync.initialize":initialize_sync,"storage.sync.run":run_sync,
          "storage.backup.initialize":initialize_backup,"storage.backup.run":run_backup,"storage.backup.snapshots":list_backup_snapshots,
          "storage.backup.maintain":maintain_backup,"storage.backup.check":check_backup,"storage.backup.recovery-key":add_backup_recovery_key,"storage.backup.restore-stage":stage_backup_restore,
          "storage.backup.restore-release":release_backup_restore,
          "storage.shared.add-model":shared_store.add_model_job}
