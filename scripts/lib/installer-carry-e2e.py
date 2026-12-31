#!/usr/bin/env python3
"""Guest-side helper for scripts/lib/installer-e2e.sh's "What comes with you" checks
(it_carry_seed / it_create_plan_carry / it_assert_carry_live_clean / it_assert_carry_over).

Runs as root inside the live or the installed system. Every secret (the fake AppMage
Account refresh token) arrives on stdin only and is never printed: only sha256 hashes,
counts and paths are. Usage:

  seed-files <live-uid>                    -> JSON {home, owner, files: [{rel, sha256}]}
  seed-account <live-uid> <portal> <email> -> JSON {saved, signedIn, email}   (token on stdin)
  scan-live <b64 json {shas}>              -> JSON {hits, skeletons, copies, homeHits}  (token on stdin)
  check-installed <b64 json expectations>  -> JSON {failures, facts}
"""
import base64
import hashlib
import json
import os
import pathlib
import pwd
import re
import stat
import subprocess
import time
import sys

SEED_FILES = ("Documents/e2e-carry-document.txt", "Pictures/e2e-carry-picture.bin")
PENDING = ".config/appmage/pending"
ACCOUNT_FILE = f"{PENDING}/appmage-account.json"
SETTINGS_FILE = f"{PENDING}/portable-settings.json"
SECURITY_DIR = pathlib.Path("/var/lib/appmage/security/disk")
MODHEX_KEY = re.compile(r"[cbdefghijklnrtuv]{8}(-[cbdefghijklnrtuv]{8}){7}")
SCAN_MAX_BYTES = 8 * 1024 * 1024
SKELETON_PREFIX = "appmage-first-home-skel-"


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def os_cfg(method, uid, params=None, stdin=None):
    args = ["os-cfg", "rpc", "call", method]
    if stdin is not None:
        args.append("--params-stdin")
    elif params is not None:
        args.append(json.dumps(params))
    args += ["--uid", str(uid), "--timeout", "30000"]
    result = subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=60, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"{method} failed (exit {result.returncode})")
    return json.loads(result.stdout or "null")


def live_home(uid):
    import pwd
    name = pwd.getpwuid(int(uid)).pw_name
    for candidate in (pathlib.Path("/var/home") / f"{name}.homedir", pathlib.Path("/var/home") / name):
        if candidate.is_dir() and not candidate.is_symlink():
            return candidate
    raise SystemExit(f"no live home for uid {uid}")


def seed_files(uid):
    home = live_home(uid)
    info = home.stat()
    files = []
    for rel in SEED_FILES:
        folder = home / rel.split("/")[0]
        if not folder.is_dir():
            folder.mkdir(mode=0o755)
            os.chown(folder, info.st_uid, info.st_gid)
        target = home / rel
        target.unlink(missing_ok=True)
        target.write_bytes(os.urandom(6144))
        os.chown(target, info.st_uid, info.st_gid)
        os.chmod(target, 0o644)  # what a file saved with the default umask gets
        files.append({"rel": rel, "sha256": sha256_file(target)})
    print(json.dumps({"home": str(home), "owner": f"{info.st_uid}:{info.st_gid}", "files": files}))


def seed_account(uid, portal, email):
    token = sys.stdin.readline().rstrip("\n")
    if not re.fullmatch(r"[A-Za-z0-9._~+/=-]{16,512}", token):
        raise SystemExit("no well-formed token on stdin")
    databases = os_cfg("KeyringRpc.getDatabases", uid, {}) or []
    default = next((d for d in databases if d.get("isDefault")), None)
    if not default or default.get("locked"):
        print(json.dumps({"saved": False, "error": "no unlocked default keyring", "databases": len(databases)}))
        return 1
    params = {"path": default["path"], "item": {
        "label": "AppMage Account", "secret": token,
        "attributes": {"type": "appmage-account", "email": email, "name": "E2E Carry Test",
                       # A synthetic sign-in: no portal said "join the computer you install"
                       # (machine.atInstall), so the plan carries no join consent and Root1 gets no
                       # approval. IT_CARRY_JOIN_OFFERED=1 marks it as offered, to check the plumbing.
                       "subscriptionId": "e2e-carry-sub", "portalUrl": portal, "scope": "account store ai sync",
                       **({"joinAtInstall": "1"} if os.environ.get("IT_CARRY_JOIN_OFFERED") == "1" else {}),
                       "machine": "{}", "signedInAt": "2026-12-17T00:00:00.000Z", "preferred": "1"}}}
    try:
        saved = os_cfg("KeyringRpc.saveSecret", uid, stdin=json.dumps(params))
    finally:
        params["item"]["secret"] = None
        token = None
    status = {}
    try:
        status = os_cfg("AppMageAccountRpc.status", uid, {}) or {}
    except (RuntimeError, ValueError):
        pass
    print(json.dumps({"saved": bool((saved or {}).get("success")), "error": (saved or {}).get("error"),
                      "signedIn": status.get("signedIn"), "email": status.get("email")}))
    return 0 if (saved or {}).get("success") else 1


