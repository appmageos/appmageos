"""The Assistant's device-wide policy (user-home-persistence.md 1b).

/var/lib/appmage/ai-agent was mode 1777 and shared by every account: device settings, the default
permission policy, persistent approvals and the TTS cache sat side by side, writable by anyone.
Now only device policy lives there, root-owned and readable by all; per-user approvals and caches
live in each account's own state/cache. An administrator changes device policy through the
session agent's administrator window and this method (authorize_admin), never by writing the file.
"""

from __future__ import annotations

import json
import os
import pathlib
import tempfile

import dbus

POLICY_DIR = pathlib.Path("/var/lib/appmage/ai-agent")
FILES = {"settings": "settings.json", "permission-policy": "permission-policy.json"}
MAX_BYTES = 64 * 1024
ACTION = "org.appmage.system.configure"


def _invalid(message):
    return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.InvalidArgument")


def validate(name, payload_json):
    if name not in FILES:
        raise _invalid("Unknown Assistant device policy")
    if not isinstance(payload_json, str) or len(payload_json.encode()) > MAX_BYTES:
        raise _invalid("Assistant device policy is too large")
    try:
        value = json.loads(payload_json)
    except ValueError as error:
        raise _invalid("Assistant device policy is not JSON") from error
    if not isinstance(value, dict):
        raise _invalid("Assistant device policy must be an object")
    return value


class AiPolicyOperations:
    def __init__(self, service, directory=POLICY_DIR):
        self.service = service
        self.directory = pathlib.Path(directory)

    def set_policy(self, name, payload_json, sender):
        self.service.authorize_admin(sender, ACTION)
        value = validate(str(name), payload_json)
        self.directory.mkdir(parents=True, exist_ok=True)
        os.chmod(self.directory, 0o755)
        target = self.directory / FILES[name]
        fd, temporary = tempfile.mkstemp(prefix=f".{FILES[name]}.", dir=self.directory)
        try:
            with os.fdopen(fd, "w") as output:
                json.dump(value, output, indent=2)
                output.flush()
                os.fsync(output.fileno())
            os.chmod(temporary, 0o644)
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return json.dumps({"ok": True, "name": name})
