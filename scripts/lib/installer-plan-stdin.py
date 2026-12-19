#!/usr/bin/env python3
"""Guest-side helper for scripts/lib/installer-e2e.sh it_create_plan_stdin.

Usage (as root, inside the live/installer system):
    python3 installer-plan-stdin.py erase <stable-id> <base64 profile JSON>  < password
    python3 installer-plan-stdin.py reinstall <stable-id> <retain|reset> <base64 profile JSON> \
        <password|recoveryKey>  < secret

The profile arrives without the secret; the secret is the whole of stdin
(one trailing newline stripped) and goes into the profile field named last
(reinstall: "recoveryKey" keeps an encrypted drive's files with this
computer's recovery key alone). It goes straight into the D-Bus call and is
never printed, logged or written. The plan JSON the installer returns holds
no password (appmage-installerd keeps it only in memory) and is printed.
"""
import base64
import json
import sys

import dbus


def main():
    if len(sys.argv) == 4 and sys.argv[1] == "erase":
        stable_id, mode, b64, field = sys.argv[2], None, sys.argv[3], "password"
    elif (len(sys.argv) == 6 and sys.argv[1] == "reinstall" and sys.argv[3] in ("retain", "reset")
          and sys.argv[5] in ("password", "recoveryKey")):
        stable_id, mode, b64, field = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
    else:
        print(__doc__, file=sys.stderr)
        return 2
    profile = json.loads(base64.b64decode(b64).decode())
    if not isinstance(profile, dict) or "password" in profile or "recoveryKey" in profile:
        print("profile must be an object without a password or recovery key", file=sys.stderr)
        return 2
    password = sys.stdin.read()
    if password.endswith("\n"):
        password = password[:-1]
    if not password:
        print("no secret on stdin", file=sys.stderr)
        return 2
    profile[field] = password
    api = dbus.Interface(
        dbus.SystemBus().get_object("org.appmage.Installer1", "/org/appmage/Installer1"),
        "org.appmage.Installer1",
    )
    try:
        if mode is None:
            plan = json.loads(str(api.CreateErasePlan(stable_id, json.dumps(profile), timeout=60)))
        else:
            plan = json.loads(str(api.CreateReinstallPlan(stable_id, mode, json.dumps(profile), timeout=120)))
    except dbus.DBusException as error:
        print(error.get_dbus_message(), file=sys.stderr)
        return 1
    finally:
        profile[field] = None
        password = None
    for private in [k for k in plan if k.startswith("_")]:
        plan.pop(private, None)
    print(json.dumps(plan, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