def files_under(roots, skip=(), same=frozenset()):
    """Regular files under ROOTS (not SKIP), up to SCAN_MAX_BYTES. SAME: (st_dev, st_ino) of the
    carried files themselves, which other mounts of the same file system show again (an installed
    system's var is also mounted at /run/appmage/live-var-backing by appmage-initrd-etc-setup):
    another path to the same inode is not a copy."""
    for root in roots:
        for directory, dirnames, filenames in os.walk(root, followlinks=False):
            if any(directory == s or directory.startswith(s + "/") for s in skip):
                dirnames[:] = []
                continue
            for name in filenames:
                path = os.path.join(directory, name)
                try:
                    info = os.lstat(path)
                except OSError:
                    continue
                if stat.S_ISREG(info.st_mode) and info.st_size <= SCAN_MAX_BYTES \
                        and (info.st_dev, info.st_ino) not in same:
                    yield path, info.st_size


def contains(path, needle):
    try:
        with open(path, "rb") as handle:
            return needle in handle.read()
    except OSError:
        return False


def journal_hits(needle):
    result = subprocess.run(["journalctl", "-b", "-o", "cat", "--no-pager"], capture_output=True, timeout=180, check=False)
    return result.stdout.count(needle)


def skeletons():
    found = []
    for parent in ("/run/appmage/home-skeletons", "/run/appmage", "/var/lib/appmage", "/var/tmp", "/tmp"):
        try:
            found += [str(p) for p in pathlib.Path(parent).iterdir() if p.name.startswith(SKELETON_PREFIX)]
        except OSError:
            pass
    return found


def identities(root):
    out = set()
    for directory, _dirs, filenames in os.walk(root, followlinks=False):
        for name in filenames:
            try:
                info = os.lstat(os.path.join(directory, name))
            except OSError:
                continue
            out.add((info.st_dev, info.st_ino))
    return frozenset(out)


def scan(token, roots, skip, shas=(), same=frozenset()):
    needle = token.encode()
    hits, copies = [], []
    wanted = set(shas)
    for path, _size in files_under(roots, skip, same):
        if needle and contains(path, needle):
            hits.append(path)
        if wanted:
            try:
                if sha256_file(path) in wanted:
                    copies.append(path)
            except OSError:
                pass
    return hits, copies


def scan_live(spec):
    token = sys.stdin.readline().rstrip("\n")
    shas = spec.get("shas") or []
    # The live home keeps its own (source) files; its keyring is encrypted at rest.
    # On a portable install the stick's own var (with that same live home) is also mounted at
    # /run/appmage/live-var-backing: its home is the source, not a leftover.
    live_home_backing = "/run/appmage/live-var-backing/home"
    hits, _ = scan(token, ["/run", "/var/tmp", "/tmp", "/var/lib", "/var/log", "/etc"],
                   ["/var/home", live_home_backing, "/run/user", "/var/lib/machines", "/var/lib/docker",
                    "/var/lib/containers"])
    _, copies = scan("", ["/run", "/var/tmp", "/tmp"], ["/run/user", live_home_backing], shas)
    home_hits, _ = scan(token, ["/var/home"], [])
    journal = journal_hits(token.encode())
    token = None
    print(json.dumps({"hits": hits, "journalHits": journal, "skeletons": skeletons(), "copies": copies,
                      "homeHits": home_hits}))


def world_readable(path):
    """Readable by others: the file has o+r and every directory above it has o+x."""
    path = pathlib.Path(path)
    try:
        mode = os.lstat(path).st_mode
    except FileNotFoundError:
        return False   # the first login reads and removes a carried file; gone is not readable
    if not mode & stat.S_IROTH:
        return False
    for parent in path.parents:
        if not os.stat(parent).st_mode & stat.S_IXOTH:
            return False
    return True


