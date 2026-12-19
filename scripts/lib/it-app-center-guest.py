#!/usr/bin/python3 -I
"""Installer e2e, App Center check, run as root inside the installed guest (it_assert_app_center).

Usage: it-app-center-guest.py <uid> list
       it-app-center-guest.py <uid> install <provider> [<appId>] [<query>]

Drives the same RPCs App Center's own page calls, in the person's own session (os-cfg rpc call --uid):
  list     every App Center provider's catalogue (each type/filter) lists without a provider error, and the
           account's Machines directory belongs to it (2026-12-17: root-owned users/1000 failed all Boxes).
  install  one app from a Box provider (android, windows, ubuntu, arch). A missing default Box is created the way
           the page's "Create a new Box" does (MachinesComponentRpc.createBox), then the app is installed,
           appears in App Center's installed list and the launcher registry, and launches.
Prints one "RESULT <json>" line; exit status 0 only when every check passed.
"""
import base64
import json
import os
import subprocess
import sys
import time

TASK_DEADLINE = int(os.environ.get("IT_APP_CENTER_TASK_TIMEOUT", "2400"))
DEFAULT_APPS = {"ubuntu": "hello", "arch": "tree", "flatpak": "com.github.tchx84.Flatseal"}
BOX_PROVIDERS = {"android", "windows", "ubuntu", "arch"}
DEFAULT_QUERY = {"android": "calculator", "windows": "notepad"}


class Failed(Exception):
    pass


def rpc(uid, method, params=None, timeout=120000):
    encoded = base64.urlsafe_b64encode(json.dumps(params or {}).encode()).decode().rstrip("=")
    args = ["os-cfg", "rpc", "call", method, "--uid", str(uid), "--app-id", "org.appmage.AppCenter",
            "--params-base64", encoded, "--timeout", str(timeout)]
    done = subprocess.run(args, capture_output=True, text=True, timeout=timeout / 1000 + 30)
    if done.returncode != 0:
        raise Failed(f"{method}: {(done.stderr or done.stdout).strip()[-400:]}")
    text = done.stdout.strip()
    return json.loads(text) if text else None


def wait_task(uid, task_id, what):
    deadline = time.monotonic() + TASK_DEADLINE
    last = None
    while time.monotonic() < deadline:
        tasks = rpc(uid, "TaskRunnerRpc.listTasks", {"taskId": task_id}) or []
        task = next((item for item in tasks if item.get("id") == task_id), None)
        if task:
            last = {key: task.get(key) for key in ("status", "phase", "progress", "message")}
            if task.get("status") in ("completed", "failed", "cancelled"):
                if task["status"] != "completed":
                    raise Failed(f"{what} task {task['status']}: {task.get('message')}")
                return task
        time.sleep(5)
    raise Failed(f"{what} task did not finish in {TASK_DEADLINE}s (last: {last})")


def machines_owner(uid):
    path = f"/var/lib/appmage/machines/users/{uid}"
    if not os.path.lexists(path):
        return {"path": path, "state": "absent"}
    info = os.lstat(path)
    state = "ok" if info.st_uid == int(uid) else f"owned-by-{info.st_uid}"
    return {"path": path, "state": state, "mode": oct(info.st_mode & 0o777)}


GENERATOR = "/usr/lib/systemd/user-environment-generators/61-appmage-flatpak-exports"


def flatpak_exports(uid):
    """The user manager (Wayfire, the shell's launchers) sees the account's real Flatpak exports."""
    import pwd
    name = pwd.getpwuid(int(uid)).pw_name
    shown = subprocess.run(["runuser", "-u", name, "--", "env", f"XDG_RUNTIME_DIR=/run/user/{uid}", "systemctl", "--user", "show-environment"],
                           capture_output=True, text=True, timeout=30).stdout
    env = dict(line.split("=", 1) for line in shown.splitlines() if "=" in line)
    want = env.get("FLATPAK_USER_DIR", "").rstrip("/") + "/exports/share"
    present = bool(env.get("FLATPAK_USER_DIR")) and want in env.get("XDG_DATA_DIRS", "").split(":")
    if not present and os.path.exists(GENERATOR):
        raise Failed(f"user manager XDG_DATA_DIRS lacks {want}: {env.get('XDG_DATA_DIRS')}")
    return {"present": present, "generatorInstalled": os.path.exists(GENERATOR)}


