"""Finite security workers. Scanner output is mapped, never exposed verbatim."""
from __future__ import annotations
import hashlib,os,pathlib,re,shutil,subprocess,tempfile,time,uuid
from appmage_dbus_server.interactions import InteractionStore
from appmage_dbus_server.jobs import JobStore,valid_job_id
from appmage_storage_server.schemas import BOX_HOME_PROFILES
from .security import SecurityEventStore, restore_quarantine
from .box_scan import scan_export

CLAMD_CONFIG = pathlib.Path(__file__).resolve().parents[1] / "security/clamd.conf"
RESTORES=pathlib.Path("/var/lib/appmage/storage/restores")
BOX_RECOVERY=pathlib.Path("/var/lib/appmage/storage/box-recovery")
MAX_FILES=100_000;MAX_BYTES=256*1024*1024*1024

def _scanner_settings():
    # AlertExceedsMax uses the same exit status as a detection. Reject an
    # oversized input before scanning, keeping the restore pending and private.
    config = CLAMD_CONFIG.read_text()
    sockets = re.findall(r"^LocalSocket[ \t]+(/\S+)[ \t]*$", config, re.M)
    if len(sockets) != 1:
        raise RuntimeError("security-invalid-socket")
    values = re.findall(r"^MaxFileSize[ \t]+([0-9]+)([KMG]?)[ \t]*$", config, re.M)
    if len(values) != 1 or int(values[0][0]) == 0:
        raise RuntimeError("security-invalid-file-limit")
    size, suffix = values[0]
    return pathlib.Path(sockets[0]), int(size) * {"": 1, "K": 1024, "M": 1024**2, "G": 1024**3}[suffix]


def _inventory(root, limit=None, exports=()):
    if limit is None:
        _, limit = _scanner_settings()
    files=[];total=0
    for path in root.rglob("*"):
        if path.is_symlink():raise RuntimeError("security-symlink-rejected")
        if not path.is_file():continue
        stat=path.stat(follow_symlinks=False);total+=stat.st_size
        if stat.st_size > limit and path not in exports:
            raise RuntimeError("security-scan-file-too-large")
        if len(files)>=MAX_FILES or total>MAX_BYTES:raise RuntimeError("security-scan-budget-exceeded")
        files.append(path)
    return files,total

def _box_sources(restore):
    job_id = restore["jobId"]
    if not valid_job_id(job_id):
        raise RuntimeError("invalid-box-restore-owner")
    root = RESTORES / job_id / RESTORES.relative_to("/") / ".box-exports"
    for home in restore["metadata"].get("boxHomes", []):
        box, profile, batch = home["boxId"], home["profile"], home["batch"]
        if (not valid_job_id(box) or profile not in BOX_HOME_PROFILES
                or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}",batch)):
            raise RuntimeError("invalid-box-archive")
        name = f"{profile}.{box}.tar"
        source = root / batch / name
        if source.resolve(strict=True) != source or not source.is_file() or source.stat().st_nlink != 1:
            raise RuntimeError("invalid-box-archive")
        yield source, box, profile


def _release_box_homes(restore, cancelled, scanned=None):
    # Called only after a clean scan. Never extract guest content as root or
    # change permissions on a staged tree containing other backup classes.
    homes = restore["metadata"].get("boxHomes", [])
    if not homes:
        return []
    uid, job_id = restore["ownerUid"], restore["jobId"]
    if type(uid) is not int or uid < 1000 or not valid_job_id(job_id):
        raise RuntimeError("invalid-box-restore-owner")
    pending = pathlib.Path(tempfile.mkdtemp(dir=BOX_RECOVERY))
    released = []
    try:
        for source, box, profile in _box_sources(restore):
            name = source.name
            destination = pending / name
            digest = hashlib.sha256()
            with source.open("rb") as stream, destination.open("xb") as output:
                while chunk := stream.read(1024*1024):
                    if cancelled():
                        raise RuntimeError("box-release-cancelled")
                    if shutil.disk_usage(pending).free < 512*1024**2 + len(chunk):
                        raise RuntimeError("insufficient-box-recovery-space")
                    digest.update(chunk)
                    output.write(chunk)
            if scanned and source in scanned and scanned[source] != digest.hexdigest():
                raise RuntimeError("box-archive-changed-after-scan")
            destination.chmod(0o400)
            subprocess.run(["/usr/bin/setfacl","-m",f"u:{uid}:r--",str(destination)],
                           check=True,timeout=10,stdin=subprocess.DEVNULL)
            released.append({"boxId":box,"profile":profile,"size":destination.stat().st_size,
                             "sha256":digest.hexdigest()})
        if cancelled():
            raise RuntimeError("box-release-cancelled")
        from appmage_storage_server.backup import pinned_restore
        with pinned_restore(restore) as policy:
            selected = {s.get("boxId") for s in policy["sources"]
                        if s["classId"] == "box-home" and s["assignedUid"] == uid}
            if any(item["boxId"] not in selected for item in released):
                raise RuntimeError("restore-owner-mismatch")
            owner = BOX_RECOVERY / str(uid)
            owner.mkdir(mode=0o711, exist_ok=True)
            if owner.is_symlink() or owner.stat().st_uid != os.geteuid() or owner.stat().st_mode & 0o022:
                raise RuntimeError("invalid-box-recovery-directory")
            owner.chmod(0o711)
            pending.rename(owner / job_id)
            try:
                (owner / job_id).chmod(0o711)
            except OSError:
                (owner / job_id).rename(pending)
                raise
        return released
    finally:
        if pending.exists():
            shutil.rmtree(pending)