def mode_of(path):
    return oct(stat.S_IMODE(os.lstat(path).st_mode))


def read_kv(path):
    out = {}
    try:
        for line in pathlib.Path(path).read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                out[key.strip()] = value.strip().strip('"')
    except OSError:
        pass
    return out


def check_installed(spec):
    failures, facts = [], {}

    def need(condition, message):
        if not condition:
            failures.append(message)
        return condition

    user = spec["user"]
    home = pathlib.Path("/var/home") / f"{user}.homedir"
    if not need(home.is_dir(), f"no home {home}"):
        print(json.dumps({"failures": failures, "facts": facts}))
        return
    root = home.stat()
    facts["homeOwner"] = root.st_uid
    facts["homeMode"] = mode_of(home)
    need(not stat.S_IMODE(root.st_mode) & 0o077, f"home root {home} is {facts['homeMode']}, not private")

    # (3) the first person: an administrator, a btrfs subvolume home.
    record = {}
    inspected = subprocess.run(["homectl", "inspect", user, "--json=short"], capture_output=True, text=True, timeout=60, check=False)
    try:
        record = json.loads(inspected.stdout)
    except ValueError:
        failures.append(f"homectl inspect {user} failed: {inspected.stderr.strip()[:200]}")
    facts["uid"], facts["storage"], facts["memberOf"] = record.get("uid"), record.get("storage"), record.get("memberOf")
    need(record.get("uid") == 1000, f"first person uid is {record.get('uid')}, not 1000")
    need(record.get("storage") == "subvolume", f"home storage is {record.get('storage')}, not subvolume")
    need("wheel" in (record.get("memberOf") or []), f"first person is not an administrator (memberOf {record.get('memberOf')})")
    fstype = subprocess.run(["stat", "-f", "-c", "%T", str(home)], capture_output=True, text=True, check=False).stdout.strip()
    facts["homeFs"], facts["homeInode"] = fstype, root.st_ino
    need(fstype == "btrfs" and root.st_ino == 256, f"{home} is not a btrfs subvolume (fs {fstype}, inode {root.st_ino})")

    carried = []
    # Files saved while trying.
    for entry in spec.get("files") or []:
        path = home / entry["rel"]
        if not need(path.is_file(), f"carried file {entry['rel']} missing"):
            continue
        carried.append(path)
        info = path.stat()
        facts[f"file:{entry['rel']}"] = {"mode": mode_of(path), "uid": info.st_uid}
        need(sha256_file(path) == entry["sha256"], f"carried file {entry['rel']} differs (sha256)")
        need(info.st_uid == root.st_uid, f"carried file {entry['rel']} owned by {info.st_uid}, home by {root.st_uid}")

    def private(rel):
        path = home / rel
        info = path.stat()
        facts[f"mode:{rel}"] = {"mode": mode_of(path), "uid": info.st_uid}
        need(stat.S_IMODE(info.st_mode) == 0o600, f"{rel} is {mode_of(path)}, not 0600")
        need(info.st_uid == root.st_uid, f"{rel} owned by {info.st_uid}, home by {root.st_uid}")
        for directory in (home / PENDING, (home / PENDING).parent):
            need(not stat.S_IMODE(directory.stat().st_mode) & 0o077, f"{directory} is {mode_of(directory)}, not 0700")
        carried.append(path)
        return json.loads(path.read_text())

    # Portable settings.
    setting = spec.get("setting")
    if setting:
        if need((home / SETTINGS_FILE).is_file(), f"{SETTINGS_FILE} missing (the carried settings)"):
            data = private(SETTINGS_FILE)
            value = ((data.get("settings") or {}).get(setting["group"]) or {}).get(setting["key"])
            facts["setting"] = {f"{setting['group']}.{setting['key']}": value}
            need(data.get("schemaVersion") == 1 and value == setting["value"],
                 f"carried setting {setting['group']}.{setting['key']} is {value!r}, not {setting['value']!r}")

    # The AppMage Account sign-in.
    account = spec.get("account")
    token = None
    if account:
        if need((home / ACCOUNT_FILE).is_file(), f"{ACCOUNT_FILE} missing (the carried sign-in)"):
            data = private(ACCOUNT_FILE)
            token = data.get("refreshToken") or ""
            digest = hashlib.sha256(token.encode()).hexdigest()
            facts["account"] = {"portalUrl": data.get("portalUrl"), "email": (data.get("account") or {}).get("email"),
                                "tokenSha256Prefix": digest[:12]}
            need(data.get("portalUrl") == account["portalUrl"], f"carried portal URL is {data.get('portalUrl')!r}")
            need((data.get("account") or {}).get("email") == account["email"], "carried account email differs")
            # Only a token the portal renewed for the install is handed over (AppMageAccountService.handOverForInstall).
            # The TEST portal can't be reached, so only the account's name may come along.
            if account.get("joinOffered"):
                need(digest == account["tokenSha256"], "carried refresh token differs (sha256)")
            else:
                need("refreshToken" not in data, "a sign-in was carried that the portal did not renew")
            # The join consent travels with the token only when the flow offered it (owner,
            # 2026-12-17); otherwise the plain path: signed in, not joined, no consent, no approval.
            facts["account"]["joinAtInstall"] = data.get("joinAtInstall")
            if account.get("joinOffered"):
                need(data.get("joinAtInstall") is True, "the carried sign-in lost its join consent (joinAtInstall)")
            else:
                need(data.get("joinAtInstall") is not True, "a join consent was carried though no portal offered it")
            data = None
        # Root1's one-time approval for the first join: root-only, the first person's uid, no secret.
        approval = pathlib.Path("/var/lib/appmage/install-join-approval.json")
        if not account.get("joinOffered"):
            need(not approval.exists(), "Root1 got a first-join approval though no join was offered")
        elif need(approval.is_file() and not approval.is_symlink(), "Root1's first-join approval is missing"):
            info = approval.stat()
            facts["joinApproval"] = {"mode": mode_of(approval), "uid": info.st_uid}
            need(info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600, f"the first-join approval is {mode_of(approval)} uid {info.st_uid}")
            approved = json.loads(approval.read_text())
            need(approved.get("uid") == record.get("uid"), "the first-join approval names another uid")
            need(approved.get("subscriptionId") == "e2e-carry-sub" and approved.get("portalUrl") == account["portalUrl"].rstrip("/"),
                 "the first-join approval is not bound to the carried account and portal")

    # Before the wait below: a logged-in person's session consumes these files.
    for path in carried:
        need(not world_readable(path), f"{path} is world-readable")

    # A real sign-in (IT_CARRY_REAL_ACCOUNT): fully connected, as the installer promised. Joined
    # to the account, the mesh up, remote access on for the person. States only, never a token.
    if spec.get("connected") and spec.get("expectRefusal"):
        check_refused(record.get("uid") or 1000, need, facts, spec.get("connectedWaitS", 180))
    elif spec.get("connected"):
        check_connected(record.get("uid") or 1000, need, facts, spec.get("connectedWaitS", 180), spec.get("meshExpected", True))

    # (1) Wi-Fi networks joined in the live session.
    for entry in spec.get("wifi") or []:
        path = pathlib.Path("/var/lib/iwd") / entry["name"]
        if not need(path.is_file(), f"Wi-Fi profile {entry['name']} not carried"):
            continue
        info = path.stat()
        facts[f"wifi:{entry['name']}"] = {"mode": mode_of(path), "uid": info.st_uid, "dir": mode_of(path.parent)}
        need(sha256_file(path) == entry["sha256"], f"Wi-Fi profile {entry['name']} differs (sha256)")
        need(info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600, f"Wi-Fi profile {entry['name']} is {mode_of(path)} uid {info.st_uid}")
        need(stat.S_IMODE(path.parent.stat().st_mode) == 0o700, f"/var/lib/iwd is {mode_of(path.parent)}, not 0700")

    # (2) The first screen's region choices.
    profile = spec.get("profile") or {}
    if profile:
        hostname = pathlib.Path("/etc/hostname").read_text().strip() if pathlib.Path("/etc/hostname").exists() else ""
        zone = os.readlink("/etc/localtime") if os.path.islink("/etc/localtime") else ""
        locale, vconsole = read_kv("/etc/locale.conf"), read_kv("/etc/vconsole.conf")
        facts["region"] = {"hostname": hostname, "localtime": zone, "locale": locale, "keymap": vconsole.get("KEYMAP")}
        need(hostname == profile["computerName"], f"hostname is {hostname!r}, not {profile['computerName']!r}")
        need(zone.endswith("/zoneinfo/" + profile["timezone"]), f"timezone is {zone!r}, not {profile['timezone']!r}")
        need(locale.get("LANG") == profile["language"], f"LANG is {locale.get('LANG')!r}, not {profile['language']!r}")
        formats = profile.get("formats") or profile["language"]
        if formats != profile["language"]:
            for category in ("LC_TIME", "LC_NUMERIC", "LC_MONETARY", "LC_MEASUREMENT", "LC_PAPER"):
                need(locale.get(category) == formats, f"{category} is {locale.get(category)!r}, not {formats!r}")
        need(vconsole.get("KEYMAP") == profile["keyboard"], f"keymap is {vconsole.get('KEYMAP')!r}, not {profile['keyboard']!r}")

    # (4) Disk protection record: state.json always, the recovery key copy when encrypted.
    # A portable USB has no disk-protection record (apply_portable_profile never writes one).
    state_path = SECURITY_DIR / "state.json"
    if spec.get("diskRecord", True) and need(state_path.is_file(), "state.json missing"):
        info = state_path.stat()
        state = json.loads(state_path.read_text())
        encrypted = os.path.exists("/dev/mapper/var")
        facts["diskProtection"] = {"stateMode": mode_of(state_path), "dirMode": mode_of(SECURITY_DIR),
                                   "encrypted": state.get("encrypted"), "mapperVar": encrypted}
        need(info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o600, f"state.json is {mode_of(state_path)} uid {info.st_uid}")
        need(stat.S_IMODE(SECURITY_DIR.stat().st_mode) == 0o700, f"{SECURITY_DIR} is {mode_of(SECURITY_DIR)}, not 0700")
        need(bool(state.get("encrypted")) == encrypted, f"state.json encrypted={state.get('encrypted')} but /dev/mapper/var exists={encrypted}")
        key_path = SECURITY_DIR / "recovery-key"
        if encrypted and need(key_path.is_file(), "the stored recovery key copy is missing"):
            kinfo = key_path.stat()
            key = key_path.read_bytes()
            facts["diskProtection"]["recoveryKey"] = {"mode": mode_of(key_path), "sha256Prefix": hashlib.sha256(key).hexdigest()[:12]}
            need(kinfo.st_uid == 0 and stat.S_IMODE(kinfo.st_mode) == 0o600, f"recovery-key is {mode_of(key_path)} uid {kinfo.st_uid}")
            need(MODHEX_KEY.fullmatch(key.decode(errors="replace")) is not None, "the stored recovery key is not a recovery key")
            device = ""
            status = subprocess.run(["cryptsetup", "status", "var"], capture_output=True, text=True, check=False).stdout
            for line in status.splitlines():
                if line.strip().startswith("device:"):
                    device = line.split(":", 1)[1].strip()
            opened = subprocess.run(["cryptsetup", "open", "--test-passphrase", f"--key-file={key_path}", device],
                                    capture_output=True, timeout=180, check=False) if device else None
            facts["diskProtection"]["recoveryKeyUnlocks"] = bool(opened and opened.returncode == 0)
            need(opened is not None and opened.returncode == 0, f"the stored recovery key does not open {device or 'the var volume'}")
            key = None
        elif not encrypted:
            need(not key_path.exists(), "an unencrypted install stores a recovery key")

    # Nothing carried left anywhere else: the token only in the home, no skeleton or copy in /run, /var/tmp.
    same = identities(home)
    if token:
        hits, _ = scan(token, ["/run", "/var/tmp", "/tmp", "/var/lib", "/var/log", "/etc"],
                       ["/var/home", "/home", "/run/user", "/var/lib/machines"], same=same)
        journal = journal_hits(token.encode())
        facts["tokenElsewhere"] = {"files": hits, "journal": journal}
        need(not hits and not journal, f"the carried token is also in {hits} / journal x{journal}")
    token = None
    shas = [entry["sha256"] for entry in spec.get("files") or []]
    _, copies = scan("", ["/run", "/var/tmp", "/tmp"], ["/run/user"], shas, same=same)
    facts["leftovers"] = {"skeletons": skeletons(), "copies": copies}
    need(not skeletons() and not copies, f"carry-over leftovers: {skeletons()} {copies}")
    print(json.dumps({"failures": failures, "facts": facts}))


