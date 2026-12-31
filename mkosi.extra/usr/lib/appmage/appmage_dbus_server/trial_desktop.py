"""The desktop of a trial that runs in a container (cloud-try-compute-pool.md §9.7).

A virtual machine's screen is shown by its host. A container has none, so it streams a private desktop of its own, and
somebody has to sign the trial's account in there. The host's machine agent starts this in the guest
(appmage-trial-desktop open|reconnect|resize|close, what it has to know on standard input); nobody else can use it:

  - only root, in a container, whose Incus says that a host for trials made it (`user.appmage.trial-record`, which only
    the host can set). An installed computer, a live system, a virtual machine and a person's own container are refused;
  - only once root has put this start's provisioning plan in force: without it there is no policy and no desktop;
  - one session for the guest's whole life.

The sign-in is the ordinary one: PAM checks a password at the private desktop's own socket. The password is made for that
moment and replaced by one that nobody can type; the unit does that too, also when this program was killed.
"""
import http.client
import json
import logging
import os
import pathlib
import pwd
import re
import secrets
import socket
import subprocess
import time

from . import remote_state

log = logging.getLogger("trial-desktop")

ACCOUNT = "appmage"
STATE = pathlib.Path("/var/lib/appmage/provisioning")
SESSION_FILE = STATE / "trial-desktop.json"
FAILED_PLAN = STATE / "plan-failed.json"
# Written by appmage-provisioning.service at every start, in memory: a file from before a restart is gone.
PLAN_IN_FORCE = pathlib.Path("/run/appmage/provisioning/plan-in-force")
# There while the account is being signed in here; /etc/pam.d/appmage-remote asks for it (assert_signing_in).
SIGNING_IN = pathlib.Path("/run/appmage/provisioning/trial-signing-in")
CONTAINER_MARK = pathlib.Path("/run/systemd/container")
SYSTEMD = pathlib.Path("/run/systemd/private")
GUEST_API = "/dev/incus/sock"
RECORD_KEY = "user.appmage.trial-record"
RECORD = re.compile(r"[0-9a-f]{64}")
START_SECONDS = 15
PLAN_SECONDS = 180
SIGN_IN_SECONDS = 90
# After a log out the account is signed in again, but not without end.
SIGN_INS, SIGN_INS_SECONDS = 5, 600
# "No" for a moment (logind still closes the old session, the door is not open yet, a busy computer) is asked again this long.
TROUBLE_SECONDS = 60
LEFTOVER_SECONDS = 8    # after a log out a program that ignores the request to end gets this long
# The private desktop takes five answers before it closes its door (MAX_ATTEMPTS there): not more than four in that time.
REFUSED_PAUSE = 20
UNIT = "appmage-trial-desktop@{}.service"


class Refused(Exception):
    """`code` is one of the words the host knows (services/machines/container-desktops.js)."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class NotYet(Exception):
    """This look or this sign-in didn't work; that says nothing about the next one."""

    def __init__(self, pause=1):
        super().__init__("not yet")
        self.pause = pause


