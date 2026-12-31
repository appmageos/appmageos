"""Remote-session lifecycle implementation behind org.appmage.Root1."""

import json
import os
import pathlib
import pwd
import re
import subprocess
import time

import dbus

from . import machine_agent, remote_state
from .people_sessions import lock_screens, people_sessions, shutdown_locks

REMOTE_ROOT = remote_state.ROOT
# A phone that reconnects in a loop can't fill the computer with workers.
MAX_INPUT_SESSIONS = 4
CGROUPS = pathlib.Path("/sys/fs/cgroup")
# How long a worker may take to end when asked, before it is killed. Its own unit gives it 5 s; closing has to be
# over before the portal gives up (20 s). A private desktop closes its programs, so it gets longer.
WORKER_STOP_SECONDS = 8
DESKTOP_STOP_SECONDS = 30
KILLED_SECONDS = 3
LOGIN_END_SECONDS = 10
# Long enough for "done" to reach whoever asked from far away before the network goes down.
POWER_DELAY_SECONDS = 3
# What the update is in while nothing is being written. Any other state, also a new one, refuses a restart.
QUIET_UPDATE = frozenset({"IDLE", "CHECKING", "AVAILABLE", "WAITING_FOR_POLICY", "READY_TO_RESTART", "TRIAL_BOOT",
                          "SUCCESS", "REVERTED", "FAILED", "CANCELLED"})
WORKER_STATUS = re.compile(r"link=(connected|retrying|refused) viewer=(yes|no)")