def check_connected(uid, need, facts, wait_s, mesh_expected=True):
    """Wait (bounded) for the first login's join, then check it: joined + signed in, carried join
    'joined', the mesh connected (or degraded: up, some peer unreachable), remote access on.
    Without mesh_expected (a portal with no mesh coordinator) the mesh is recorded, not judged."""
    deadline = time.monotonic() + wait_s
    state, mesh = {}, {}
    while True:
        try:
            state = os_cfg("AppMageAccountRpc.accountState", uid, {}) or {}
        except (RuntimeError, ValueError):
            state = {}
        try:
            mesh = os_cfg("MeshRpc.status", uid, {}) or {}
        except (RuntimeError, ValueError):
            mesh = {}
        if state.get("joined") and (not mesh_expected or mesh.get("state") in ("connected", "degraded")):
            break
        if (state.get("carriedJoin") or {}).get("state") == "not-joined" or time.monotonic() > deadline:
            break
        time.sleep(5)
    facts["connected"] = {"state": state.get("state"), "joined": state.get("joined"), "carriedJoin": state.get("carriedJoin"),
                          "machineId": state.get("machineId"), "mesh": mesh.get("state"), "meshPeers": mesh.get("peerCount")}
    need(state.get("joined") is True and state.get("state") == "joined-signed-in",
         f"the installed system is not joined and signed in: {state.get('state')} {state.get('carriedJoin')}")
    facts["connected"]["meshChecked"] = mesh_expected
    need(not mesh_expected or mesh.get("state") in ("connected", "degraded"), f"the mesh is not up: {mesh.get('state')} {mesh.get('error') or mesh.get('code') or ''}")
    remote = []
    try:
        remote = (os_cfg("AppMageAccountRpc.remoteLogins", uid, {}) or {}).get("remoteLogins") or []
    except (RuntimeError, ValueError) as error:
        facts["remoteLoginsError"] = str(error)
    facts["connected"]["remoteLogins"] = [{"id": e.get("id"), "osUser": e.get("osUser"), "enabled": e.get("enabled")} for e in remote]
    need(any(e.get("id") == "joined" and e.get("enabled") is True for e in remote), "remote access for the person is not on")
    need(not pathlib.Path("/var/lib/appmage/install-join-approval.json").exists(), "the first-join approval was not used up")


