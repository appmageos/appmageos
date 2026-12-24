"""The Assistant's commands as root, in its terminal.

RunAgentTerminal(payload) starts one root job whose stdin, stdout and stderr are
the caller's own terminal (a /dev/pts/N owned by the caller), the way sudo or
run0 works for a coding agent, without sudo:

- only the verified appmage-session-agent of an administrator may call it, with an
  approval root opened (authorization.py); an approval that names digests covers
  exactly those jobs, once each;
- polkit decides through ``org.appmage.agent.run-privileged`` (non-interactive,
  with the server-supplied ``appmage.session-agent`` detail);
- argv (never a shell string) or a whole bash script the user approved in full,
  pinned by its SHA-256 and stored root-only before it runs;
- hard exclusions are enforced here, not only in the session server: shells and
  command wrappers that would hide the real command, inline interpreter code,
  raw block devices, boot tooling, polkit, sudoers/PAM, and AppMage's own
  privilege chain (for scripts: the same targets and escalation programs);
- the job is a transient root unit (``systemd-run --wait``) with a runtime
  limit; the terminal is opened as a plain file (it never becomes the job's
  controlling terminal, so the user's shell keeps its own), and the user's side
  forwards Ctrl-C through SignalAgentTerminal;
- the exit status is written to /run/appmage/agent-root/status/<uid>/<id>.json
  (world-readable, holds only the status) for the waiting terminal job;
- every run is written to the journal audit trail with the caller's UID, the
  argv or the script's SHA-256, working directory and exit status.

The exclusions are defence in depth against a misled agent. They are not a
sandbox: a root command can do anything. The user approves each command (or a
short window of commands) with their password, seeing the exact argv or script.
"""
from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import stat as stat_module
import subprocess
import threading
import time

import dbus

from . import agent_jobs

SYSTEMD_RUN = "/usr/bin/systemd-run"
SYSTEMCTL = "/usr/bin/systemctl"
MAX_ARGS = 64
MAX_ARG_BYTES = 4096
MAX_TIMEOUT = 900

# Programs that would hide the real command from the person approving it, or
# that change the boot chain.
REFUSED_PROGRAMS = {
    "sh", "bash", "dash", "zsh", "fish", "ksh", "mksh", "csh", "tcsh", "busybox", "toybox",
    "su", "sudo", "doas", "pkexec", "run0", "runuser", "setpriv", "capsh",
    "env", "nohup", "setsid", "chroot", "nsenter", "unshare", "systemd-run", "machinectl",
    "script", "xargs", "nice", "ionice", "timeout", "stdbuf", "flock", "watch", "time",
    "bootctl", "kernel-install", "efibootmgr", "mkinitcpio", "dracut", "grub-install",
    "grub-mkconfig", "sbctl", "ukify", "systemd-sysext", "systemd-confext",
}
# Interpreters are fine with a script file; inline code would hide the command.
INLINE_CODE_FLAGS = {
    "python": {"-c"}, "python3": {"-c"}, "perl": {"-e", "-E"}, "ruby": {"-e"},
    "node": {"-e", "--eval", "-p", "--print"}, "bun": {"-e", "--eval", "-p", "--print"},
    "lua": {"-e"}, "php": {"-r"},
}
# Targets no agent command may name, anywhere in its arguments.
REFUSED_FRAGMENTS = (
    ("polkit", "polkit (the system's authorization service)"),
    ("/etc/sudoers", "sudoers"),
    ("sudoers.d", "sudoers"),
    ("/etc/pam.d", "PAM configuration"),
    ("appmage-dbus-server", "AppMage's privileged service"),
    ("appmage_dbus_server", "AppMage's privileged service"),
    ("org.appmage.root1", "AppMage's privileged service"),
    ("appmage-session-agent", "AppMage's session privilege agent"),
    ("appmage-pam-auth", "AppMage's password check"),
    ("dbus-1/system.d", "system bus policy"),
)
REFUSED_PATH_PREFIXES = (
    ("/boot", "the boot partition"),
    ("/efi", "the boot partition"),
    ("/dev/sd", "a raw disk"),
    ("/dev/nvme", "a raw disk"),
    ("/dev/mmcblk", "a raw disk"),
    ("/dev/vd", "a raw disk"),
    ("/dev/hd", "a raw disk"),
    ("/dev/xvd", "a raw disk"),
    ("/dev/dm-", "a raw disk"),
    ("/dev/mapper/", "a raw disk"),
    ("/dev/disk/", "a raw disk"),
    ("/dev/loop", "a raw disk"),
    ("/dev/md", "a raw disk"),
    ("/dev/mem", "kernel memory"),
    ("/dev/kmem", "kernel memory"),
    ("/dev/port", "kernel memory"),
    ("/proc/sysrq-trigger", "the kernel's emergency controls"),
)