def guest_config(key, path=None):
    """What the host wrote for this guest, or None. Only Incus serves this socket, and only root can make one in /dev."""
    # unsigned-download: one short setting of this guest from a local socket; it is only compared, never run
    connection = http.client.HTTPConnection("incus", timeout=5)
    try:
        connection.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        connection.sock.settimeout(5)
        connection.sock.connect(str(path or GUEST_API))
        connection.request("GET", f"/1.0/config/{key}")
        answer = connection.getresponse()
        text = answer.read(4096).decode("utf-8", "replace").strip()
        return text if answer.status == 200 else None
    except (OSError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def assert_container():
    if os.geteuid() != 0:
        raise Refused("NOT_A_TRIAL", "Only root can do this.")
    if not CONTAINER_MARK.is_file():
        raise Refused("NOT_A_TRIAL", "This is not a container.")


def assert_trial_guest():
    assert_container()
    if not RECORD.fullmatch(guest_config(RECORD_KEY) or ""):
        raise Refused("NOT_A_TRIAL", "This is not the guest of a trial.")


def assert_signing_in():
    """The live system's account may use a remote desktop only now, and only here."""
    assert_trial_guest()
    if not SIGNING_IN.is_file():
        raise Refused("NOT_A_TRIAL", "Nobody is being signed in.")


def lock_account():
    """Nobody can type a password for the account from here on. Raises when that could not be done."""
    SIGNING_IN.unlink(missing_ok=True)
    subprocess.run(["usermod", "--password", "!", ACCOUNT], check=True, capture_output=True, timeout=30)


def give_id_range():
    """The range of user IDs that Boxes need. A live system gives it to this account at every start
    (ensure-default-homed-user), which a container skips. Without it everything but Boxes works: no reason to end a trial."""
    try:
        from .users import UserOperations
        UserOperations.allocate_subids(ACCOUNT)
    except Exception as error:  # noqa: BLE001
        log.warning("Boxes won't start in this trial: the account got no range of user IDs (%s)", type(error).__name__)


def _wait(ready, seconds, step=0.25):
    deadline = time.monotonic() + seconds
    while not ready():
        if time.monotonic() >= deadline:
            return False
        time.sleep(step)
    return True


def _systemctl(*args, timeout=60):
    """False also when it took too long: whoever needs to know asks what the unit does now."""
    try:
        return subprocess.run(["systemctl", *args], capture_output=True, text=True, timeout=timeout, check=False).returncode == 0
    except subprocess.TimeoutExpired:
        return False


def plan_failed():
    """This start's plan failed. The file stays on the disk, so one from before this start says nothing."""
    try:
        return FAILED_PLAN.stat().st_mtime >= CONTAINER_MARK.stat().st_mtime
    except FileNotFoundError:
        return False


class TrialDesktop:
    def __init__(self, remote):
        """`remote`: RemoteSessionOperations, the private desktops of this computer."""
        self.remote = remote
        self.leftover_since = None

    # ── what the host asks ──

    def open(self, asked):
        sid = self.remote.validate_id(asked.get("sessionId", ""))
        known = self._session()
        if known not in (None, sid):
            raise Refused("SESSION_TAKEN", "This guest already had its session.")
        address = asked.get("agentManagerUrl")
        if not isinstance(address, str) or not address.startswith(("https://", "http://")):
            raise Refused("BAD_REQUEST", "The address of the relay is missing.")
        directory = remote_state.session_dir(sid)
        with remote_state.locked(directory, "viewer"):
            if not directory.is_dir():
                return self._first(sid, directory, address, asked)
        return self.reconnect(asked)

    def _first(self, sid, directory, address, asked):
        self._keep(sid)
        agent = pwd.getpwnam("appmage-agent")
        descriptor = {
            **self.remote.validate_descriptor(json.dumps({"sessionId": sid, "mode": "virtual"})),
            "displayTarget": self._object(asked, "displayTarget") or {}, "policy": self._object(asked, "policy") or {},
            "agentManagerUrl": address, "signalingToken": self._text(asked, "signalingToken"), "turnServer": self._object(asked, "turnServer"),
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            # The login screen is never shown: the account is signed in here (appmage-remote-login-session.py).
            "signedInByRoot": True,
        }
        remote_state.prepare(directory, agent.pw_gid)
        with remote_state.locked(directory):
            remote_state.write(directory, descriptor)
        if not _systemctl("start", "--no-block", UNIT.format(sid)):
            raise Refused("NOT_STARTED", "The desktop could not be started.")
        return {"state": "starting"}

    def reconnect(self, asked):
        """A new viewer: the stream of the one before has ended when the new one starts."""
        sid = self._mine(asked)
        directory = remote_state.session_dir(sid)
        if not directory.is_dir():
            raise Refused("NOT_FOUND", "This session is not open.")
        news = {"signalingToken": self._text(asked, "signalingToken"), "turnServer": self._object(asked, "turnServer")}
        media = self.remote.units(sid)[0]
        with remote_state.locked(directory, "viewer"):   # one viewer after the other, and none during a log out
            if self._login_state(directory) == "authenticated":
                _systemctl("stop", media, timeout=10)
                if not self.remote.ended((media,)):
                    raise Refused("STREAM_NOT_ENDED", "The stream before this one could not be ended.")
            with remote_state.changing(directory) as descriptor:   # as it is now, not as it was before the stream ended
                state = descriptor.get("loginState")
                if state == "ended":
                    raise Refused("DESKTOP_ENDED", "The desktop of this session has ended.")
                descriptor.update({key: value for key, value in news.items() if value})
            # Whoever signs in again after a log out may have been killed; for a running unit this changes nothing.
            if not _systemctl("start", "--no-block", UNIT.format(sid)):
                raise Refused("NOT_STARTED", "The desktop could not be started.")
            if state != "authenticated":
                return {"state": "starting"}   # the sign-in is on its way and starts the stream with the new token
            if not _systemctl("start", media):
                raise Refused("NOT_STARTED", "The stream could not be started.")
            return {"state": "media-restarting"}

    @staticmethod
    def _login_state(directory):
        return remote_state.read(directory).get("loginState")

    def resize(self, asked):
        sid = self._mine(asked)
        if not remote_state.session_dir(sid).is_dir():
            raise Refused("NOT_FOUND", "This session is not open.")
        self.remote.resize(sid, json.dumps(self._object(asked, "displayTarget") or {}), None)
        return {"state": "resized"}

    def close(self, asked):
        """The session's id stays noted: no other one is opened in this guest."""
        sid = self._mine(asked)
        _systemctl("stop", UNIT.format(sid))
        if remote_state.session_dir(sid).is_dir():
            self.remote.close(sid, None)
        return {"state": "closed"}

    # ── the unit appmage-trial-desktop@<session> ──

    def run(self, sid):
        """Signs the account in, and again after a log out, until the session is closed. An end by itself is for good."""
        try:
            self._run(sid)
        except BaseException:
            directory = remote_state.session_dir(sid)
            if directory.is_dir():
                _systemctl("stop", *(self.remote.units(sid)))
                with remote_state.changing(directory) as descriptor:
                    descriptor["loginState"] = "ended"
            raise

    def _run(self, sid):
        directory = remote_state.session_dir(sid)
        if not _wait(lambda: PLAN_IN_FORCE.exists() or plan_failed(), PLAN_SECONDS) or plan_failed():
            raise Refused("NO_PLAN", "The provisioning plan is not in force.")
        give_id_range()
        desktop = self.remote.units(sid)[2]
        started, signed_in, trouble = False, [], None
        while directory.is_dir():
            pause = 1
            try:
                started = started or _systemctl("start", desktop)
                if not started:
                    raise NotYet
                self._look(directory, desktop, signed_in)
                trouble = None
            except (NotYet, OSError, ValueError, subprocess.SubprocessError) as no:
                if not directory.is_dir():
                    return
                trouble = trouble or time.monotonic()
                if time.monotonic() - trouble >= TROUBLE_SECONDS:
                    raise Refused("SIGN_IN_FAILED", "The account could not be signed in.") from None
                pause = no.pause if isinstance(no, NotYet) else 1
            time.sleep(pause)

    def _look(self, directory, desktop, signed_in):
        """One look at the desktop, with a sign-in when it waits for one. Raises Refused only for what stays so."""
        state = self._login_state(directory)
        if state not in ("awaiting-credentials", "authenticated"):
            raise Refused("SIGN_IN_FAILED", "The desktop did not start.")
        if self.remote.ended((desktop,)):   # only when systemd says so: no answer is not an end
            raise Refused("DESKTOP_ENDED", "The desktop has ended.")
        if state == "authenticated":
            return
        now = time.monotonic()
        signed_in[:] = [at for at in signed_in if now - at < SIGN_INS_SECONDS]
        if len(signed_in) >= SIGN_INS:
            raise Refused("TOO_MANY_SIGN_INS", "The account was signed in too often in a short time.")
        still_open = remote_state.sessions_of(pwd.getpwnam(ACCOUNT).pw_uid)
        if still_open:   # logind still closes the session before this one; the private desktop would refuse
            self.leftover_since = self.leftover_since or now
            if now - self.leftover_since >= LEFTOVER_SECONDS:
                for session in still_open:   # the visitor signed out, and nobody else uses this computer
                    subprocess.run(["loginctl", "kill-session", "--signal=KILL", session], capture_output=True, timeout=10, check=False)
            raise NotYet
        self.leftover_since = None
        self._sign_in(directory / "auth.sock")
        signed_in.append(now)

    @staticmethod
    def _sign_in(door):
        """A new password for each try. Raises NotYet when it was refused, and what the socket or a program raises."""
        if not door.is_socket():
            raise NotYet
        password = secrets.token_urlsafe(32)
        try:
            SIGNING_IN.touch(mode=0o600)
            subprocess.run(["chpasswd"], input=f"{ACCOUNT}:{password}\n", text=True, check=True, capture_output=True, timeout=30)
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
                connection.settimeout(SIGN_IN_SECONDS)
                connection.connect(str(door))
                connection.sendall((json.dumps({"username": ACCOUNT, "password": password}) + "\n").encode())
                for line in connection.makefile("r", encoding="utf-8"):
                    answer = json.loads(line)
                    if answer.get("type") == "auth-result":
                        if answer.get("ok") is not True:
                            raise NotYet(REFUSED_PAUSE)
                        return
            raise NotYet
        finally:
            lock_account()

    # ── small ones ──

    @staticmethod
    def _session():
        try:
            return json.loads(SESSION_FILE.read_text())["sessionId"]
        except FileNotFoundError:
            return None
        except (OSError, ValueError, KeyError, TypeError):
            raise Refused("SESSION_TAKEN", "The note of this guest's session can't be read.") from None

    @staticmethod
    def _keep(sid):
        STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
        temporary = SESSION_FILE.with_suffix(".new")
        with open(temporary, "w", encoding="utf-8") as out:
            json.dump({"sessionId": sid}, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, SESSION_FILE)

    def _mine(self, asked):
        sid = self.remote.validate_id(asked.get("sessionId", ""))
        if self._session() != sid:
            raise Refused("NOT_FOUND", "This guest has no such session.")
        return sid

    @staticmethod
    def _object(asked, key):
        value = asked.get(key)
        return value if isinstance(value, dict) else None

    @staticmethod
    def _text(asked, key):
        value = asked.get(key)
        return value if isinstance(value, str) else ""