class RemoteSessionOperations:
    def __init__(self, service):
        self.service = service

    def validate_id(self, value):
        text = str(value)
        if not remote_state.valid_id(text):
            raise dbus.exceptions.DBusException(
                "Invalid remote session id.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        return text

    @staticmethod
    def not_shared(error):
        """A shared-screen refusal: the error's name is the reason, which the viewer puts into words."""
        return dbus.exceptions.DBusException(str(error), name=f"org.appmage.Root1.Error.{error.code}")

    def validate_descriptor(self, raw):
        try:
            d = json.loads(str(raw))
        except Exception:
            raise dbus.exceptions.DBusException(
                "Remote session descriptor must be JSON.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        sid = self.validate_id(d.get("sessionId", ""))
        mode = str(d.get("mode", "virtual"))
        if mode not in {"virtual", "shadow", "input"}:
            raise dbus.exceptions.DBusException(
                "Unsupported remote session mode.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        username = str(d.get("username") or "").strip()
        if mode == "virtual" and not username:
            agent = pwd.getpwnam("appmage-agent")
            d.update(
                {
                    "sessionId": sid,
                    "mode": mode,
                    "username": None,
                    "uid": None,
                    "gid": None,
                    "loginUid": int(agent.pw_uid),
                    "loginGid": int(agent.pw_gid),
                    "loginState": "awaiting-credentials",
                }
            )
            return d
        if mode == "virtual":
            # A private desktop begins at its login screen; nobody is signed in by a request.
            raise dbus.exceptions.DBusException(
                "A private desktop takes no user name; the person signs in.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if not username:
            raise self.not_shared(remote_state.NoName("A shared screen needs the name of the user whose desktop it may show."))
        try:
            user = pwd.getpwnam(username)
        except KeyError:
            raise dbus.exceptions.DBusException(
                "Remote session user does not exist.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if pathlib.Path(user.pw_shell).name in {"nologin", "false"} or username in remote_state.LOGIN_ACCOUNTS:
            raise dbus.exceptions.DBusException(
                "Remote sessions require a regular user.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        # Who is at the screen is read here, now; the caller only says who may be shown.
        # An input-only session follows the same rule and never has the login screen.
        allow_login_screen = mode == "shadow" and d.get("allowLoginScreen") is True
        try:
            target = remote_state.shared_screen(username, allow_login_screen)
        except remote_state.NotShared as error:
            raise self.not_shared(error)
        except Exception as error:
            self.service.log.error("who is at the screen could not be read: %s", error)
            raise dbus.exceptions.DBusException(
                "Who is signed in at the screen could not be read.",
                name="org.appmage.Root1.Error.ScreenUnknown",
            )
        # awaitsYes: it may show the login screen, so a desktop is shown only when the machine agent brings the yes
        # (remote_state.py share), whoever is at the screen now: somebody may have signed in since the agent looked.
        # sharedUser and allowLoginScreen stay with the session: every later decision uses them.
        d.update({"sessionId": sid, "mode": mode, "sharedUser": username, "allowLoginScreen": allow_login_screen, **target,
                  "awaitsYes": allow_login_screen})
        return d

    def session_dir(self, sid):
        return REMOTE_ROOT / self.validate_id(sid)

    @staticmethod
    def login_sessions(sid):
        """logind's sessions of a remote session: a list, or None when logind gave no clear answer."""
        try:
            result = subprocess.run(["loginctl", "list-sessions", "--json=short"], text=True, capture_output=True, timeout=5, check=False)
            sessions = json.loads(result.stdout) if result.returncode == 0 else None
            return None if sessions is None else [str(x["session"]) for x in sessions if x.get("tty") == f"appmage-remote/{sid}"]
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
            return None

    def terminate_login_session(self, sid):
        """End its login. True only when logind says that there is none (any more); no answer is not an answer."""
        matches = self.login_sessions(sid)
        for item in matches or []:
            try:
                subprocess.run(["loginctl", "terminate-session", item], text=True, capture_output=True, timeout=30, check=False)
            except (OSError, subprocess.SubprocessError):
                pass  # logind is asked below
        deadline = time.monotonic() + LOGIN_END_SECONDS
        while matches != [] and time.monotonic() < deadline:
            time.sleep(0.1)
            matches = self.login_sessions(sid)
        if matches != []:
            self.service.log.error("the login of remote session %s could not be ended (%s): it stays listed", sid,
                                   "logind does not answer" if matches is None else "still there")
        return matches == []

    def cleanup_stale(self, current, username, mode=None):
        """Close the user's sessions that the new one replaces.

        A desktop session (shadow, virtual) replaces every other one. Input-only sessions stand
        beside those: they replace none and none replaces them, only their number is limited.
        """
        if not username or not REMOTE_ROOT.exists():
            return
        stale = []
        for path in REMOTE_ROOT.glob("*/descriptor.json"):
            sid = path.parent.name
            if sid == current:
                continue
            try:
                d = remote_state.read(path.parent)
            except Exception:
                continue
            if d.get("username") != username:
                continue
            if (d.get("mode") == "input") == (mode == "input"):
                stale.append((str(d.get("createdAt") or ""), sid, path))
        if mode == "input":
            stale = sorted(stale)[: max(0, len(stale) - (MAX_INPUT_SESSIONS - 1))]
        for _, sid, path in stale:
            # One that does not end keeps its folder: it stays listed, and its sign stays.
            if self.stop_units(sid) and self.terminate_login_session(sid):
                remote_state.remove(path.parent)

    @staticmethod
    def units(sid):
        """The units of a session: the worker first, because it is what shows the screen to somebody."""
        return tuple(f"appmage-remote-{part}@{sid}.service" for part in ("media", "input", "session"))

    @staticmethod
    def ended(units):
        """Whether nothing of these units runs any more, or comes back by itself. Not known is "no": a unit can be
        "failed" while a process that could not be killed is still there, so its control group has the last word."""
        try:
            result = subprocess.run(["systemctl", "show", "-p", "ActiveState", "-p", "ControlGroup", *units],
                                    text=True, capture_output=True, timeout=5, check=False)
        except (OSError, subprocess.SubprocessError):
            return False
        blocks = [dict(line.split("=", 1) for line in block.splitlines() if "=" in line) for block in result.stdout.strip().split("\n\n")]
        if result.returncode != 0 or len(blocks) != len(units):
            return False
        for block in blocks:
            if block.get("ActiveState") not in ("inactive", "failed"):
                return False
            group = block.get("ControlGroup", "").strip("/")
            try:
                if group and "populated 0" not in (CGROUPS / group / "cgroup.events").read_text().splitlines():
                    return False
            except FileNotFoundError:
                pass  # removed with its last process
            except OSError:
                return False
        return True

    def stop_units(self, sid):
        """End a session's programs: asked first, then by force. True only when they have really ended."""
        media, broker, desktop = self.units(sid)
        for units, seconds in (((media, broker), WORKER_STOP_SECONDS), ((desktop,), DESKTOP_STOP_SECONDS)):
            self._systemctl("stop", *units, timeout=seconds)
            if self.ended(units):
                continue
            self.service.log.warning("remote session %s did not end when asked; ending it by force", sid)
            self._systemctl("kill", "--kill-whom=all", "--signal=SIGKILL", *units, timeout=5)
            self._systemctl("stop", "--no-block", *units, timeout=5)
            deadline = time.monotonic() + KILLED_SECONDS
            while not self.ended(units):
                if time.monotonic() >= deadline:
                    self.service.log.error("remote session %s could not be ended: it is still open and stays listed", sid)
                    return False
                time.sleep(0.1)
        return True

    @staticmethod
    def _systemctl(*args, timeout):
        """What it achieved is read from the units afterwards (ended)."""
        try:
            subprocess.run(["systemctl", *args], text=True, capture_output=True, timeout=timeout, check=False)
        except (OSError, subprocess.SubprocessError):
            pass

    def restart_user_portals(self, username, uid):
        try:
            u_entry = pwd.getpwnam(username) if username else pwd.getpwuid(int(uid))
            username = u_entry.pw_name
            uid = int(u_entry.pw_uid)
        except Exception:
            return
        runtime_dir = f"/run/user/{uid}"
        wayland_display = "wayland-1"
        try:
            candidates = sorted(
                pathlib.Path(runtime_dir).glob("wayland-*"),
                key=lambda path: path.stat().st_mtime,
            )
            sockets = [path.name for path in candidates if path.is_socket()]
            if sockets:
                wayland_display = sockets[-1]
        except Exception:
            pass
        environment = [
            f"HOME={runtime_dir}",
            f"XDG_CACHE_HOME={runtime_dir}/cache",
            f"XDG_RUNTIME_DIR={runtime_dir}",
            f"DBUS_SESSION_BUS_ADDRESS=unix:path={runtime_dir}/bus",
            f"WAYLAND_DISPLAY={wayland_display}",
            "XDG_CURRENT_DESKTOP=AppMageOS",
            "XDG_SESSION_TYPE=wayland",
        ]
        subprocess.run(
            [
                "runuser",
                "-u",
                username,
                "--",
                "env",
                *environment,
                "systemctl",
                "--user",
                "import-environment",
                "WAYLAND_DISPLAY",
                "XDG_CURRENT_DESKTOP",
                "XDG_SESSION_TYPE",
            ],
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
        subprocess.run(
            [
                "runuser",
                "-u",
                username,
                "--",
                "env",
                *environment,
                "systemctl",
                "--user",
                "restart",
                "xdg-desktop-portal-wlr.service",
                "xdg-desktop-portal.service",
            ],
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )

    def create(self, raw, sender):
        s = self.service
        # Always the server this computer enrolled with, as the machine agent does; an address in the request counts for nothing.
        manager = machine_agent.enrolled_manager()
        if not manager:
            raise dbus.exceptions.DBusException(
                "This computer is not in an account, so it takes no remote sessions.",
                name="org.appmage.Root1.Error.NotEnrolled",
            )
        d = {**self.validate_descriptor(raw), "agentManagerUrl": manager}
        sid = d["sessionId"]
        directory = self.session_dir(sid)
        descriptor = directory / "descriptor.json"
        worker = directory / "worker.sock"
        self.cleanup_stale(sid, d.get("username"), d["mode"])
        d.update(
            {
                "descriptorPath": str(descriptor),
                "workerSocket": str(worker),
                "runtimeDir": str(directory),
            }
        )
        uid = d.get("uid") or d.get("loginUid")
        gid = d.get("gid") or d.get("loginGid")
        remote_state.prepare(directory, gid)
        with remote_state.locked(directory):
            remote_state.write(directory, d)
        if d.get("mode") == "shadow" and uid:
            self.restart_user_portals(d.get("username"), uid)
        session = f"appmage-remote-session@{sid}.service"
        media = f"appmage-remote-media@{sid}.service"
        inp = f"appmage-remote-input@{sid}.service"
        if d["mode"] == "virtual":
            s.run_command(["systemctl", "start", session], timeout=60)
        s.run_command(["systemctl", "start", inp], timeout=30)
        s.run_command(["systemctl", "start", media], timeout=60)
        return json.dumps(
            {
                "ok": True,
                "state": "media-starting",
                "sessionId": sid,
                "descriptorPath": str(descriptor),
                "workerSocket": str(worker),
                "sessionUnit": session if d["mode"] == "virtual" else None,
                "inputUnit": inp,
                "mediaUnit": media,
            }
        )

    def close(self, sid, sender):
        s = self.service
        sid = self.validate_id(sid)
        if not self.stop_units(sid):
            raise self._failed("The remote session could not be ended. It is still open.")
        if not self.terminate_login_session(sid):
            raise dbus.exceptions.DBusException(
                "Remote login session did not terminate.",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        remote_state.remove(self.session_dir(sid))
        s.run_command(["/usr/lib/appmage/appmage-remote-wifi-powersave", "release", sid, "--final"], timeout=10)
        s.log.info("remote session %s closed", sid)
        return json.dumps({"ok": True, "sessionId": sid})

    def reconnect(self, sid, sender):
        """Replace only the one-peer media worker for a fresh browser peer."""
        s = self.service
        raw_sid = str(sid)
        signaling_token = None
        turn_server = None
        rejoin = False
        desktop_allowed = False
        if raw_sid.startswith("{"):
            try:
                parsed = json.loads(raw_sid)
                sid = parsed.get("sessionId", "")
                signaling_token = parsed.get("signalingToken")
                if isinstance(parsed.get("turnServer"), dict):
                    turn_server = parsed["turnServer"]
                rejoin = parsed.get("rejoin") is True
                desktop_allowed = parsed.get("desktopAllowed") is True
            except Exception:
                pass
        sid = self.validate_id(sid)
        directory = self.session_dir(sid)
        try:
            # Written also without news: from here the session waits its full time for a viewer again (viewer.rs).
            with remote_state.changing(directory) as d:
                if signaling_token:
                    d["signalingToken"] = signaling_token
                if turn_server is not None:
                    d["turnServer"] = turn_server
                # Every viewer needs a yes of its own: the agent brings it with this, or later when the login screen is shown.
                d["awaitsYes"] = d.get("allowLoginScreen") is True and not desktop_allowed
        except Exception as error:
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.NotFound"
            )
        # A running worker is rejoined (2026-12-04): appmage-streamd builds a fresh webrtcbin
        # for a new browser peer itself. The manager asks for it only while the worker's
        # signaling link is up. A pre-login private worker is still replaced: that swap is part
        # of the login design (see remote-desktop-architecture.md).
        unit = f"appmage-remote-media@{sid}.service"
        prelogin = d.get("loginState") == "awaiting-credentials"
        started = time.monotonic()
        # A viewer that waits for a yes never gets a running worker: that one may show the desktop already, by the yes
        # to the viewer before it, and reads awaitsYes only when it starts.
        if rejoin and not prelogin and not d["awaitsYes"] and self.unit_active(unit):
            state = "media-rejoined"
        else:
            s.run_command(["systemctl", "restart", unit], timeout=30)
            state = "media-restarting"
        # One line per reconnect with its duration: a slow step used to be findable only by
        # elimination (2026-12-04).
        s.log.info("remote session %s reconnect: %s in %.0f ms", sid, state, (time.monotonic() - started) * 1000)
        return json.dumps(
            {
                "ok": True,
                "sessionId": sid,
                "mode": d.get("mode"),
                "loginState": d.get("loginState"),
                "state": state,
            }
        )

    def unit_active(self, unit):
        result = subprocess.run(
            ["systemctl", "is-active", unit],
            capture_output=True, text=True, timeout=10, check=False,
        )
        return result.returncode == 0 and result.stdout.strip() == "active"

    def resize(self, sid, target_json, sender):
        s = self.service
        sid = self.validate_id(sid)
        directory = self.session_dir(sid)
        try:
            target = json.loads(str(target_json))
            with remote_state.changing(directory) as d:
                d["displayTarget"] = target
        except Exception as error:
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.OperationFailed"
            )
        if d.get("mode") != "virtual" or d.get("loginState") != "authenticated":
            return json.dumps(
                {
                    "ok": True,
                    "sessionId": sid,
                    "resizeApplied": True,
                    "restartRequired": False,
                }
            )
        username = d.get("username")
        uid = int(d.get("uid"))
        wayland = d.get("waylandDisplay")
        if not wayland:
            sockets = [
                p
                for p in pathlib.Path(f"/run/user/{uid}").glob("wayland-*")
                if p.is_socket()
            ]
            if not sockets:
                raise dbus.exceptions.DBusException(
                    "The remote session has no active Wayland display.",
                    name="org.appmage.Root1.Error.NotFound",
                )
            wayland = max(sockets, key=lambda p: p.stat().st_mtime).name
            with remote_state.changing(directory) as d:
                if d.get("loginState") == "authenticated":
                    d["waylandDisplay"] = wayland
        # Resize to the client's requested pixel target, not merely its CSS
        # box. RemoteDisplayTarget already bounds nativeWidth/nativeHeight.
        width = (
            max(
                320,
                min(
                    int(target.get("nativeWidth") or target.get("cssWidth") or 1280),
                    7680,
                ),
            )
            & ~1
        )
        height = (
            max(
                240,
                min(
                    int(target.get("nativeHeight") or target.get("cssHeight") or 720),
                    4320,
                ),
            )
            & ~1
        )
        prefix = [
            "runuser",
            "-u",
            username,
            "--",
            "env",
            f"XDG_RUNTIME_DIR=/run/user/{uid}",
            f"WAYLAND_DISPLAY={wayland}",
        ]
        doc = json.loads(s.run_command([*prefix, "wlr-randr", "--json"], timeout=10))
        outputs = doc.get("outputs", []) if isinstance(doc, dict) else doc
        output = next(
            (x for x in outputs if x.get("enabled")), outputs[0] if outputs else None
        )
        if not output or not output.get("name"):
            raise dbus.exceptions.DBusException(
                "The private compositor has no resizable output.",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        current = next((x for x in output.get("modes", []) if x.get("current")), None)
        if (
            current
            and int(current.get("width", 0)) == width
            and int(current.get("height", 0)) == height
        ):
            return json.dumps(
                {
                    "ok": True,
                    "sessionId": sid,
                    "resizeApplied": False,
                    "restartRequired": False,
                    "width": width,
                    "height": height,
                    "output": output["name"],
                }
            )
        s.run_command(
            [
                *prefix,
                "wlr-randr",
                "--output",
                output["name"],
                "--custom-mode",
                f"{width}x{height}",
            ],
            timeout=10,
        )
        # wf-recorder and rawvideoparse negotiate the capture geometry at
        # startup and required a worker restart. appmage-streamd adapts
        # live to PipeWire buffer format changes without tearing down WebRTC.
        is_streamd = (
            pathlib.Path("/etc/default/appmage-streamd").exists()
            or pathlib.Path("/usr/bin/appmage-streamd").exists()
        )
        if not is_streamd:
            s.run_command(
                ["systemctl", "restart", f"appmage-remote-media@{sid}.service"], timeout=15
            )
        return json.dumps(
            {
                "ok": True,
                "sessionId": sid,
                "resizeApplied": True,
                "restartRequired": not is_streamd,
                "width": width,
                "height": height,
                "output": output["name"],
            }
        )

    def list(self, sender):
        sessions = []
        if REMOTE_ROOT.exists():
            for item in REMOTE_ROOT.iterdir():
                try:
                    r = remote_state.read(item)
                    link, viewer = self.worker_status(item.name)
                    sessions.append(
                        {
                            "link": link,
                            "viewer": viewer,
                            "sessionId": r.get("sessionId"),
                            "mode": r.get("mode"),
                            "username": r.get("username"),
                            "uid": r.get("uid"),
                            "displayTarget": r.get("displayTarget"),
                            "createdAt": r.get("createdAt"),
                        }
                    )
                except Exception:
                    pass
        return json.dumps({"ok": True, "sessions": sessions})

    def here(self, sender):
        """The open sessions that show the caller's own desktop, for the sign on it. One whose programs have all ended
        shows nothing to anybody, so its folder alone keeps no sign; a reconnect starts them, and the sign, again."""
        uid = self.service.sender_uid(sender)
        sessions = []
        for item in sorted(REMOTE_ROOT.iterdir()) if REMOTE_ROOT.exists() else ():
            try:
                shown = remote_state.read(item)
            except (OSError, ValueError):
                continue
            if type(shown.get("uid")) is not int or shown["uid"] != uid:
                continue
            if self.ended(self.units(item.name)):
                continue
            link, viewer = self.worker_status(item.name)
            sessions.append({"sessionId": item.name, "mode": shown.get("mode"), "createdAt": shown.get("createdAt"),
                             "link": link, "viewer": viewer})
        return json.dumps({"ok": True, "sessions": sessions})

    @staticmethod
    def worker_status(sid):
        """What the session's worker says of itself (appmage-streamd, session/waiting.rs), or (None, None). Any
        program of its unit can say it, so it is for showing only and never decides anything."""
        try:
            result = subprocess.run(["systemctl", "show", "--value", "-p", "StatusText", f"appmage-remote-media@{sid}.service"],
                                    text=True, capture_output=True, timeout=5, check=False)
        except (OSError, subprocess.SubprocessError):
            return None, None
        said = WORKER_STATUS.fullmatch(result.stdout.removesuffix("\n"))
        return said.groups() if said else (None, None)

    def switch_console_user(self, sender):
        self._refuse_over_work()
        self._end_people_sessions()
        return json.dumps({"ok": True, "message": "Console returned to login screen"})

    def logout_console_user(self, sender):
        self._refuse_over_work()
        self._end_people_sessions()
        return json.dumps({"ok": True, "message": "Console user logged out"})

    def lock_console_user(self, sender):
        people = self._people_sessions()
        if not lock_screens(people):
            raise self._failed("The screen could not be locked.")
        return json.dumps({"ok": True, "message": "Console locked" if people else "Console already at login screen"})

    def reboot(self, sender):
        self._power("reboot")
        return json.dumps({"ok": True, "message": "Reboot initiated"})

    def poweroff(self, sender):
        self._power("poweroff")
        return json.dumps({"ok": True, "message": "Poweroff initiated"})

    def _power(self, verb):
        """Restarts or shuts down a moment later, so that the answer still gets out."""
        self._refuse_over_work(power=True)
        self.service.run_command(["systemd-run", "--collect", "--quiet", f"--on-active={POWER_DELAY_SECONDS}s",
                                  "--timer-property=AccuracySec=100ms", "systemctl", verb], timeout=15)

    def _refuse_over_work(self, power=False):
        """Whoever asks from far away sees no question, so nothing ends over somebody's unfinished work. The
        refusal says neither who nor what. The error's name is the reason; CommandExecutionService knows it."""
        unsaved, held = shutdown_locks()
        if unsaved:
            raise self._refused("UnsavedWork", "Somebody at this computer has unsaved work.")
        if power and self.service.system_update.state() not in QUIET_UPDATE:
            raise self._refused("UpdateRunning", "An update is being installed on this computer.")
        if power and held:
            raise self._refused("ShutdownHeld", "A program on this computer has to finish first.")

    @staticmethod
    def _refused(reason, message):
        return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{reason}")

    @staticmethod
    def _failed(message):
        return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.OperationFailed")

    def _people_sessions(self):
        """The sessions of people, not services. Raises when logind does not answer: that is not "nobody"."""
        try:
            return people_sessions()
        except (OSError, subprocess.SubprocessError, ValueError) as error:
            raise self._failed("The signed-in sessions could not be read.") from error

    def _end_people_sessions(self):
        """Ends them and shows the login screen. Raises when one of them could not be ended."""
        failed = False
        for s in self._people_sessions():
            for verb, name in (("terminate-session", s.get("session")), ("terminate-user", s.get("user"))):
                if not name:
                    continue
                try:
                    done = subprocess.run(["loginctl", verb, str(name)], text=True, capture_output=True, timeout=10, check=False)
                except (OSError, subprocess.SubprocessError):
                    failed = True
                    continue
                # Ending the session may already have ended the account's last one.
                gone = re.search(r"not known|no such|no session|not logged in", done.stderr or "", re.IGNORECASE)
                failed = failed or (done.returncode != 0 and not gone)
        self.service.run_command(["systemctl", "restart", "greetd.service"], timeout=15)
        if failed:
            raise self._failed("Not every session could be ended.")