def _error(message, name="InvalidArgument"):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


# Erasing a person's data is a person's own decision. This only gives a quick, clear answer: Root1
# recognises the job itself (agent_jobs.py), whatever the command looks like.
ERASE_FRAGMENTS = ("erase-kept", "removed-account-erase", "removedaccounterase", "lib/appmage/removed-accounts")
# Flags in between (`user -- delete`) still run it.
ACCOUNT_REMOVAL = re.compile(r"\buser(?:[\s'\",]+-[^\s'\",]*)*[\s'\",]+delete\b|\bappmage-userctl\b|\busermanage\b")
# The system's own tools destroy the home with the account; ours set it aside.
DESTROYS_HOME = re.compile(r"\bhomectl\b[^\n;|&]*\bremove\b|\buserdel\b[^\n;|&]*\s['\"]?(?:-[a-z]*r|--remove\b)"
                           r"|\bdeluser\b[^\n;|&]*--remove")


def erases_account(text):
    # As the shell reads it: joined lines, no quotes or backslashes.
    lowered = re.sub(r"[\"'\\]", "", text.replace("\\\n", "")).lower()
    return any(part in lowered for part in ERASE_FRAGMENTS) or bool(DESTROYS_HOME.search(lowered)) or (
        "erase" in lowered and bool(ACCOUNT_REMOVAL.search(lowered)))


def validate(argv, cwd, timeout):
    """Re-checks what the session agent already checked; returns normalized values."""
    argv = [str(arg) for arg in argv]
    if not argv or len(argv) > MAX_ARGS:
        raise _error(f"argv must have 1-{MAX_ARGS} entries")
    if any(not arg or len(arg.encode()) > MAX_ARG_BYTES or "\0" in arg for arg in argv):
        raise _error("argv entries must be non-empty, at most 4096 bytes, without NUL")
    program = argv[0]
    if ("/" in program and not program.startswith("/")) or ".." in program.split("/"):
        raise _error("the program must be a bare name or an absolute path")
    cwd = str(cwd)
    if not cwd.startswith("/") or ".." in cwd.split("/") or "\0" in cwd or len(cwd) > 1024:
        raise _error("the working directory must be an absolute path")
    timeout = int(timeout)
    if not 1 <= timeout <= MAX_TIMEOUT:
        raise _error(f"timeout must be 1-{MAX_TIMEOUT} seconds")
    return argv, cwd, timeout


def exclusion(argv):
    """The hard exclusion this argv hits, or None."""
    if erases_account(" ".join(argv)):
        return agent_jobs.PERSON_ONLY
    name = os.path.basename(argv[0]).lower()
    if name in REFUSED_PROGRAMS:
        return f"{name} is never run for the Assistant: it would hide or change what runs as root"
    base = name.rstrip("0123456789.")
    flags = INLINE_CODE_FLAGS.get(name) or INLINE_CODE_FLAGS.get(base)
    if flags and any(arg in flags for arg in argv[1:]):
        return f"inline {name} code is never run as root for the Assistant; save it as a script file first"
    for arg in argv:
        lowered = arg.lower()
        for fragment, what in REFUSED_FRAGMENTS:
            if fragment in lowered:
                return f"commands touching {what} are never run for the Assistant"
        # Paths may also appear as --opt=/dev/sda.
        for candidate in [lowered, *lowered.split("=")[1:]]:
            for prefix, what in REFUSED_PATH_PREFIXES:
                # /boot and /efi are directories: /bootstrap is not the boot partition.
                directory = prefix in ("/boot", "/efi")
                if candidate == prefix or candidate.startswith(prefix + "/" if directory else prefix):
                    return f"commands naming {what} ({arg}) are never run for the Assistant; use the Disks app"
    return None


SCRIPT_REFUSED_PROGRAMS = (
    "su", "sudo", "doas", "pkexec", "run0", "runuser", "setpriv", "capsh", "nsenter", "chroot", "machinectl",
    "systemd-run", "bootctl", "kernel-install", "efibootmgr", "mkinitcpio", "dracut", "grub-install",
    "grub-mkconfig", "sbctl", "ukify", "systemd-sysext", "systemd-confext",
)
MAX_SCRIPT_BYTES = 32768
MAX_TERMINAL_TIMEOUT = 6 * 3600
STATE_DIR = pathlib.Path("/run/appmage/agent-root")
SIGNALS = {"INT": "SIGINT", "TERM": "SIGTERM", "KILL": "SIGKILL"}
JOB_ID = re.compile(r"^[a-f0-9]{16,32}$")
TTY_PATH = re.compile(r"^/dev/pts/[0-9]{1,6}$")


