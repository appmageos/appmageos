"""The printers of this computer, which every account prints to.

Adding, removing and pausing one changes it for everybody, so it needs an administrator, like the other
settings of this computer. CUPS itself lets only root do it (mkosi.postinst leaves the administrators' group out
of its SystemGroup), so a program of an administrator can't do it unasked. Printing, one's own jobs and one's own
default printer need nothing from here: CUPS knows who asks.

Callers name an action and a printer; the programs and their options are fixed here.
"""
from __future__ import annotations

import json
import re
import subprocess

import dbus

NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}")
QUEUE = re.compile(r"[^-\s/#][^\s/#]{0,254}")  # a printer someone else added may have a freer name
JOB = re.compile(r"[^-\s/#][^\s/#]{0,240}-[0-9]{1,10}")
# Printers on a cable or the network. CUPS runs the program its scheme names, so no other scheme is taken.
URI = re.compile(r"(?:ipps?|usb|dnssd|socket|lpd|https?):[^\s\x00-\x1f]{1,1016}")
FIELDS = {
    "add": {"name": NAME, "uri": URI},
    "remove": {"name": QUEUE},
    "pause": {"name": QUEUE},
    "resume": {"name": QUEUE},
    "cancel-job": {"job": JOB},
    "restart-job": {"job": JOB},
}
COMMANDS = {
    "add": lambda r: ["/usr/bin/lpadmin", "-p", r["name"], "-E", "-v", r["uri"], "-m", "everywhere"],
    "remove": lambda r: ["/usr/bin/lpadmin", "-x", r["name"]],
    "pause": lambda r: ["/usr/bin/cupsdisable", r["name"]],
    "resume": lambda r: ["/usr/bin/cupsenable", r["name"]],
    "cancel-job": lambda r: ["/usr/bin/cancel", r["job"]],
    "restart-job": lambda r: ["/usr/bin/lp", "-i", r["job"], "-H", "restart"],
}
ENVIRONMENT = {"PATH": "/usr/bin", "LC_ALL": "C", "HOME": "/root"}


def error(kind, message):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{kind}")


def request_of(payload):
    try:
        request = json.loads(str(payload))
        fields = FIELDS[request.pop("action")]
        if set(request) != set(fields) or not all(isinstance(request[key], str) and shape.fullmatch(request[key]) for key, shape in fields.items()):
            raise ValueError
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        raise error("InvalidRequest", "This is not a request about a printer.") from None
    return request


class PrinterOperations:
    def __init__(self, service, run=subprocess.run):
        self.service, self._run = service, run

    def _program(self, command, timeout):
        try:
            return self._run(command, capture_output=True, text=True, errors="replace", timeout=timeout, check=False, env=ENVIRONMENT)
        except (OSError, subprocess.TimeoutExpired) as problem:
            raise error("Failed", f"The printing system did not answer: {type(problem).__name__}") from None

    def discover(self, _sender):
        """The printers CUPS finds on the cables and the network. It changes nothing."""
        found = []
        for line in self._program(["/usr/bin/lpinfo", "-v"], 30).stdout.splitlines():
            kind, _, uri = line.partition(" ")
            if kind in ("direct", "network") and URI.fullmatch(uri):
                found.append({"type": kind, "uri": uri})
        return json.dumps(found[:256])

    def manage(self, payload, sender):
        request = request_of(payload)
        action = json.loads(str(payload))["action"]
        result = self._program(COMMANDS[action](request), 60)
        done = result.returncode == 0
        self.service.log.event("info" if done else "error", "printers.changed" if done else "printers.change.failed",
                               f"Printers: {action} {'done' if done else 'failed'}.",
                               actorUid=self.service.sender_uid(sender), target=request.get("name") or request.get("job"),
                               **({} if done else {"detail": (result.stderr or result.stdout or "").strip()[:400]}))
        if not done:
            raise error("Failed", "The printing system refused the change.")
        return json.dumps({"ok": True})
