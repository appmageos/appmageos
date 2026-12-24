"""An administrator's approval: root checks the password and opens the approval itself.

``SessionElevationAuthenticate(fd, request)``: the password arrives on a pipe, never as a string
argument. Root1 checks that the caller's account is an administrator, has PAM verify that account's
own password (password_check.py), and only then opens what the request names:

- ``scopes``: what the person was asked for. Each has its own lifetime; a scope the authorization
  table does not know opens nothing.
- ``digests`` (optional): the root jobs that were approved, each by its SHA-256 and run once. With
  the list, ``agent.run-privileged`` runs nothing else; without it, the approval is the short series
  the person allowed.

One attempt at a time for each account, and a growing wait after repeated wrong answers. This wait is
the limit for homed accounts; an account with a local password also has PAM's faillock.
"""
from __future__ import annotations

import json
import math
import os
import pwd
import re
import select
import stat
import threading
import time

import dbus

from . import authorization, owner_identity, password_check

SCOPE = re.compile(r"^[a-z][a-z0-9.-]{0,63}$")
DIGEST = re.compile(r"^[0-9a-f]{64}$")
MAX_SCOPES = 32
MAX_DIGESTS = 32
READ_SECONDS = 5
FREE_ATTEMPTS = 5
MAX_WAIT = 300
FORGET_SECONDS = 15 * 60  # quiet this long, the wrong answers no longer count


def _error(message, name="InvalidArgument"):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def parse(request):
    """(scopes, digests or None) of an approval request."""
    try:
        body = json.loads(str(request))
        scopes, digests = body["scopes"], body.get("digests")
        valid = (set(body) <= {"scopes", "digests"} and isinstance(scopes, list) and 1 <= len(scopes) <= MAX_SCOPES
                 and all(isinstance(scope, str) and SCOPE.match(scope) for scope in scopes)
                 and (digests is None or isinstance(digests, list) and len(digests) <= MAX_DIGESTS
                      and all(isinstance(digest, str) and DIGEST.match(digest) for digest in digests)))
    except (ValueError, KeyError, TypeError, AttributeError):
        valid = False
    if not valid:
        raise _error("Invalid approval request.")
    return scopes, digests


def read_secret(fd, seconds=READ_SECONDS):
    """Everything the other end of the pipe wrote before closing it, or None."""
    if not stat.S_ISFIFO(os.fstat(fd).st_mode):
        return None
    os.set_blocking(fd, False)
    poll, deadline, secret = select.poll(), time.monotonic() + seconds, b""
    poll.register(fd, select.POLLIN | select.POLLHUP)
    while True:
        left = deadline - time.monotonic()
        if left <= 0 or not poll.poll(left * 1000):
            return None
        try:
            chunk = os.read(fd, password_check.MAX_BYTES + 1)
        except BlockingIOError:
            continue
        if not chunk:
            return secret
        secret += chunk
        if len(secret) > password_check.MAX_BYTES:
            return None


class ElevationOperations:
    def __init__(self, service, verify=password_check.verify, clock=time.monotonic):
        self.service, self.verify, self.clock = service, verify, clock
        self.lock = threading.Lock()
        self.checking = set()   # accounts with an attempt under way
        self.wrong = {}         # uid -> (wrong answers in a row, not before, when the last was)

    def begin(self, password_fd, request, sender):
        """The checks that need no waiting; returns the work for a worker thread."""
        uid = self.service.sender_uid(sender)
        if not self.service.is_administrator(uid):
            self._audit("warning", uid, [], "not an administrator")
            raise authorization.refused("This account is not an administrator of this computer.")
        scopes, digests = parse(request)
        try:
            username = pwd.getpwuid(uid).pw_name
            account = owner_identity.resolve(uid)
        except (KeyError, owner_identity.IdentityUnavailable) as error:
            raise _error("This account can't be checked right now.", "OperationFailed") from error
        with self.lock:
            if uid in self.checking:
                raise _error("A password is already being checked.", "RateLimited")
            left = self.wrong.get(uid, (0, 0, 0))[1] - self.clock()
            if left > 0:
                # OSElevationService reads the number for the person's own words.
                raise _error(f"Too many attempts; try again in {math.ceil(left)} seconds.", "TooManyAttempts")
            self.checking.add(uid)
        try:
            fd = password_fd.take()
        except BaseException:
            self._finished(uid)
            raise

        def work():
            try:
                return self._check(fd, uid, username, account, scopes, digests)
            finally:
                os.close(fd)
                self._finished(uid)
        return work

    def _finished(self, uid):
        with self.lock:
            self.checking.discard(uid)

    def _check(self, fd, uid, username, account, scopes, digests):
        secret = read_secret(fd)
        if secret is None:
            raise _error("No password was received.")
        verdict = self.verify(username, secret)
        if verdict == password_check.UNAVAILABLE:
            self._audit("error", uid, scopes, verdict)
            raise _error("The password can't be checked right now.", "OperationFailed")
        if verdict != password_check.CORRECT:
            with self.lock:
                now = self.clock()
                count, _until, last = self.wrong.get(uid, (0, 0, now))
                count = 1 if now - last >= FORGET_SECONDS else count + 1
                wait = min(MAX_WAIT, 15 * 2 ** (count - FREE_ATTEMPTS)) if count >= FREE_ATTEMPTS else 0
                self.wrong[uid] = (count, now + wait, now)
            self._audit("warning", uid, scopes, verdict)
            raise _error("Authentication failed.", "BadSecret")
        with self.lock:
            self.wrong.pop(uid, None)
        opened = self.service.open_approval(uid, account, scopes, digests)
        self._audit("info", uid, sorted(opened), verdict)
        return json.dumps({"expiresAt": opened})

    def revoke(self, keep, sender):
        """Closes approvals; ``keep`` ({scope: expiry}) can only leave open or shorten."""
        try:
            keep = {str(scope): int(until) for scope, until in json.loads(str(keep)).items()}
        except (ValueError, TypeError, AttributeError) as error:
            raise _error("Invalid approval request.") from error
        self.service.narrow_approvals(self.service.sender_uid(sender), keep)
        return json.dumps({"ok": True})

    def _audit(self, level, uid, scopes, outcome):
        self.service.log.event(level, "elevation.password", f"Administrator approval: {outcome}",
                               actorUid=uid, scopes=",".join(scopes))
