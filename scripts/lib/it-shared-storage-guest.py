#!/usr/bin/python3 -I
"""Installer e2e, shared app storage check, run as root inside the installed guest (it_assert_shared_storage).

Usage: it-shared-storage-guest.py policy [default|<provider,...>]   set or clear the admin override; print the effective setting
       it-shared-storage-guest.py install <uid> <provider> <appId>  App Center install in that person's session (as the page does)
       it-shared-storage-guest.py uninstall <uid> <provider> <appId>
       it-shared-storage-guest.py launch <uid> <provider> <appId>   App Center launch; a Store app must be mounted and readable
       it-shared-storage-guest.py store <appId> <uid>...            device payloads/pins and each account's private image
       it-shared-storage-guest.py privacy <uidA> <uidB> <appId>     B cannot read or enumerate A's installs, grants, data or the device store
       it-shared-storage-guest.py recovery <since-usec>             Root1 device recovery after a power cut left no unresolved account
       it-shared-storage-guest.py scan-check <uid> <appId>          open the app root under inotify: no directory listing of the device store
       it-shared-storage-guest.py places <uid> <user>               what the account has outside its home: absent, empty or content

The setting is the one Root1 reads (appmage_dbus_server.shared_app_storage): the OS default in
/usr/share/appmage/shared-app-storage.json and the admin override in /var/lib/appmage/config. The
session-side checks reuse the App Center helper (it-app-center-guest.py, same RPCs as the page).
Prints one "RESULT <json>" line; exit status 0 only when the step passed. Never prints a secret.
"""
import ctypes
import importlib.util
import json
import os
import pwd
import struct
import subprocess
import sys
import time

sys.path.insert(0, "/usr/lib/appmage")
from appmage_dbus_server import shared_app_storage as policy  # noqa: E402

APP_CENTER_HELPER = "/tmp/appmage-it-app-center.py"
CONTENT = "/var/lib/appmage/app-content"
RUN = "/run/appmage/apps"


class Failed(Exception):
    pass