def script_exclusion(script):
    """The hard exclusion a root script hits, or None (same rules as the session server)."""
    if erases_account(script):
        return agent_jobs.PERSON_ONLY
    lowered = script.lower()
    for fragment, what in REFUSED_FRAGMENTS:
        if fragment in lowered:
            return f"scripts touching {what} are never run for the Assistant"
    for program in SCRIPT_REFUSED_PROGRAMS:
        if re.search(rf"(^|[\s;&|(`'\"/]){re.escape(program)}($|[\s;&|)`'\"])", lowered, re.M):
            return f"{program} is never run in an Assistant root script"
    for token in re.split(r"[\s;&|()<>`'\"=]+", lowered):
        for prefix, what in REFUSED_PATH_PREFIXES:
            directory = prefix in ("/boot", "/efi")
            if token == prefix or token.startswith(prefix + "/" if directory else prefix):
                return f"scripts naming {what} ({token}) are never run for the Assistant; use the Disks app"
    return None


def job_digest(argv=None, script=None):
    """What an approval of one root job names: the SHA-256 of the script, or of the exact argv
    (PrivilegedCommand.js rootJobDigest makes the same)."""
    text = script if script is not None else "\0".join(["argv", *argv])
    return hashlib.sha256(text.encode()).hexdigest()


def normalize_script(script):
    text = str(script).replace("\r\n", "\n").replace("\r", "\n").rstrip() + "\n"
    if not text.strip():
        raise _error("the script is empty")
    if "\0" in text or len(text.encode()) > MAX_SCRIPT_BYTES:
        raise _error(f"the script must be at most {MAX_SCRIPT_BYTES} bytes, without NUL")
    return text


def check_tty(path, uid, stat=os.stat):
    """The terminal must be a pseudo-terminal the caller owns."""
    if not isinstance(path, str) or not TTY_PATH.match(path):
        raise _error("the terminal must be /dev/pts/N")
    info = stat(path)
    if not stat_module.S_ISCHR(info.st_mode) or info.st_uid != uid:
        raise _error("the terminal is not the caller's own", "NotAuthorized")
    return path


