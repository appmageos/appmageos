#!/usr/bin/env python3
"""TASK-886 end-to-end backup qualification, driven the way a person drives it: through the
signed-in account's own session (`os-cfg rpc call StorageRpc.* --uid <uid>`), which reaches Root1
through that account's session agent. Root gets no shortcut: Root1 refuses root for anything that
needs an administrator, so nothing here calls Root1 as root except to read job records.

Runs on the instance as root, one step per call. scripts/just/backup-qual.sh runs the steps from
the host and answers the administrator dialog with `just instance auth-prompt`.

  e2e.py prep USER [folder|home]   seed ~/bk03-qual as USER. Scope "folder" (default) backs up
                                   only that folder; "home" the whole home with the default rules
  e2e.py account                   add + validate the throwaway S3 account as USER
  e2e.py plan                      create + initialize USER's own-home plan
  e2e.py run | browse | restore    back up, browse the snapshot, stage a restore
  e2e.py scan-ui                   open Settings > Backup & Restore and press its scan button
                                   (Settings then asks for the administrator password)
  e2e.py scan-wait                 wait for the scan; record the restore's securityState
  e2e.py release                   put the files back in folder mode (a new Restored folder,
                                   nothing in the home overwritten) and check the folder
  e2e.py report                    print every recorded step
  e2e.py cleanup                   remove the Restored folder, the seed folder, staging, the plan
                                   and the account

State: /var/lib/bk03-s3/e2e-state.json (0600). Prints one JSON object per call; exit 1 on a failed
step. The S3 credentials stay on the instance (/var/lib/bk03-s3/creds.json, written by s3-up).
"""
import hashlib, json, os, pathlib, pwd, secrets, subprocess, sys, time

W = pathlib.Path("/var/lib/bk03-s3")
STATE = W / "e2e-state.json"
RULES = pathlib.Path("/root/backup-qual/rules.json")
VAR_RESTORES = pathlib.Path("/var/lib/appmage/storage/restores")
SEED = "bk03-qual"

state = json.loads(STATE.read_text()) if STATE.exists() else {"steps": []}


def save():
    STATE.write_text(json.dumps(state, indent=1)); os.chmod(STATE, 0o600)


def account():
    return pwd.getpwnam(state["user"])


def parse(out):
    out = out.strip()
    try:
        return json.loads(out)
    except ValueError:
        return out


def rpc(method, params=None, timeout=120000):
    """One call in the account's own session, as the desktop makes it (params on stdin)."""
    done = subprocess.run(["os-cfg", "rpc", "call", method, "--params-stdin", "--uid", str(account().pw_uid),
                           "--timeout", str(timeout)], input=json.dumps(params or {}), capture_output=True,
                          text=True, timeout=timeout / 1000 + 30)
    if done.returncode:
        raise RuntimeError(f"{method}: {(done.stderr or done.stdout).strip()[-400:]}")
    return parse(done.stdout)


def job(job_id):
    """A Root1 job record (a read)."""
    out = subprocess.run(["busctl", "--json=short", "call", "org.appmage.Root1", "/org/appmage/Root1",
                          "org.appmage.Root1", "JobGet", "s", job_id], capture_output=True, text=True, timeout=60, check=True).stdout
    return json.loads(json.loads(out)["data"][0])


def wait_job(job_id, limit=1800):
    if not job_id:
        raise RuntimeError("no job id in the response")
    deadline = time.monotonic() + limit
    while time.monotonic() < deadline:
        record = job(job_id)
        if record["state"] in {"succeeded", "failed", "cancelled", "needs-attention", "blocked"}:
            return record
        time.sleep(2)
    raise TimeoutError(job_id)


def job_id_of(result):
    if not isinstance(result, dict):
        return None
    inner = result.get("job") if isinstance(result.get("job"), dict) else result
    return inner.get("jobId") or inner.get("id")


