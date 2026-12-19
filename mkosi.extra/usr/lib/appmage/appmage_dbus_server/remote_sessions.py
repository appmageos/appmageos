"""Remote-session lifecycle implementation behind org.appmage.Root1."""

import json
import os
import pathlib
import pwd
import shutil
import subprocess
import time

import dbus

REMOTE_ROOT = pathlib.Path("/run/appmage/remote-sessions")


class RemoteSessionOperations:
    def __init__(self, service):
        self.service = service

    def validate_id(self, value):
        text = str(value)
        allowed = set(
            "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_."
        )
        if not text or len(text) > 128 or any(ch not in allowed for ch in text):
            raise dbus.exceptions.DBusException(
                "Invalid remote session id.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        return text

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
        if mode not in {"virtual", "shadow"}:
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
        if mode == "shadow" and not username:
            active_candidate = None
            if pathlib.Path("/run/user").is_dir():
                for user_run in sorted(pathlib.Path("/run/user").glob("*"), key=lambda p: int(p.name) if p.name.isdigit() else 99999):
                    if not user_run.is_dir() or not user_run.name.isdigit():
                        continue
                    uid_num = int(user_run.name)
                    sockets = [p for p in user_run.glob("wayland-*") if p.is_socket()]
                    if sockets and (user_run / "bus").is_socket():
                        try:
                            u_entry = pwd.getpwuid(uid_num)
                            is_greeter = u_entry.pw_name in {"greeter", "appmage-agent"}
                            active_candidate = (u_entry, sockets, is_greeter)
                            if not is_greeter:
                                break
                        except KeyError:
                            pass
            if not active_candidate:
                raise dbus.exceptions.DBusException(
                    "No active physical console display or greeter found to shadow.",
                    name="org.appmage.Root1.Error.NotFound",
                )
            u_entry, sockets, is_greeter = active_candidate
            latest_sock = max(sockets, key=lambda p: p.stat().st_mtime).name
            d.update(
                {
                    "sessionId": sid,
                    "mode": mode,
                    "username": None if is_greeter else u_entry.pw_name,
                    "uid": int(u_entry.pw_uid),
                    "gid": int(u_entry.pw_gid),
                    "waylandDisplay": latest_sock,
                    "consoleState": "login_screen" if is_greeter else "active_desktop",
                }
            )
            return d

        try:
            user = pwd.getpwnam(username)
        except KeyError:
            raise dbus.exceptions.DBusException(
                "Remote session user does not exist.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if pathlib.Path(user.pw_shell).name in {"nologin", "false"}:
            raise dbus.exceptions.DBusException(
                "Remote sessions require a regular user.",
                name="org.appmage.Root1.Error.NotAuthorized",
            )
        if mode == "shadow":
            runtime = pathlib.Path(f"/run/user/{user.pw_uid}")
            sockets = list(runtime.glob("wayland-*")) if runtime.is_dir() else []
            if not (runtime / "bus").is_socket() or not any(
                p.is_socket() for p in sockets
            ):
                raise dbus.exceptions.DBusException(
                    "The requested user has no active Wayland desktop to shadow.",
                    name="org.appmage.Root1.Error.NotFound",
                )
            d["waylandDisplay"] = max(
                (p for p in sockets if p.is_socket()), key=lambda p: p.stat().st_mtime
            ).name
        d.update(
            {
                "sessionId": sid,
                "mode": mode,
                "username": username,
                "uid": int(user.pw_uid),
                "gid": int(user.pw_gid),
            }
        )
        return d

    def session_dir(self, sid):
        return REMOTE_ROOT / self.validate_id(sid)

    def terminate_login_session(self, sid):
        result = subprocess.run(
            ["loginctl", "list-sessions", "--json=short"],
            text=True,
            capture_output=True,
            timeout=10,
            check=False,
        )
        try:
            sessions = json.loads(result.stdout) if result.returncode == 0 else []
        except json.JSONDecodeError:
            sessions = []
        matches = [
            str(x.get("session"))
            for x in sessions
            if x.get("tty") == f"appmage-remote/{sid}"
        ]
        for item in matches:
            subprocess.run(
                ["loginctl", "terminate-session", item],
                text=True,
                capture_output=True,
                timeout=30,
                check=False,
            )
        deadline = time.monotonic() + 10
        while matches and time.monotonic() < deadline:
            matches = [
                item
                for item in matches
                if subprocess.run(
                    ["loginctl", "show-session", item],
                    text=True,
                    capture_output=True,
                    timeout=5,
                    check=False,
                ).returncode
                == 0
            ]
            if matches:
                time.sleep(0.1)
        return not matches

    def cleanup_stale(self, current, username):
        if not username or not REMOTE_ROOT.exists():
            return
        for path in REMOTE_ROOT.glob("*/descriptor.json"):
            sid = path.parent.name
            if sid == current:
                continue
            try:
                d = json.loads(path.read_text())
            except Exception:
                continue
            if d.get("username") != username:
                continue
            for unit in (
                f"appmage-remote-media@{sid}.service",
                f"appmage-remote-input@{sid}.service",
                f"appmage-remote-session@{sid}.service",
            ):
                subprocess.run(
                    ["systemctl", "stop", unit],
                    text=True,
                    capture_output=True,
                    timeout=30,
                    check=False,
                )
            self.terminate_login_session(sid)
            shutil.rmtree(path.parent, ignore_errors=True)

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
        s.authorize(sender, "org.appmage.remote-session.control")
        d = self.validate_descriptor(raw)
        sid = d["sessionId"]
        directory = self.session_dir(sid)
        REMOTE_ROOT.mkdir(parents=True, exist_ok=True)
        os.chmod(REMOTE_ROOT, 0o711)
        directory.mkdir(parents=True, exist_ok=True)
        os.chmod(directory, 0o700)
        descriptor = directory / "descriptor.json"
        worker = directory / "worker.sock"
        self.cleanup_stale(sid, d.get("username"))
        d.update(
            {
                "descriptorPath": str(descriptor),
                "workerSocket": str(worker),
                "runtimeDir": str(directory),
            }
        )
        descriptor.write_text(json.dumps(d, indent=2))
        uid = d.get("uid") or d.get("loginUid")
        gid = d.get("gid") or d.get("loginGid")
        os.chown(directory, uid, gid)
        os.chmod(directory, 0o755)
        os.chown(descriptor, uid, gid)
        os.chmod(descriptor, 0o644)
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
        s.authorize(sender, "org.appmage.remote-session.control")
        sid = self.validate_id(sid)
        descriptor_path = self.session_dir(sid) / "descriptor.json"
        try:
            json.loads(descriptor_path.read_text())
        except Exception:
            pass
        for unit in (
            f"appmage-remote-media@{sid}.service",
            f"appmage-remote-input@{sid}.service",
            f"appmage-remote-session@{sid}.service",
        ):
            subprocess.run(
                ["systemctl", "stop", unit],
                text=True,
                capture_output=True,
                timeout=30,
                check=False,
            )
        if not self.terminate_login_session(sid):
            raise dbus.exceptions.DBusException(
                "Remote login session did not terminate.",
                name="org.appmage.Root1.Error.OperationFailed",
            )
        shutil.rmtree(self.session_dir(sid), ignore_errors=True)
        s.run_command(["/usr/lib/appmage/appmage-remote-wifi-powersave", "release", sid, "--final"], timeout=10)
        s.log.info("remote session %s closed", sid)
        return json.dumps({"ok": True, "sessionId": sid})

    def reconnect(self, sid, sender):
        """Replace only the one-peer media worker for a fresh browser peer."""
        s = self.service
        s.authorize(sender, "org.appmage.remote-session.control")
        raw_sid = str(sid)
        signaling_token = None
        turn_server = None
        rejoin = False
        if raw_sid.startswith("{"):
            try:
                parsed = json.loads(raw_sid)
                sid = parsed.get("sessionId", "")
                signaling_token = parsed.get("signalingToken")
                if isinstance(parsed.get("turnServer"), dict):
                    turn_server = parsed["turnServer"]
                rejoin = parsed.get("rejoin") is True
            except Exception:
                pass
        sid = self.validate_id(sid)
        descriptor_path = self.session_dir(sid) / "descriptor.json"
        try:
            d = json.loads(descriptor_path.read_text())
        except Exception as error:
            raise dbus.exceptions.DBusException(
                str(error), name="org.appmage.Root1.Error.NotFound"
            )
        if signaling_token:
            d["signalingToken"] = signaling_token
        if turn_server is not None:
            d["turnServer"] = turn_server
        if signaling_token or turn_server is not None:
            descriptor_path.write_text(json.dumps(d, indent=2))
        # A running worker is rejoined (2026-12-04): appmage-streamd builds a fresh webrtcbin
        # for a new browser peer itself. The manager asks for it only while the worker's
        # signaling link is up. A pre-login private worker is still replaced: that swap is part
        # of the login design (see remote-desktop-architecture.md).
        unit = f"appmage-remote-media@{sid}.service"
        prelogin = d.get("loginState") == "awaiting-credentials"
        started = time.monotonic()
        if rejoin and not prelogin and self.unit_active(unit):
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
        s.authorize(sender, "org.appmage.remote-session.control")
        sid = self.validate_id(sid)
        path = self.session_dir(sid) / "descriptor.json"
        try:
            d = json.loads(path.read_text())
            target = json.loads(str(target_json))
            d["displayTarget"] = target
            path.write_text(json.dumps(d, indent=2))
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
            d["waylandDisplay"] = wayland
            path.write_text(json.dumps(d, indent=2))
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
        self.service.authorize(sender, "org.appmage.remote-session.control")
        sessions = []
        if REMOTE_ROOT.exists():
            for item in REMOTE_ROOT.iterdir():
                try:
                    r = json.loads((item / "descriptor.json").read_text())
                    sessions.append(
                        {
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

    def switch_console_user(self, sender):
        self.service.authorize(sender, "org.appmage.remote-session.control")
        self._terminate_seat0_user_sessions()
        self.service.run_command(
            ["systemctl", "restart", "greetd.service"], timeout=15, check=False
        )
        return json.dumps({"ok": True, "message": "Console returned to login screen"})

    def logout_console_user(self, sender):
        self.service.authorize(sender, "org.appmage.remote-session.control")
        self._terminate_seat0_user_sessions()
        self.service.run_command(
            ["systemctl", "restart", "greetd.service"], timeout=15, check=False
        )
        return json.dumps({"ok": True, "message": "Console user logged out"})

    def lock_console_user(self, sender):
        self.service.authorize(sender, "org.appmage.remote-session.control")
        locked_any = False
        try:
            result = subprocess.run(
                ["loginctl", "list-sessions", "--json=short"],
                text=True,
                capture_output=True,
                timeout=5,
                check=False,
            )
            if result.returncode == 0:
                sessions = json.loads(result.stdout)
                for s in sessions:
                    uid = int(s.get("uid", 0))
                    user = s.get("user")
                    if uid >= 1000 and user:
                        subprocess.run(
                            ["systemctl", f"--machine={user}@.host", "--user", "start", "os-shell-lock.service"],
                            timeout=5,
                            check=False,
                        )
                        locked_any = True
        except Exception:
            pass
        subprocess.run(
            ["loginctl", "lock-sessions"],
            text=True,
            capture_output=True,
            timeout=5,
            check=False,
        )
        return json.dumps({"ok": True, "message": "Console locked" if locked_any else "Console already at login screen"})

    def reboot(self, sender):
        self.service.authorize(sender, "org.appmage.remote-session.control")
        self.service.run_command(["systemctl", "reboot"], timeout=15, check=False)
        return json.dumps({"ok": True, "message": "Reboot initiated"})

    def poweroff(self, sender):
        self.service.authorize(sender, "org.appmage.remote-session.control")
        self.service.run_command(["systemctl", "poweroff"], timeout=15, check=False)
        return json.dumps({"ok": True, "message": "Poweroff initiated"})

    def _terminate_seat0_user_sessions(self):
        try:
            result = subprocess.run(
                ["loginctl", "list-sessions", "--json=short"],
                text=True,
                capture_output=True,
                timeout=5,
                check=False,
            )
            if result.returncode == 0:
                sessions = json.loads(result.stdout)
                for s in sessions:
                    uid = int(s.get("uid", 0))
                    if uid >= 1000:
                        subprocess.run(
                            ["loginctl", "terminate-session", str(s.get("session", ""))],
                            timeout=10,
                            check=False,
                        )
                        if s.get("user"):
                            subprocess.run(
                                ["loginctl", "terminate-user", str(s["user"])],
                                timeout=10,
                                check=False,
                            )
        except Exception:
            pass