class AgentCommandOperations:
    def __init__(self, service, runner=subprocess.run, spawn=None, state_dir=STATE_DIR, stat=os.stat):
        self.service = service
        self.runner = runner
        self.state_dir = pathlib.Path(state_dir)
        self.stat = stat
        self.jobs = {}  # id -> {"uid", "unit"}
        self.lock = threading.Lock()
        # Waits for the job off the D-Bus loop.
        self.spawn = spawn or (lambda target: threading.Thread(target=target, name="agent-root-job", daemon=True).start())

    def start(self, payload, sender):
        """Validates, authorizes and starts a root job on the caller's terminal; returns at once."""
        uid = self.service.sender_uid(sender)
        try:
            request = json.loads(payload)
            if not isinstance(request, dict):
                raise ValueError("payload must be an object")
            job_id = str(request.get("id", ""))
            if not JOB_ID.match(job_id):
                raise ValueError("invalid job id")
            cwd = str(request.get("cwd") or "/")
            timeout = int(request.get("timeout", 120))
            if not cwd.startswith("/") or ".." in cwd.split("/") or "\0" in cwd or len(cwd) > 1024:
                raise ValueError("the working directory must be an absolute path")
            if not 1 <= timeout <= MAX_TERMINAL_TIMEOUT:
                raise ValueError(f"timeout must be 1-{MAX_TERMINAL_TIMEOUT} seconds")
        except (ValueError, TypeError) as exc:
            raise _error(str(exc))
        tty = check_tty(request.get("tty"), uid, self.stat)
        script = request.get("script")
        if script:
            text = normalize_script(script)
            digest = job_digest(script=text)
            if digest != str(request.get("sha256", "")):
                raise _error("the script is not the one that was approved (SHA-256 differs)", "NotAuthorized")
            refused = script_exclusion(text)
            what = {"script_sha256": digest}
            argv = None
        else:
            argv, cwd, _ = validate(request.get("argv") or [], cwd, min(timeout, MAX_TIMEOUT))
            refused = exclusion(argv)
            digest = job_digest(argv=argv)
            what = {"argv": json.dumps(argv)[:2000]}
            text = None
        if refused:
            self.service.log.event("warning", "agent.privileged.refused", refused, actorUid=uid, **what)
            raise _error(refused, "NotAuthorized")
        if not pathlib.Path(cwd).is_dir():
            raise _error(f"working directory {cwd} does not exist")
        with self.lock:
            if job_id in self.jobs:
                raise _error("this job id is already in use")
            if not self.service.spend_root_job(uid, digest):
                self.service.log.event("warning", "agent.privileged.refused", "not the approved job", actorUid=uid, **what)
                raise _error("This command is not the one that was approved.", "NotAuthorized")
            unit = f"{agent_jobs.UNIT_PREFIX}{job_id}"
            self.jobs[job_id] = {"uid": uid, "unit": unit}
        command = [SYSTEMD_RUN, "--wait", "--collect", "--quiet", "--service-type=exec",
                   f"--unit={unit}", f"--working-directory={cwd}",
                   f"--description=AppMage Assistant root job (uid {uid})",
                   "-p", f"RuntimeMaxSec={timeout}",
                   "-p", f"StandardInput=file:{tty}", "-p", f"StandardOutput=file:{tty}", "-p", f"StandardError=file:{tty}",
                   "--setenv=TERM=xterm-256color",
                   # os-cfg then says it is the Assistant. A convenience: agent_jobs.py is the protection.
                   "--setenv=APPMAGE_ACTOR=assistant", "--"]
        if text is not None:
            private = self.state_dir / "scripts"
            private.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(private, 0o700)
            path = private / f"{job_id}.sh"
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
            with os.fdopen(fd, "w") as handle:
                handle.write(text)
            command += ["/usr/bin/bash", str(path)]
        else:
            command += argv
        self.service.log.event("info", "agent.privileged.start", f"Assistant root job for uid {uid} on {tty}",
                               actorUid=uid, unit=unit, cwd=cwd, timeoutSec=timeout, tty=tty, **what)
        self.spawn(lambda: self._wait(job_id, uid, unit, command, timeout, text is not None))
        return json.dumps({"ok": True, "id": job_id, "unit": unit})

    def _wait(self, job_id, uid, unit, command, timeout, scripted):
        started = time.monotonic()
        try:
            code = self.runner(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout + 60, check=False).returncode
        except subprocess.TimeoutExpired:
            self.runner([SYSTEMCTL, "stop", f"{unit}.service"], capture_output=True, timeout=30, check=False)
            code = 124
        except Exception as exc:  # pragma: no cover - reported to the job below
            self.service.log.event("error", "agent.privileged.failed", f"Could not run the Assistant's root job: {exc}", actorUid=uid, unit=unit)
            code = 125
        elapsed = time.monotonic() - started
        timed_out = code == 124 or (code != 0 and elapsed >= timeout)
        self._write_status(uid, job_id, {"exitCode": code, "timedOut": timed_out, "durationMs": int(elapsed * 1000)})
        if scripted:
            try:
                (self.state_dir / "scripts" / f"{job_id}.sh").unlink()
            except OSError:
                pass
        with self.lock:
            self.jobs.pop(job_id, None)
        self.service.log.event("info" if code == 0 else "warning", "agent.privileged.finish",
                               f"Assistant root job for uid {uid} exited {code}{' (timed out)' if timed_out else ''}",
                               actorUid=uid, unit=unit, exitCode=code, timedOut=timed_out)

    def _write_status(self, uid, job_id, status):
        directory = self.state_dir / "status" / str(int(uid))
        directory.mkdir(parents=True, exist_ok=True, mode=0o755)
        for d in (self.state_dir, self.state_dir / "status", directory):
            os.chmod(d, 0o755)
        # Statuses are read once by the waiting terminal job; drop any older than a day.
        for old in directory.glob("*.json"):
            try:
                if time.time() - old.stat().st_mtime > 86400:
                    old.unlink()
            except OSError:
                pass
        target = directory / f"{job_id}.json"
        temporary = directory / f".{job_id}.tmp"
        temporary.write_text(json.dumps(status))
        os.chmod(temporary, 0o644)
        os.replace(temporary, target)

    def signal(self, job_id, name, sender):
        """Ctrl-C / stop from the user's side, for the caller's own running job only. No new
        polkit check: the job was authorized when it started, and a long job outlives the
        5-minute elevation window; only its own user, through the verified session agent."""
        uid = self.service.sender_uid(sender)
        signal = SIGNALS.get(str(name))
        if not signal:
            raise _error("signal must be INT, TERM or KILL")
        with self.lock:
            job = self.jobs.get(str(job_id))
        if not job or job["uid"] != uid:
            raise _error("no such running job for this user", "NotFound")
        self.runner([SYSTEMCTL, "kill", f"--signal={signal}", "--kill-whom=all", f"{job['unit']}.service"], capture_output=True, timeout=15, check=False)
        self.service.log.event("info", "agent.privileged.signal", f"{signal} to the Assistant root job of uid {uid}", actorUid=uid, unit=job["unit"])
        return json.dumps({"ok": True})
