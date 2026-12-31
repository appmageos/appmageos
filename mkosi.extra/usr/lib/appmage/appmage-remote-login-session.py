#!/usr/bin/env python3
"""Authenticate and supervise one private AppMageOS Wayland session."""

import contextlib
import json
import os
import pathlib
import re
import socket
import stat
import subprocess
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from appmage_dbus_server import remote_state  # noqa: E402

HELPER = "/usr/lib/appmage/appmage-remote-pam-session"
MAX_ATTEMPTS = 5
DESKTOP_TIMEOUT_SECONDS = 30


def send(connection, payload):
    connection.sendall((json.dumps(payload, separators=(",", ":")) + "\n").encode())


def update_descriptor(directory, descriptor, username, uid, gid, wayland_display):
    descriptor.update({
        "username": username,
        "uid": uid,
        "gid": gid,
        "waylandDisplay": wayland_display,
        "loginState": "authenticated",
        "authenticatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    })
    remote_state.hand_over(directory, uid, gid, descriptor)


def return_to_greeter(directory, descriptor):
    """Return a logged-out private seat to its unauthenticated owner."""
    agent = __import__("pwd").getpwnam("appmage-agent")
    for key in (
        "username", "uid", "gid", "waylandDisplay", "authenticatedAt",
        "startupError", "failedAt",
    ):
        descriptor.pop(key, None)
    descriptor.update({
        "username": None,
        "uid": None,
        "gid": None,
        "loginUid": agent.pw_uid,
        "loginGid": agent.pw_gid,
        "loginState": "awaiting-credentials",
        "loggedOutAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    })
    remote_state.hand_over(directory, agent.pw_uid, agent.pw_gid, descriptor)


def record_startup_error(directory, message):
    with remote_state.changing(directory) as descriptor:
        descriptor["loginState"] = "startup-failed"
        descriptor["startupError"] = message
        descriptor["failedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def has_active_graphical_session(username):
    result = subprocess.run(
        ["loginctl", "list-sessions", "--json=short"],
        text=True, capture_output=True, timeout=5, check=False,
    )
    if result.returncode != 0:
        return False
    try:
        sessions = json.loads(result.stdout)
    except json.JSONDecodeError:
        return False
    return any(
        session.get("user") == username and session.get("class") == "user"
        for session in sessions
    )


def wait_for_wayland(process, runtime_dir):
    deadline = time.monotonic() + DESKTOP_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        if process.poll() is not None:
            return None, "The private desktop exited during startup"
        try:
            for candidate in sorted(runtime_dir.glob("wayland-*")):
                if stat.S_ISSOCK(candidate.stat().st_mode):
                    return candidate.name, None
        except OSError:
            pass
        time.sleep(0.25)
    return None, "The private desktop did not become ready in time"


def ask(args):
    """A question to the compositor. One that takes too long on a busy computer is an answer to ask again."""
    try:
        return subprocess.run(args, text=True, capture_output=True, timeout=3, check=False)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(args, 124, "", "The private desktop took too long to answer")


def configure_headless_output(uid, wayland_display, width, height):
    """Apply and verify the requested physical mode on the live headless output."""
    prefix = [
        "runuser", "-u", __import__("pwd").getpwuid(uid).pw_name, "--", "env",
        f"XDG_RUNTIME_DIR=/run/user/{uid}", f"WAYLAND_DISPLAY={wayland_display}",
    ]
    wanted = (int(width), int(height))
    deadline = time.monotonic() + 8
    last_error = "The private compositor did not expose a resizable output"
    while time.monotonic() < deadline:
        queried = ask([*prefix, "wlr-randr", "--json"])
        try:
            document = json.loads(queried.stdout) if queried.returncode == 0 else {}
            outputs = document.get("outputs", []) if isinstance(document, dict) else document
            output = next((item for item in outputs if item.get("enabled")), None)
        except (json.JSONDecodeError, TypeError, AttributeError):
            output = None
        if not output or not output.get("name"):
            last_error = queried.stderr.strip() or last_error
            time.sleep(0.25)
            continue

        result = ask(
            [*prefix, "wlr-randr", "--output", output["name"], "--custom-mode", f"{width}x{height}"])
        if result.returncode != 0:
            last_error = result.stderr.strip() or "Could not apply private desktop resolution"
            time.sleep(0.25)
            continue

        verified = ask([*prefix, "wlr-randr", "--json"])
        try:
            document = json.loads(verified.stdout)
            outputs = document.get("outputs", []) if isinstance(document, dict) else document
            active = next((item for item in outputs if item.get("name") == output["name"]), {})
            current = next((mode for mode in active.get("modes", []) if mode.get("current")), {})
            if (int(current.get("width", 0)), int(current.get("height", 0))) == wanted:
                return None
            last_error = (
                f"Private output {output['name']} remained at "
                f"{current.get('width', 0)}x{current.get('height', 0)} after requesting {width}x{height}"
            )
        except (json.JSONDecodeError, TypeError, ValueError, AttributeError):
            last_error = verified.stderr.strip() or "Could not verify private desktop resolution"
        time.sleep(0.25)
    return last_error


def issue_os_session_token(username):
    """The person's own session token, through the same path a local session
    uses: appmage-session-token run as that account, so the gateway
    issues it for the connection's own kernel UID. No root-forged capability."""
    result = subprocess.run(
        ["runuser", "-u", username, "--", "/usr/lib/appmage/appmage-session-token"],
        capture_output=True, text=True, timeout=30, check=False,
    )
    token = result.stdout.strip()
    if result.returncode == 0 and token:
        return token, None
    return None, "Could not acquire the private desktop session token from the gateway"


def start_desktop_services(username, uid, gid, wayland_display, session_token):
    runtime_dir = f"/run/user/{uid}"
    # Not as arguments: every account of the computer can read a command line.
    environment = {
        **os.environ,
        "XDG_RUNTIME_DIR": runtime_dir,
        "DBUS_SESSION_BUS_ADDRESS": f"unix:path={runtime_dir}/bus",
        "WAYLAND_DISPLAY": wayland_display,
        "XDG_CURRENT_DESKTOP": "AppMageOS",
        "XDG_SESSION_TYPE": "wayland",
        "APPMAGE_OS_SESSION_TOKEN": session_token,
    }
    prefix = ["setpriv", f"--reuid={uid}", f"--regid={gid}", "--init-groups"]
    reloaded = subprocess.run(
        [*prefix, "systemctl", "--user", "daemon-reload"],
        text=True, capture_output=True, timeout=5, check=False, env=environment,
    )
    if reloaded.returncode != 0:
        return reloaded.stderr.strip() or "Could not reload private desktop services"
    subprocess.run(
        [*prefix, "systemctl", "--user", "reset-failed"],
        text=True, capture_output=True, timeout=5, check=False, env=environment,
    )
    # The token travels in the environment: a command line can be read by every account.
    imported = subprocess.run(
        [*prefix, "systemctl", "--user", "import-environment", "WAYLAND_DISPLAY",
         "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "APPMAGE_OS_SESSION_TOKEN"],
        text=True, capture_output=True, timeout=5, check=False, env=environment,
    )
    if imported.returncode != 0:
        return imported.stderr.strip() or "Could not publish the private desktop environment"

    # Ensure the per-user backend runtime is running so /desktop does not 404
    subprocess.run(["systemctl", "start", f"user-session-server@{uid}.service"], check=False)

    restarted = subprocess.run(
        [*prefix, "systemctl", "--user", "restart", "xdg-desktop-portal.service",
         "xdg-desktop-portal-wlr.service"],
        text=True, capture_output=True, timeout=10, check=False, env=environment,
    )
    if restarted.returncode != 0:
        return restarted.stderr.strip() or "Could not start the private desktop capture portal"
    shell = subprocess.run(
        [*prefix, "systemctl", "--user", "restart", "appmage-desktop-shell.service"],
        text=True, capture_output=True, timeout=10, check=False, env=environment,
    )
    if shell.returncode != 0:
        return shell.stderr.strip() or "Could not start the private desktop shell"
    return None


def create_private_audio_sink(uid, gid, session_id):
    """Route a private desktop into a session-local sink, never host speakers."""
    runtime_dir = f"/run/user/{uid}"
    sink_name = "appmage_remote_" + re.sub(r"[^A-Za-z0-9_]", "_", session_id)
    prefix = [
        "setpriv", f"--reuid={uid}", f"--regid={gid}", "--init-groups", "env",
        f"XDG_RUNTIME_DIR={runtime_dir}",
        f"DBUS_SESSION_BUS_ADDRESS=unix:path={runtime_dir}/bus",
    ]
    loaded = subprocess.run(
        [*prefix, "pactl", "load-module", "module-null-sink", f"sink_name={sink_name}",
         f"sink_properties=device.description=AppMage_Remote_{session_id}"],
        text=True, capture_output=True, timeout=5, check=False,
    )
    if loaded.returncode != 0:
        return None, loaded.stderr.strip() or "Could not create isolated private audio sink"
    module_id = loaded.stdout.strip()
    selected = subprocess.run(
        [*prefix, "pactl", "set-default-sink", sink_name],
        text=True, capture_output=True, timeout=5, check=False,
    )
    if selected.returncode != 0:
        subprocess.run([*prefix, "pactl", "unload-module", module_id], check=False)
        return None, selected.stderr.strip() or "Could not select isolated private audio sink"
    return (prefix, module_id), None


def start_private_desktop(process, username, uid, gid, session_id, width, height, progress):
    """Everything between the right password and the desktop: (display, audio sink, error). A step that takes too
    long or can't run is an error like any other: the caller ends the desktop and tells the person."""
    wayland_display = audio_sink = None
    try:
        wayland_display, error = wait_for_wayland(process, pathlib.Path(f"/run/user/{uid}"))
        if not error:
            error = configure_headless_output(uid, wayland_display, width, height)
        if not error:
            progress("compositor", "Private Wayland compositor ready...")
            session_token, error = issue_os_session_token(username)
        if not error:
            progress("desktop", "Launching desktop shell...")
            audio_sink, error = create_private_audio_sink(uid, gid, session_id)
        if not error:
            error = start_desktop_services(username, uid, gid, wayland_display, session_token)
    except (OSError, subprocess.SubprocessError) as failure:
        # Not the exception's own text: it holds the command line.
        print(f"private desktop startup step failed: {type(failure).__name__}", file=sys.stderr, flush=True)
        error = "The private desktop took too long to start. Close this session and connect again."
    return wayland_display, audio_sink, error


def end_desktop(process):
    if process.poll() is not None:
        return
    os.killpg(process.pid, 15)
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, 9)
        process.wait(timeout=5)


def main():
    if len(sys.argv) != 2 or not remote_state.valid_id(sys.argv[1]):
        raise SystemExit("usage: appmage-remote-login-session SESSION_ID")
    session_id = sys.argv[1]
    session_dir = remote_state.session_dir(session_id)
    descriptor = remote_state.read(session_dir)
    target = descriptor.get("displayTarget") or {}
    # The headless output is a physical-pixel surface. On a scaled client,
    # cssWidth/cssHeight are logical pixels (for example 1536x864 on a 1080p
    # panel at 125%) and silently under-size the private desktop. Prefer the
    # normalized DPR-aware native dimensions supplied by OSPortal.
    width = str(max(320, min(int(target.get("nativeWidth") or target.get("width") or target.get("cssWidth") or 1280), 7680)) & ~1)
    height = str(max(240, min(int(target.get("nativeHeight") or target.get("height") or target.get("cssHeight") or 720), 4320)) & ~1)
    socket_path = session_dir / "auth.sock"
    socket_path.unlink(missing_ok=True)

    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(str(socket_path))  # root's own from here on: the folder is sticky
    agent = __import__("pwd").getpwnam("appmage-agent")
    os.chown(socket_path, 0, agent.pw_gid, follow_symlinks=False)
    os.chmod(socket_path, 0o660)
    listener.listen(1)

    attempts = 0
    while attempts < MAX_ATTEMPTS:
        connection, _ = listener.accept()
        with connection:
            request = connection.makefile("rb").readline(20 * 1024)
            try:
                payload = json.loads(request)
                username = str(payload.get("username") or "").strip()
                password = str(payload.get("password") or "")
                if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", username) or not password or len(password) > 16384:
                    raise ValueError("Enter a valid username and password")
            except Exception as error:
                send(connection, {"type": "auth-result", "ok": False, "error": str(error)})
                continue

            attempts += 1
            try:
                active = has_active_graphical_session(username)
            except subprocess.TimeoutExpired:  # not known is not "none": two desktops of one person don't work
                send(connection, {
                    "type": "auth-result", "ok": False,
                    "error": "The computer is busy. Try again in a moment.",
                    "attemptsRemaining": MAX_ATTEMPTS - attempts,
                })
                continue
            if active:
                send(connection, {
                    "type": "auth-result",
                    "ok": False,
                    "error": "This user already has an active desktop. Use View active desktop (Shadow) instead.",
                    "attemptsRemaining": MAX_ATTEMPTS - attempts,
                })
                continue
            # Consume the latest browser pixel target when login completes.
            target = remote_state.read(session_dir).get("displayTarget") or {}
            width = str(max(320, min(int(target.get("nativeWidth") or target.get("cssWidth") or target.get("width") or 1280), 7680)) & ~1)
            height = str(max(240, min(int(target.get("nativeHeight") or target.get("cssHeight") or target.get("height") or 720), 4320)) & ~1)
            process = subprocess.Popen(
                [HELPER, username, session_id, width, height],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                start_new_session=True,
            )
            process.stdin.write(password + "\n")
            process.stdin.close()
            password = ""
            response = process.stdout.readline().strip()
            if response == "VERIFIED":
                send(connection, {"type": "auth-progress", "step": "verified", "ok": True, "message": "Credentials verified, opening encrypted home..."})
                response = process.stdout.readline().strip()
            if not response.startswith("OK "):
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    end_desktop(process)
                detail = response.split(" ", 2)[-1] if response else "Authentication failed"
                send(connection, {"type": "auth-result", "ok": False, "error": detail, "attemptsRemaining": MAX_ATTEMPTS - attempts})
                time.sleep(min(2 ** attempts, 8))
                continue

            _, uid_text, gid_text, _pid_text = response.split(" ", 3)
            uid = int(uid_text)
            gid = int(gid_text)
            send(connection, {"type": "auth-progress", "step": "verified", "ok": True, "message": "Credentials verified, starting private desktop..."})
            wayland_display, audio_sink, startup_error = start_private_desktop(
                process, username, uid, gid, session_id, width, height,
                lambda step, message: send(connection, {"type": "auth-progress", "step": step, "ok": True, "message": message}),
            )
            if startup_error:
                print(f"private desktop startup failed: {startup_error}", file=sys.stderr, flush=True)
                end_desktop(process)
                record_startup_error(session_dir, startup_error)
                send(connection, {"type": "auth-result", "ok": False, "error": startup_error})
                return 1

            # Read again: a viewer that came back meanwhile has brought a new token.
            with remote_state.locked(session_dir):
                update_descriptor(
                    session_dir, remote_state.read(session_dir), username, uid, gid, wayland_display,
                )
            send(connection, {"type": "auth-result", "ok": True, "username": username})
            listener.close()
            socket_path.unlink(missing_ok=True)
            subprocess.run(["systemctl", "start", f"appmage-remote-input@{session_id}.service"], check=False)
            # Give the pre-login worker's main loop time to deliver the
            # authentication result over DTLS before replacing its media
            # pipeline with the authenticated user's PipeWire worker.
            time.sleep(0.5)
            subprocess.run(["systemctl", "restart", f"appmage-remote-media@{session_id}.service"], check=False)
            process.wait()
            if audio_sink:
                prefix, module_id = audio_sink
                subprocess.run([*prefix, "pactl", "unload-module", module_id], check=False)

            # PAM owns the authenticated compositor process. Its exit means
            # logout (or an equivalent session-ending failure), but the remote
            # seat itself is persistent. Hand the seat back to the greeter and
            # replace the authenticated capture/input workers without changing
            # the portal session ID used for reconnect.
            subprocess.run(["systemctl", "stop", f"appmage-remote-input@{session_id}.service"], check=False)
            media = f"appmage-remote-media@{session_id}.service"
            # In a trial's container root signs the account in again (trial_desktop.py): its viewer never sees a login screen.
            # "viewer" keeps a reconnect of the trial from starting the stream between these two steps.
            by_root = remote_state.read(session_dir).get("signedInByRoot") is True
            with remote_state.locked(session_dir, "viewer", 60) if by_root else contextlib.nullcontext():
                if by_root:
                    subprocess.run(["systemctl", "stop", media], check=False)
                with remote_state.locked(session_dir):
                    return_to_greeter(session_dir, remote_state.read(session_dir))
            if not by_root:
                subprocess.run(["systemctl", "restart", media], check=False)
            os.execv(sys.executable, [sys.executable, __file__, session_id])

    with remote_state.changing(session_dir) as descriptor:
        descriptor["loginState"] = "locked"
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