def scan_restore(record,update,is_cancelled):
    restore_id=str(record.get("metadata",{}).get("restoreId",""));restore_job=JobStore().get(restore_id)
    if restore_job["ownerUid"]!=record["ownerUid"]:raise RuntimeError("restore-owner-mismatch")
    if restore_job["kind"]!="storage.backup.restore-stage" or restore_job["state"]!="succeeded" or restore_job.get("metadata",{}).get("securityState")!="pending-scan":raise RuntimeError("restore-not-awaiting-scan")
    root,held=RESTORES/restore_id,restore_quarantine(RESTORES)
    if root.is_symlink() or not root.is_dir() or root.resolve(strict=True).parent!=RESTORES.resolve(strict=True):raise RuntimeError("restore-staging-invalid")
    socket, limit = _scanner_settings()
    exports = {path for path, _, _ in _box_sources(restore_job)}
    files, total = _inventory(root, limit, exports)
    update(phase="scanning-ingress", progress=10, message="Scanning restored data before release.")
    if not socket.is_socket():return "blocked"
    if is_cancelled():return False
    deadline = time.monotonic() + 30 * 60

    def scan(paths):
        if is_cancelled():
            raise InterruptedError
        timeout = deadline - time.monotonic()
        if timeout <= 0:
            raise RuntimeError("security-scan-budget-exceeded")
        command = ["clamdscan", "--config-file="+str(CLAMD_CONFIG), "--fdpass", "--no-summary",
                   "--infected", *map(str, paths)]
        return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=timeout, check=False)

    scanned = {}
    large = {path for path in exports if path.stat().st_size > limit}
    try:
        if not large:
            completed = scan([root])
        else:
            # Every ordinary restore file is still mandatory. Pass explicit
            # paths so clamdscan never scans the oversized wrapper itself.
            ordinary = [path for path in files if path not in large]
            for offset in range(0, len(ordinary), 64):
                completed = scan(ordinary[offset:offset + 64])
                if completed.returncode:
                    break
            else:
                for source in sorted(large):
                    completed, scanned[source] = scan_export(
                        source, scratch=RESTORES, limit=limit, max_entries=MAX_FILES,
                        scan=scan, cancelled=is_cancelled)
                    if completed.returncode:
                        break
    except InterruptedError:
        if is_cancelled():
            return False
        raise
    if completed.returncode==0:
        if is_cancelled():return False
        released = _release_box_homes(restore_job, is_cancelled, scanned)
        metadata=dict(restore_job["metadata"]);metadata.update(securityState="clean",securityScannedAt=int(time.time()*1000),boxHomes=released)
        JobStore().update(restore_id,metadata=metadata);SecurityEventStore().create(ownerUid=record["ownerUid"],origin="backup-restore",objectId=restore_id,verdict="clean",state="closed",fileCount=len(files),sizeBytes=total,quarantineId=None,interactionId=None)
        return True
    if completed.returncode!=1:raise RuntimeError("security-scanner-unavailable-or-failed")
    quarantine_id = str(uuid.uuid4())
    directory = held
    directory.mkdir(exist_ok=True, mode=0o700)
    if directory.is_symlink() or directory.stat().st_uid != os.geteuid():
        raise RuntimeError("invalid-restore-quarantine")
    directory.chmod(0o700)
    target = directory / quarantine_id
    os.replace(root,target)
    event=SecurityEventStore().create(ownerUid=record["ownerUid"],origin="backup-restore",objectId=restore_id,verdict="malicious",state="quarantined",fileCount=len(files),sizeBytes=total,quarantineId=quarantine_id,stagedQuarantine=True,interactionId=None)
    request=InteractionStore().create(origin="security",owner_uid=record["ownerUid"],severity="critical",message_token="appmage.security.malware-detected",actions=["delete","keep-blocked","ignore-once"],default_action="keep-blocked",required_authority="administrator",related_job_id=record["jobId"],parameters={"eventId":event["eventId"],"origin":"backup-restore"})
    event["interactionId"]=request["requestId"];event["generation"]+=1;event["updatedAt"]=int(time.time()*1000);SecurityEventStore().write(event)
    metadata=dict(restore_job["metadata"]);metadata.update(securityState="quarantined",quarantineId=quarantine_id,securityEventId=event["eventId"]);JobStore().update(restore_id,metadata=metadata)
    update(phase="awaiting-security-decision",progress=100,cancellable=False,message="Detection quarantined; administrator decision required.")
    return "needs-attention"

HANDLERS={"security.scan-restore":scan_restore}