def check_refused(uid, need, facts, wait_s):
    """IT_CARRY_FORCE_REFUSAL: Root1 refused the first join (its approval was removed before the
    first login). Signed in, not joined, told why; nothing of the enrolment left here. The portal
    side (no ghost computer) is checked by the harness from the host."""
    deadline = time.monotonic() + wait_s
    state = {}
    while time.monotonic() < deadline:
        try:
            state = os_cfg("AppMageAccountRpc.accountState", uid, {}) or {}
        except (RuntimeError, ValueError):
            state = {}
        if (state.get("carriedJoin") or {}).get("state") in ("not-joined", "joined"):
            break
        time.sleep(5)
    facts["refused"] = {"state": state.get("state"), "joined": state.get("joined"), "carriedJoin": state.get("carriedJoin")}
    need(state.get("joined") is False and state.get("state") == "signed-in-not-joined",
         f"after Root1's refusal the system should be signed in, not joined: {state.get('state')}")
    need((state.get("carriedJoin") or {}).get("reason") == "attach-failed", f"the reason is not attach-failed: {state.get('carriedJoin')}")
    home = pathlib.Path(pwd.getpwuid(uid).pw_dir)
    leftovers = [str(p) for p in (home / ".local/state/appmage/agent-token", home / ".local/state/appmage/agent-config.json") if p.exists()]
    need(not leftovers, f"the refused enrolment left files: {leftovers}")
    need(not pathlib.Path("/var/lib/appmage/machine-agent/agent-config.json").exists(), "Root1 wrote an enrolment it refused")
    try:
        notices = json.dumps(os_cfg("NotificationRpc.list", uid, {}) or {})
        facts["refused"]["notified"] = "appmage-account-not-joined" in notices
    except (RuntimeError, ValueError) as error:
        facts["refused"]["notifyError"] = str(error)


def main():
    command, args = (sys.argv[1] if len(sys.argv) > 1 else ""), sys.argv[2:]
    if command == "seed-files" and len(args) == 1:
        return seed_files(args[0])
    if command == "seed-account" and len(args) == 3:
        return seed_account(*args)
    if command == "scan-live" and len(args) == 1:
        return scan_live(json.loads(base64.b64decode(args[0])))
    if command == "check-installed" and len(args) == 1:
        return check_installed(json.loads(base64.b64decode(args[0])))
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main() or 0)