def check_list(uid):
    result = {"machines": machines_owner(uid), "providers": {}}
    if result["machines"]["state"] not in ("ok", "absent"):
        raise Failed(f"Machines directory not owned by the account: {result['machines']}")
    state = rpc(uid, "AppCenterRpc.getState")
    providers = [item.get("id") for item in (state or {}).get("providers", []) if item.get("id")]
    if not providers:
        raise Failed("App Center reported no providers")
    problems = []
    for provider in providers:
        try:
            listed = rpc(uid, "AppCenterRpc.browse", {"provider": provider, "limit": 20}, timeout=180000) or {}
        except Failed as error:
            problems.append(f"{provider}: {error}")
            continue
        errors = listed.get("providerErrors") or []
        result["providers"][provider] = {"apps": len(listed.get("apps") or []), "errors": errors,
                                         "setup": bool(listed.get("catalogSetup"))}
        if errors:
            problems.append(f"{provider}: {errors}")
    if problems:
        result["problems"] = problems
        raise Failed("; ".join(problems))
    return result


def pick_app(uid, provider, app_id, query):
    if app_id:
        return app_id
    app_id = DEFAULT_APPS.get(provider)
    if app_id:
        return app_id
    listed = rpc(uid, "AppCenterRpc.browse", {"provider": provider, "query": query or DEFAULT_QUERY.get(provider, ""), "limit": 10},
                 timeout=180000) or {}
    apps = [item for item in listed.get("apps") or [] if not item.get("installed")]
    return apps[0]["id"] if apps else None


def check_install(uid, provider, app_id=None, query=None):
    steps = {}
    app_id = pick_app(uid, provider, app_id, query)
    plan = rpc(uid, "AppCenterRpc.planInstall", {"provider": provider, "appId": app_id}, timeout=180000) if app_id else None
    setup = (plan or {}).get("catalogSetup")
    if provider in BOX_PROVIDERS and (setup or not app_id):
        # The page's "Create a new Box": the provider's default Box, created on a click.
        created = rpc(uid, "MachinesComponentRpc.createBox", {"profile": provider}, timeout=180000)
        steps["createBox"] = {"taskId": created.get("taskId")}
        wait_task(uid, created["taskId"], f"{provider} Box creation")
        app_id = pick_app(uid, provider, app_id, query)
        if not app_id:
            raise Failed(f"{provider}: no app listed after the Box was created")
        plan = rpc(uid, "AppCenterRpc.planInstall", {"provider": provider, "appId": app_id}, timeout=180000)
    if not app_id:
        raise Failed(f"{provider}: no app to install")
    if not plan or not plan.get("executable") or (provider in BOX_PROVIDERS and not plan.get("box")):
        raise Failed(f"{provider}: plan for {app_id} not executable: {json.dumps(plan)[:400]}")
    box = plan.get("box") or {}
    steps["plan"] = {"appId": app_id, "box": box.get("name"), "create": box.get("create")}
    params = {"provider": provider, "appId": app_id}
    if box.get("id"):
        params["box"] = box["id"]
    digest = (plan.get("transaction") or {}).get("digest")
    if digest:
        params["approved"] = digest
    started = rpc(uid, "AppCenterRpc.install", params, timeout=180000) or {}
    if started.get("taskId"):
        wait_task(uid, started["taskId"], f"{provider} install of {app_id}")
    installed = rpc(uid, "AppCenterRpc.listInstalled", {"provider": provider}) or []
    rows = installed if isinstance(installed, list) else installed.get("apps", [])
    match = next((row for row in rows if row.get("id") == app_id or str(row.get("id", "")).startswith(app_id + "@")), None)
    if not match:
        raise Failed(f"{provider}: {app_id} not in App Center's installed list after install")
    steps["installed"] = match.get("id")
    registry = json.dumps(rpc(uid, "DesktopAppRegistryRpc.listApps") or [])
    name = (match.get("name") or app_id).lower()
    if name not in registry.lower() and app_id.lower() not in registry.lower():
        raise Failed(f"{provider}: {app_id} installed but not in the launcher registry")
    steps["launcher"] = True
    if provider == "flatpak":
        steps["userManagerExports"] = flatpak_exports(uid)
    rpc(uid, "AppCenterRpc.launch", {"provider": provider, "appId": match["id"]}, timeout=180000)
    steps["launched"] = True
    return steps


def main(argv):
    if len(argv) < 3 or not argv[1].isdigit():
        sys.stderr.write(__doc__)
        return 2
    uid, command = argv[1], argv[2]
    try:
        if command == "list":
            result = check_list(uid)
        elif command == "install" and len(argv) >= 4:
            result = check_install(uid, argv[3], argv[4] if len(argv) > 4 and argv[4] else None, argv[5] if len(argv) > 5 else None)
        else:
            sys.stderr.write(__doc__)
            return 2
        sys.stdout.write("RESULT " + json.dumps({"ok": True, **result}) + "\n")
        return 0
    except (Failed, subprocess.TimeoutExpired, json.JSONDecodeError) as error:
        sys.stdout.write("RESULT " + json.dumps({"ok": False, "error": str(error)[:800]}) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