def as_user(fn):
    info = account(); r, w = os.pipe(); pid = os.fork()
    if pid == 0:
        os.close(r)
        try:
            os.setgroups([]); os.setgid(info.pw_gid); os.setuid(info.pw_uid); os.umask(0o077)
            data = json.dumps(fn()).encode()
        except Exception as error:
            data = json.dumps({"error": str(error)}).encode()
        os.write(w, data); os._exit(0)
    os.close(w); chunks = []
    while (c := os.read(r, 65536)):
        chunks.append(c)
    os.waitpid(pid, 0); os.close(r)
    return json.loads(b"".join(chunks) or b"null")


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def tree(root):
    root = pathlib.Path(root)
    if not root.is_dir():
        return {}
    return {str(p.relative_to(root)): sha(p) for p in root.rglob("*") if p.is_file() and not p.is_symlink()}


# ---- steps ---------------------------------------------------------------------------------------

def step_prep(user, scope="folder"):
    if scope not in {"folder", "home"}:
        raise ValueError("scope is folder or home")
    if not (W / "creds.json").exists():
        raise RuntimeError("run s3-up first")
    if state.get("user"):
        raise RuntimeError("a previous run is recorded; run cleanup first")
    state.clear(); state.update({"steps": [], "user": user, "scope": scope}); save()
    info = account()
    seed = pathlib.Path(info.pw_dir) / SEED
    if seed.exists():
        raise RuntimeError(f"~/{SEED} already exists")

    def make():
        (seed / "nested/deeper").mkdir(parents=True)
        (seed / "notes.txt").write_text("bk03 qualification seed\n")
        (seed / "nested/data.bin").write_bytes(secrets.token_bytes(1 << 20))
        (seed / "nested/deeper/empty.txt").write_bytes(b"")
        return tree(seed)
    seeded = as_user(make)
    if "error" in seeded:
        raise RuntimeError(seeded["error"])
    state["seed"] = seeded; save()
    vfs = os.statvfs("/var")
    return {"user": user, "uid": info.pw_uid, "scope": scope, "seeded": len(seeded),
            "varFreeGiB": round(vfs.f_bavail * vfs.f_frsize / 2**30, 1)}


def step_account():
    creds = json.loads((W / "creds.json").read_text())
    result = rpc("StorageRpc.addAccount", {"label": "BK03 throwaway S3", "provider": "s3", "endpoint": "https://127.0.0.1:39000",
                                           "region": "garage", "bucket": "bk03", "prefix": "", **creds})
    account_id = (result.get("account") or result).get("accountId")
    state["accountId"] = account_id; save()
    validated = wait_job(job_id_of(result)) if job_id_of(result) else None
    health = rpc("StorageRpc.getAccount", {"accountId": account_id}).get("health")
    if health != "usable":
        raise RuntimeError(f"account health {health}")
    return {"accountId": account_id, "validate": validated and validated["state"], "health": health}


def step_plan():
    source = {"classId": "user-home", "assignedUid": account().pw_uid}
    if state["scope"] == "folder":
        source["relativePath"] = SEED
    rules = json.loads(RULES.read_text()) if RULES.exists() else []
    result = rpc("StorageRpc.createBackup", {"label": "BK03 qualification", "accountId": state["accountId"], "schedule": "manual",
                                             "sources": [source], "ignoreRules": rules})
    plan = result.get("backup", result)
    state["backupId"] = plan["backupId"]; save()
    initialized = wait_job(job_id_of(rpc("StorageRpc.initializeBackup", {"backupId": plan["backupId"]})))
    if initialized["state"] != "succeeded":
        raise RuntimeError(f"initialize {initialized['state']}: {initialized.get('error')}")
    return {"backupId": plan["backupId"], "initialize": initialized["state"]}


def step_run():
    done = wait_job(job_id_of(rpc("StorageRpc.runBackup", {"backupId": state["backupId"]})))
    snapshots = rpc("StorageRpc.getBackup", {"backupId": state["backupId"]}).get("snapshots", [])
    state["snapshotId"] = snapshots[-1]["snapshotId"] if snapshots else None; save()
    if done["state"] != "succeeded" or not snapshots:
        raise RuntimeError(f"run {done['state']}: {done.get('error')}")
    return {"state": done["state"], "snapshots": len(snapshots)}