def app_center():
    spec = importlib.util.spec_from_file_location("it_app_center", APP_CENTER_HELPER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def user_dirs(uid):
    values = {}
    try:
        with open(f"/run/appmage/user-dirs/{uid}.env", encoding="utf-8") as handle:
            for line in handle:
                key, _, value = line.strip().partition("=")
                values[key] = value.strip('"')
    except OSError:
        pass
    return values


def container_roots(uid):
    name = pwd.getpwuid(int(uid)).pw_name
    roots = [f"/var/lib/appmage/containers/{name}", f"/var/lib/appmage/users/{uid}/data/containers/storage"]
    return [root for root in roots if os.path.isdir(root)]


def du(paths):
    """btrfs filesystem du -s over the given paths: total, exclusive and set-shared bytes."""
    paths = [path for path in paths if os.path.exists(path)]
    if not paths:
        return {"total": 0, "exclusive": 0, "setShared": 0, "paths": []}
    subprocess.run(["sync"], check=False)
    done = subprocess.run(["btrfs", "filesystem", "du", "-s", "--raw", *paths], capture_output=True, text=True, timeout=1800)
    if done.returncode != 0:
        raise Failed(f"btrfs filesystem du: {done.stderr.strip()[-300:]}")
    rows = [line.split() for line in done.stdout.splitlines()[1:] if line.strip()]
    total = sum(int(row[0]) for row in rows)
    exclusive = sum(int(row[1]) for row in rows)
    shared = sum(int(row[2]) for row in rows if row[2].isdigit())
    return {"total": total, "exclusive": exclusive, "setShared": shared, "paths": paths}


def fs_used():
    subprocess.run(["sync"], check=False)
    done = subprocess.run(["btrfs", "filesystem", "usage", "-b", "/var"], capture_output=True, text=True, timeout=60)
    for line in done.stdout.splitlines():
        if line.strip().startswith("Used:"):
            return int(line.split()[1])
    return None


def cmd_policy(arg):
    if arg == "default":
        try:
            os.unlink(policy.ADMIN)
        except FileNotFoundError:
            pass
    elif arg:
        wanted = [item for item in arg.split(",") if item]
        if any(item not in policy.PROVIDERS for item in wanted):
            raise Failed(f"unknown provider in {arg}")
        os.makedirs(policy.ADMIN.parent, mode=0o755, exist_ok=True)
        temporary = f"{policy.ADMIN}.it"
        with open(temporary, "w", encoding="utf-8") as handle:
            json.dump({"_comment": "installer e2e qualification", **{name: name in wanted for name in policy.PROVIDERS}}, handle)
        os.chmod(temporary, 0o644)
        os.replace(temporary, policy.ADMIN)
    with open(policy.VENDOR, encoding="utf-8") as handle:
        vendor = {key: value for key, value in json.load(handle).items() if not key.startswith("_")}
    return {"effective": policy.enabled(), "vendor": vendor, "override": os.path.exists(policy.ADMIN)}


def installed_ids(center, uid, provider):
    rows = center.rpc(uid, "AppCenterRpc.listInstalled", {"provider": provider}) or []
    rows = rows if isinstance(rows, list) else rows.get("apps", [])
    return [str(row.get("id")) for row in rows]


def cmd_install(uid, provider, app_id):
    center = app_center()
    if provider == "store":
        if app_id in installed_ids(center, uid, "store"):
            return {"appId": app_id, "already": True}
        started = center.rpc(uid, "AppCenterRpc.install", {"provider": "store", "appId": app_id}, timeout=180000) or {}
        if started.get("taskId"):
            center.wait_task(uid, started["taskId"], f"store install of {app_id}")
        if app_id not in installed_ids(center, uid, "store"):
            raise Failed(f"store: {app_id} not installed for {uid}")
        return {"appId": app_id}
    wanted = app_id or center.DEFAULT_APPS.get(provider)
    if wanted and any(item == wanted or item.startswith(wanted + "@") for item in installed_ids(center, uid, provider)):
        return {"appId": wanted, "already": True}
    return center.check_install(uid, provider, app_id or None)


def cmd_uninstall(uid, provider, app_id):
    center = app_center()
    ids = installed_ids(center, uid, provider)
    match = next((item for item in ids if item == app_id or item.startswith(app_id + "@")), None)
    if not match:
        raise Failed(f"{provider}: {app_id} is not installed for {uid}")
    started = center.rpc(uid, "AppCenterRpc.uninstall", {"provider": provider, "appId": match}, timeout=180000) or {}
    if started.get("taskId"):
        center.wait_task(uid, started["taskId"], f"{provider} removal of {app_id}")
    if match in installed_ids(center, uid, provider):
        raise Failed(f"{provider}: {match} still installed for {uid} after removal")
    return {"removed": match}


def system_rpc(uid, method, params, timeout=120000):
    import base64
    encoded = base64.urlsafe_b64encode(json.dumps(params).encode()).decode().rstrip("=")
    done = subprocess.run(["os-cfg", "rpc", "call", method, "--uid", str(uid), "--params-base64", encoded,
                           "--timeout", str(timeout)], capture_output=True, text=True, timeout=timeout / 1000 + 30)
    if done.returncode != 0:
        raise Failed(f"{method}: {(done.stderr or done.stdout).strip()[-400:]}")
    text = done.stdout.strip()
    return json.loads(text) if text else None


def mounts_for(uid, app_id):
    base = os.path.join(RUN, str(uid))
    try:
        return sorted(name for name in os.listdir(base) if name.startswith(app_id + "@"))
    except OSError:
        return []


def as_user(uid, argv):
    entry = pwd.getpwuid(int(uid))
    return subprocess.run(["setpriv", f"--reuid={entry.pw_uid}", f"--regid={entry.pw_gid}", "--init-groups", "--", *argv],
                          capture_output=True, text=True, timeout=60)


def cmd_launch(uid, provider, app_id):
    center = app_center()
    ids = installed_ids(center, uid, provider)
    match = next((item for item in ids if item == app_id or item.startswith(app_id + "@")), None)
    if not match:
        raise Failed(f"{provider}: {app_id} not installed for {uid}")
    started = time.monotonic()
    center.rpc(uid, "AppCenterRpc.launch", {"provider": provider, "appId": match}, timeout=180000)
    result = {"launched": match, "launchMs": round((time.monotonic() - started) * 1000)}
    if provider == "store":
        # A window load resolves the app root, which mounts the image (AppBackendService.resolveApp).
        # B has no desktop over SSH, so open the root the same way the app server does.
        started = time.monotonic()
        opened = system_rpc(uid, "CreationRpc.openAppRoot", {"appId": app_id})
        result["openRootMs"] = round((time.monotonic() - started) * 1000)
        if not (opened or {}).get("image"):
            raise Failed(f"store: {app_id} root for {uid} is not a mounted image: {json.dumps(opened)[:300]}")
        deadline = time.monotonic() + 30
        while not mounts_for(uid, app_id) and time.monotonic() < deadline:
            time.sleep(1)
        mounts = mounts_for(uid, app_id)
        if not mounts:
            raise Failed(f"store: {app_id} launched for {uid} but no image is mounted")
        listing = as_user(uid, ["ls", os.path.join(RUN, str(uid), mounts[-1])])
        if listing.returncode != 0 or not listing.stdout.strip():
            raise Failed(f"store: {uid} cannot read its own mounted {app_id}: {listing.stderr.strip()[-200:]}")
        result["mount"] = mounts[-1]
    return result


def private_images(uid, app_id):
    data = user_dirs(uid).get("XDG_DATA_HOME") or f"/var/lib/appmage/users/{uid}/data"
    root = os.path.join(data, "appmage", "apps", app_id, "versions")
    found = []
    for directory, _, files in os.walk(root):
        found += [os.path.join(directory, name) for name in files if name == "image.erofs"]
    return found


def cmd_store(app_id, uids):
    payloads, pins, accounts = [], 0, 0
    if os.path.isdir(CONTENT):
        for directory, dirs, files in os.walk(CONTENT):
            payloads += [os.path.join(directory, name) for name in files if name == "payload"]
            pins += sum(1 for name in files + dirs if name.startswith("pin-"))
    images = {uid: private_images(uid, app_id) for uid in uids}
    return {"payloads": len(payloads), "pins": pins,
            "deviceBytes": du([CONTENT])["total"] if os.path.isdir(CONTENT) else 0,
            "privateImages": {uid: len(paths) for uid, paths in images.items()},
            "privateImageBytes": {uid: du(paths)["total"] if paths else 0 for uid, paths in images.items()},
            "mounts": {uid: mounts_for(uid, app_id) for uid in uids}, "fsUsed": fs_used()}


def probe(uid, argv, path):
    """denied only for a permission error on a path that exists; a missing path proves nothing."""
    if not os.path.lexists(path):
        return "absent"
    done = as_user(uid, argv)
    if done.returncode == 0:
        return "READABLE"
    return "denied" if "Permission denied" in done.stderr else f"unclear: {done.stderr.strip()[-120:]}"


def cmd_privacy(uid_a, uid_b, app_id):
    a = user_dirs(uid_a)
    a_data = a.get("XDG_DATA_HOME") or f"/var/lib/appmage/users/{uid_a}/data"
    a_flatpak = a.get("FLATPAK_USER_DIR") or f"/var/lib/appmage/users/{uid_a}/data/flatpak"
    probes = {
        "deviceStoreList": ["ls", CONTENT],
        "deviceStoreFind": ["find", CONTENT, "-maxdepth", "3"],
        "aStoreRecords": ["cat", os.path.join(a_data, "appmage", "store", "installs.json")],
        "aAppState": ["ls", os.path.join(a_data, "appmage", "apps")],
        "aAppData": ["ls", os.path.join(a_data, "appmage", "app-data")],
        "aMounts": ["ls", os.path.join(RUN, str(uid_a))],
        "aFlatpak": ["ls", os.path.join(a_flatpak, "app")],
    }
    for index, root in enumerate(container_roots(uid_a)):
        probes[f"aBoxStore{index}"] = ["ls", root]
    results = {name: probe(uid_b, argv, argv[1]) for name, argv in probes.items()}
    # Enumeration through the supported entry point: B's own Store list never shows A's installs.
    center = app_center()
    b_store = installed_ids(center, uid_b, "store")
    a_only = sorted(set(installed_ids(center, uid_a, "store")) - set(b_store))
    if not a_only:
        raise Failed("privacy check needs a Store app only A installed")
    # An install may legitimately have no such path yet (no Flatpak, no app data), except these.
    required = {"aStoreRecords", "aAppState", "aMounts"} | ({"deviceStoreList", "deviceStoreFind"} if policy.is_enabled("store") else set())
    wrong = {name: value for name, value in results.items() if value != "denied" and (value != "absent" or name in required)}
    if wrong:
        raise Failed(f"B ({uid_b}) is not shut out: {json.dumps(wrong)}")
    return {"probes": results, "bStoreIds": b_store, "aOnlyIds": a_only}


def cmd_recovery(since):
    done = subprocess.run(["journalctl", "-b", "-u", "appmage-dbus-server.service", "-o", "cat", "--no-pager"],
                          capture_output=True, text=True, timeout=60)
    lines = [line for line in done.stdout.splitlines() if "recovery" in line.lower() or "app_image" in line]
    incomplete = [line for line in lines if "incomplete" in line.lower()]
    if incomplete:
        raise Failed(f"device content recovery incomplete: {incomplete[-1][-300:]}")
    leftovers = []
    if os.path.isdir(CONTENT):
        for directory, _, files in os.walk(CONTENT):
            leftovers += [os.path.join(directory, name) for name in files if name.endswith((".partial", ".tmp", ".intent"))]
    return {"recoveryLines": lines[-5:], "leftoverPartials": len(leftovers)}


def cmd_scan_check(uid, app_id):
    """Watch every directory of the device store with inotify while the app root is opened.

    A directory listing (getdents) raises IN_ACCESS on that directory (fs/readdir.c iterate_dir
    calls fsnotify_access). Opening the one grant/payload by name does not list anything.
    """
    import select
    libc = ctypes.CDLL(None, use_errno=True)
    in_access, in_open, in_isdir = 0x1, 0x20, 0x40000000
    fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
    if fd < 0:
        raise Failed("inotify unavailable")
    watched = {}
    try:
        # Collect first, then watch, then drop anything queued: our own walk is not the launch.
        for directory in [entry[0] for entry in os.walk(CONTENT)]:
            wd = libc.inotify_add_watch(fd, directory.encode(), in_access | in_open)
            if wd >= 0:
                watched[wd] = directory
        time.sleep(0.5)
        while select.select([fd], [], [], 0)[0]:
            os.read(fd, 65536)
        started = time.monotonic()
        system_rpc(uid, "CreationRpc.openAppRoot", {"appId": app_id})
        elapsed = round((time.monotonic() - started) * 1000)
        time.sleep(1)
        listings, opens = {}, 0
        while select.select([fd], [], [], 0)[0]:
            data = os.read(fd, 65536)
            offset = 0
            while offset < len(data):
                wd, mask, _, length = struct.unpack_from("iIII", data, offset)
                offset += 16 + length
                if mask & in_isdir and mask & in_access:
                    listings[watched.get(wd, "?")] = listings.get(watched.get(wd, "?"), 0) + 1
                elif mask & in_open:
                    opens += 1
    finally:
        os.close(fd)
    if listings:
        raise Failed(f"opening {app_id} listed device store directories: {sorted(listings)[:5]}")
    return {"watchedDirs": len(watched), "directoryListings": 0, "opens": opens, "openRootMs": elapsed}


def cmd_places(uid, username):
    """What the account has in each place outside its home that deleting it must clear."""
    from appmage_dbus_server import account_storage

    def state(path):
        if not os.path.lexists(path):
            return "absent"
        if os.path.isdir(path) and not os.path.islink(path):
            return "content" if os.listdir(path) else "empty"
        return "content"

    places = {}
    for relative, name, _ in account_storage.PLACES:
        path = f"/var/{relative}/{name.format(uid=uid, username=username)}"
        places[path] = state(path)
    for path in (f"/var/lib/systemd/linger/{username}", f"/var/lib/appmage/home-data/{uid}.json"):
        places[path] = state(path)
    try:
        with open("/var/lib/appmage/config/autologin.json", encoding="utf-8") as handle:
            login = json.load(handle)
        places["autologin"] = "content" if login.get("enabled") and login.get("username") == username else "absent"
    except (OSError, ValueError):
        places["autologin"] = "absent"
    return {"places": places}


def main(argv):
    if len(argv) < 2:
        sys.stderr.write(__doc__)
        return 2
    command, args = argv[1], argv[2:]
    try:
        if command == "policy":
            result = cmd_policy(args[0] if args else "")
        elif command == "install" and len(args) == 3:
            result = cmd_install(*args)
        elif command == "uninstall" and len(args) == 3:
            result = cmd_uninstall(*args)
        elif command == "launch" and len(args) == 3:
            result = cmd_launch(*args)
        elif command == "store" and len(args) >= 2:
            result = cmd_store(args[0], args[1:])
        elif command == "privacy" and len(args) == 3:
            result = cmd_privacy(*args)
        elif command == "recovery" and len(args) == 1:
            result = cmd_recovery(int(args[0]))
        elif command == "scan-check" and len(args) == 2:
            result = cmd_scan_check(*args)
        elif command == "places" and len(args) == 2:
            result = cmd_places(*args)
        else:
            sys.stderr.write(__doc__)
            return 2
        sys.stdout.write("RESULT " + json.dumps({"ok": True, **result}) + "\n")
        return 0
    except Exception as error:  # every failure is one RESULT line for the harness
        sys.stdout.write("RESULT " + json.dumps({"ok": False, "error": f"{type(error).__name__}: {str(error)[:800]}"}) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