def step_browse():
    opened = rpc("StorageRpc.openBackupBrowser", {"backupId": state["backupId"]})
    path = opened.get("browsePath") if isinstance(opened, dict) else None
    listing = []
    try:
        snaps = pathlib.Path(path) / "snapshots" if path else None
        latest = sorted(p for p in snaps.iterdir() if p.name != "latest")[-1] if snaps and snaps.is_dir() else None
        if latest:
            listing = sorted(tree(latest / account().pw_dir.lstrip("/") / SEED))
    finally:
        rpc("StorageRpc.closeBackupBrowser", {"backupId": state["backupId"]})
    return {"browsePath": path, "seedFilesInSnapshot": len(listing), "allSeedFilesListed": sorted(state["seed"]) == listing}


def step_restore():
    record = wait_job(job_id_of(rpc("StorageRpc.stageBackupRestore", {"backupId": state["backupId"], "snapshotId": state["snapshotId"]})))
    state["restoreId"] = record["jobId"]; save()
    if record["state"] != "succeeded":
        raise RuntimeError(f"restore {record['state']}: {record.get('error')}")
    meta = record.get("metadata", {})
    home = pathlib.Path(account().pw_dir)
    # Every restore is staged in /var (restore_staging.py); none inside a home.
    staged = tree(VAR_RESTORES / record["jobId"] / home.relative_to("/") / SEED)
    return {"securityState": meta.get("securityState"),
            "stagedSeedFiles": len(staged), "seedMatches": staged == state["seed"]}


def _settings_surface(uid):
    if os.environ.get("BACKUP_QUAL_SETTINGS_SURFACE"):
        return os.environ["BACKUP_QUAL_SETTINGS_SURFACE"]
    data = parse(subprocess.run(["os-cfg", "ui", "surfaces", "--uid", str(uid)], capture_output=True, text=True, timeout=60).stdout)
    entries = data.get("surfaces", []) if isinstance(data, dict) else data if isinstance(data, list) else []
    for entry in entries:
        if isinstance(entry, dict) and "settings" in json.dumps(entry).lower():
            return entry.get("surface") or entry.get("name") or entry.get("id")
    raise RuntimeError("Settings surface not registered")


def step_scan_ui():
    """Press Backup & Restore's own scan button. Settings then shows the administrator dialog,
    answered on the host by `just instance auth-prompt --expect security.manage`."""
    uid = account().pw_uid
    rpc("DesktopAppRegistryRpc.launchApp", {"id": "org.appmage.Settings", "tab": "backup"})
    deadline = time.monotonic() + 60
    while True:
        try:
            surface = _settings_surface(uid); break
        except RuntimeError:
            if time.monotonic() > deadline:
                raise
            time.sleep(2)
    card = f'[data-id="{state["backupId"]}"]'
    batch = {"steps": [
        {"action": "wait", "selector": "[data-tab='backup']", "state": "visible", "timeout": 30000},
        {"action": "click", "selector": "[data-tab='backup']"},
        {"action": "wait", "selector": f'{card} [data-action="scan"]', "state": "visible", "timeout": 60000, "retries": 3, "retryDelayMs": 2000},
        {"action": "click", "selector": f'{card} [data-action="scan"]'},
    ]}
    path = pathlib.Path("/root/backup-qual/scan-batch.json"); path.write_text(json.dumps(batch))
    try:
        done = subprocess.run(["os-cfg", "ui", "batch", str(path), "--surface", surface, "--uid", str(uid), "--timeout", "90000"],
                              capture_output=True, text=True, timeout=150)
    finally:
        path.unlink(missing_ok=True)
    if done.returncode:
        raise RuntimeError(f"scan button: {(done.stdout + done.stderr).strip()[-600:]}")
    return {"surface": surface, "pressed": True}


def step_scan_wait():
    deadline = time.monotonic() + 1800
    while time.monotonic() < deadline:
        meta = job(state["restoreId"]).get("metadata", {})
        if meta.get("securityState") not in {"pending-scan", None}:
            if meta["securityState"] not in {"clean", "allowed-once"}:
                raise RuntimeError(f"scan ended {meta['securityState']}")
            return {"securityState": meta["securityState"]}
        time.sleep(3)
    raise TimeoutError("scan")


def step_release():
    """Folder mode only: a new Restored folder, nothing in the home overwritten."""
    home = pathlib.Path(account().pw_dir)
    before = tree(home / SEED)
    released = wait_job(job_id_of(rpc("StorageRpc.releaseBackupRestore", {"restoreId": state["restoreId"], "mode": "folder"})))
    meta = job(state["restoreId"]).get("metadata", {})
    entry = (meta.get("releasedTo") or [{}])[0]
    folder = entry.get("folder")
    state["releasedFolder"] = folder; save()
    if released["state"] != "succeeded" or not folder:
        raise RuntimeError(f"release {released['state']}: {released.get('error')}")
    root = home / folder; st = root.stat()
    return {"releaseMode": meta.get("releaseMode"), "released": entry, "originalsUntouched": tree(home / SEED) == before,
            "stagingLeft": (home / ".local/state/appmage/restores" / state["restoreId"]).exists() or (VAR_RESTORES / state["restoreId"]).exists(),
            "folder": {"name": folder, "owner": pwd.getpwuid(st.st_uid).pw_name, "mode": oct(st.st_mode & 0o777),
                       "seedMatches": tree(root / SEED) == state["seed"],
                       "notOwnedByAccount": sum(1 for p in root.rglob("*") if p.lstat().st_uid != account().pw_uid)}}


def step_cleanup():
    out = {}
    if not state.get("user"):
        return {"nothing": "recorded"}
    info = account()

    def remove_as_user(path):
        subprocess.run(["runuser", "-u", info.pw_name, "--", "rm", "-rf", "--one-file-system", str(path)], check=False)
        return "left" if path.exists() else "gone"
    for name in filter(None, [state.get("releasedFolder"), SEED if state.get("seed") else None]):
        out[f"~/{name}"] = remove_as_user(pathlib.Path(info.pw_dir) / name)
    if state.get("restoreId"):
        staging = pathlib.Path(info.pw_dir) / ".local/state/appmage/restores" / state["restoreId"]
        if staging.exists():
            remove_as_user(staging)
        subprocess.run(["rm", "-rf", "--one-file-system", str(VAR_RESTORES / state["restoreId"])], check=False)
        out["staging"] = "left" if staging.exists() or (VAR_RESTORES / state["restoreId"]).exists() else "gone"
    for method, key in (("StorageRpc.removeBackup", "backupId"), ("StorageRpc.revokeAccount", "accountId")):
        if state.get(key):
            try:
                rpc(method, {key: state[key]}); out[method] = "done"
            except Exception as error:
                out[method] = str(error)[:200]
    STATE.unlink(missing_ok=True)
    return out


STEPS = {"prep": step_prep, "account": step_account, "plan": step_plan, "run": step_run, "browse": step_browse,
         "restore": step_restore, "scan-ui": step_scan_ui, "scan-wait": step_scan_wait, "release": step_release,
         "cleanup": step_cleanup}

if __name__ == "__main__":
    name, args = (sys.argv[1] if len(sys.argv) > 1 else ""), sys.argv[2:]
    if name == "report":
        print(json.dumps(state.get("steps", []), indent=1)); sys.exit(0)
    if name not in STEPS:
        print(__doc__, file=sys.stderr); sys.exit(2)
    started = time.monotonic()
    try:
        value = STEPS[name](*args)
        entry = {"step": name, "ok": True, "seconds": round(time.monotonic() - started, 1), "value": value}
    except Exception as error:  # recorded, never hidden
        entry = {"step": name, "ok": False, "seconds": round(time.monotonic() - started, 1), "error": f"{type(error).__name__}: {str(error)[:400]}"}
    if name != "cleanup" and state.get("user"):
        state.setdefault("steps", []).append(entry); save()
    print(json.dumps(entry, indent=1, default=str))
    sys.exit(0 if entry["ok"] else 1)
