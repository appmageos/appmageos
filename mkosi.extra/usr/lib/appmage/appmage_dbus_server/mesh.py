"""AppMage mesh: the inbound ACL on ``amesh0`` and enable/leave.

``FirewallSetMeshAcl`` receives typed tuples from appmage-meshd only (spec
§7.4): ``{"tuples": [{"src": "100.64.0.2/32", "proto": "tcp", "ports": "445"}]}``.
No nft syntax crosses the boundary. The rules live in their own table,
``inet appmage_mesh``, rendered whole and applied in one ``nft --file``
transaction, so a change is all or nothing and the user's general firewall
switch (``inet appmage``) can never open the mesh. Inbound on ``amesh0`` is
dropped except established/related flows and the compiled tuples (ICMP echo
only from sources the policy grants ``icmp``).
Forwarding out of ``amesh0`` stays off.

``MeshSetEnabled`` and ``MeshLeave`` are administrator actions (spec §7.2):
the desktop's elevation chain, polkit ``org.appmage.mesh.manage``, then a
mutation on meshd's control socket, which accepts mutations from uid 0 only.

Boot reconcile: ``appmage-meshd.service`` is off by preset. Root1 makes the unit
match the desired state at its start and after the computer joins or leaves an
account: the administrator's last ``MeshSetEnabled`` choice (``INTENT_FILE``,
root-only) when there is one, otherwise "on while this computer is joined to an
account" (``JOINED_FILE``, the machine agent's enrollment). A preset reset, an
image update or a hand edit therefore can't leave the mesh on after the
administrator turned it off, or off on a joined computer nobody turned off.
A computer in no account has no mesh: a choice "on" counts only while joined.
"""
from __future__ import annotations

import ipaddress
import json
import logging
import os
import pathlib
import pwd
import socket
import subprocess
import tempfile
import threading
import time

import appmage_modes
import dbus

LOG = logging.getLogger("appmage-dbus-server.mesh")


TABLE = "appmage_mesh"
IFNAME = "amesh0"
RUNTIME = pathlib.Path("/run/appmage/firewall")
MESHD_EXE = pathlib.Path("/usr/bin/appmage-meshd")
BUSCTL_EXE = pathlib.Path("/usr/bin/busctl")  # meshd calls Root1 through busctl (meshd kernel/root1.rs)
MESHD_UNIT = "appmage-meshd.service"
MESHD_USER = "appmage-mesh"
CONTROL_SOCKET = "/run/appmage/mesh/control.sock"
SYSTEMCTL = "/usr/bin/systemctl"
INTENT_FILE = pathlib.Path("/var/lib/appmage/mesh-admin/intent.json")
# The administrator's on/off choice alone, world-readable: Root1 stops meshd when the mesh is
# turned off, and sessions read this to show "Off" instead of "Not running" (MeshInspector).
SWITCH_FILE = pathlib.Path("/var/lib/appmage/mesh-switch.json")
JOINED_FILE = pathlib.Path("/var/lib/appmage/machine-agent/agent-config.json")
MAX_TUPLES = 4096
MESH_V4 = ipaddress.ip_network("100.64.0.0/10")
ULA = ipaddress.ip_network("fc00::/7")


def validate_acl(payload):
    """Typed tuples only; every source is one mesh host, ports a number or range."""
    if not isinstance(payload, dict) or set(payload) != {"tuples"} or not isinstance(payload["tuples"], list):
        raise ValueError("payload is {tuples: [...]}")
    if len(payload["tuples"]) > MAX_TUPLES:
        raise ValueError("too many tuples")
    out = set()
    for t in payload["tuples"]:
        if not isinstance(t, dict) or set(t) != {"src", "proto", "ports"}:
            raise ValueError("tuple is {src, proto, ports}")
        try:
            net = ipaddress.ip_network(str(t["src"]), strict=True)
        except ValueError:
            raise ValueError("invalid tuple source")
        if net.prefixlen != net.max_prefixlen or not ((net.version == 4 and net.subnet_of(MESH_V4)) or (net.version == 6 and net.subnet_of(ULA))):
            raise ValueError("tuple source must be one mesh host")
        proto, ports = t["proto"], t["ports"]
        if proto == "icmp":
            if ports != "":
                raise ValueError("icmp has no ports")
        elif proto in ("tcp", "udp"):
            parts = str(ports).split("-")
            if len(parts) not in (1, 2) or not all(p.isdigit() and len(p) <= 5 for p in parts):
                raise ValueError("invalid ports")
            lo, hi = int(parts[0]), int(parts[-1])
            if not 1 <= lo <= hi <= 65535:
                raise ValueError("invalid port range")
            ports = str(lo) if lo == hi else f"{lo}-{hi}"
        else:
            raise ValueError("invalid protocol")
        out.add((str(net.network_address), net.version, proto, ports))
    return sorted(out)


def render_mesh_ruleset(tuples):
    """The whole ``inet appmage_mesh`` table for these validated tuples (deterministic).

    One interval set per family and protocol (``ip saddr . tcp dport``): the kernel
    refuses ``th dport`` lookups in concatenated interval sets.
    """
    def elements(version, proto):
        items = [f"{a} . {ports}" for a, v, p, ports in tuples if v == version and p == proto]
        return f" elements = {{ {', '.join(items)} }};" if items else ""

    sets, rules = [], []
    for version, addr, family, icmp in ((4, "ipv4_addr", "ip", "icmp"), (6, "ipv6_addr", "ip6", "icmpv6")):
        for proto in ("tcp", "udp"):
            name = f"{proto}{version}"
            sets.append(f"  set {name} {{ type {addr} . inet_service; flags interval;{elements(version, proto)} }}")
            rules.append(f"    {family} saddr . {proto} dport @{name} accept")
        hosts = [a for a, v, p, _ in tuples if v == version and p == "icmp"]
        items = f" elements = {{ {', '.join(hosts)} }};" if hosts else ""
        sets.append(f"  set icmp{version} {{ type {addr};{items} }}")
        rules.append(f"    {family} saddr @icmp{version} {icmp} type echo-request accept")
    return "\n".join([
        f"destroy table inet {TABLE}",
        f"table inet {TABLE} {{",
        *sets,
        "  chain input { type filter hook input priority filter - 5; policy accept;",
        f'    iifname != "{IFNAME}" accept',
        "    ct state established,related accept",
        "    ct state invalid drop",
        *rules,
        "    drop",
        "  }",
        "  chain forward { type filter hook forward priority filter - 5; policy accept;",
        f'    iifname "{IFNAME}" drop',
        "  }",
        "}",
        "",
    ])


class MeshOperations:
    def __init__(self, service):
        self.service = service

    # -- meshd -> Root1 -----------------------------------------------------------------
    @staticmethod
    def _process(pid):
        """(executable, whether it runs in the meshd unit, parent pid) of a live process."""
        exe = pathlib.Path(f"/proc/{pid}/exe").resolve(strict=True)
        in_unit = MESHD_UNIT in pathlib.Path(f"/proc/{pid}/cgroup").read_text()
        status = pathlib.Path(f"/proc/{pid}/status").read_text()
        ppid = next(int(line.split()[1]) for line in status.splitlines() if line.startswith("PPid:"))
        return exe, in_unit, ppid

    def _require_meshd(self, sender):
        """The caller is the appmage-meshd service process running as appmage-mesh, or the
        busctl it runs for the call: then busctl's parent must be that meshd, in the same unit."""
        try:
            want = pwd.getpwnam(MESHD_USER).pw_uid
            uid = self.service.sender_uid(sender)
            exe, in_unit, ppid = self._process(self.service.sender_pid(sender))
            why = f"uid={uid} want={want} exe={exe} unit={in_unit}"
            if exe == BUSCTL_EXE:
                parent_exe, parent_in_unit, _ = self._process(ppid)
                why += f" parent={parent_exe} parent_unit={parent_in_unit}"
                is_meshd = parent_exe == MESHD_EXE and parent_in_unit
            else:
                is_meshd = exe == MESHD_EXE
            ok = uid == want and in_unit and is_meshd
        except Exception as error:  # noqa: BLE001 - any failure to identify the caller refuses it
            ok, why = False, f"{type(error).__name__}: {error}"
        if not ok:
            self.service.log.event("warning", "mesh.acl.refused", f"Mesh ACL caller refused: {why}")
            raise dbus.exceptions.DBusException("Only appmage-meshd sets the mesh ACL.", name="org.appmage.Root1.Error.NotAuthorized")

    def set_acl(self, payload_json, sender):
        self._require_meshd(sender)
        try:
            tuples = validate_acl(json.loads(str(payload_json)))
        except Exception as e:
            raise dbus.exceptions.DBusException(f"Invalid mesh ACL: {e}", name="org.appmage.Root1.Error.InvalidArgument")
        self.apply(tuples)
        self.service.log.event("info", "mesh.acl.applied", "Mesh inbound set applied.", tuples=len(tuples))
        return json.dumps({"ok": True, "tuples": len(tuples)}, separators=(",", ":"))

    _apply_lock = threading.Lock()  # the main loop (set_acl) and a detached switch-off both apply

    def apply(self, tuples):
        with self._apply_lock:
            self._apply(tuples)

    def _apply(self, tuples):
        RUNTIME.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd, name = tempfile.mkstemp(prefix=".mesh.", dir=RUNTIME)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as out:
                fd = -1
                out.write(render_mesh_ruleset(tuples))
                out.flush()
                os.fsync(out.fileno())
            self.service.run_command(["nft", "--check", "--file", name], timeout=30)
            self.service.run_command(["nft", "--file", name], timeout=30)
        finally:
            if fd >= 0:
                os.close(fd)
            pathlib.Path(name).unlink(missing_ok=True)

    # -- administrator -> Root1 -> meshd ------------------------------------------------
    def _admin(self, sender):
        try:
            if self.service.sender_uid(sender) == pwd.getpwnam(MESHD_USER).pw_uid:
                raise dbus.exceptions.DBusException("appmage-meshd cannot change its own state.", name="org.appmage.Root1.Error.NotAuthorized")
        except KeyError:
            pass
        return self.service.sender_uid(sender)

    @staticmethod
    def run_detached(work, reply, error, post=None):
        """Answer a D-Bus call from a worker thread. meshd calls back into Root1
        (FirewallSetMeshAcl, as it brings the interface down or up) while it handles a leave
        or a switch, so the main loop must keep serving while Root1 waits on meshd; doing
        the wait on the main loop deadlocked both until the control socket timed out."""
        if post is None:
            from gi.repository import GLib
            post = GLib.idle_add

        def answer(fn, value):
            def run():
                try:
                    fn(value)
                except Exception as problem:  # noqa: BLE001 - a request always ends
                    LOG.error("a request ended without its answer: %s", problem)
                    error(dbus.exceptions.DBusException("The request failed.", name="org.appmage.Root1.Error.OperationFailed"))
                return False
            post(run)

        def worker():
            try:
                result = work()
            except Exception as e:  # noqa: BLE001 - every failure goes back to the caller
                answer(error, e)
                return
            answer(reply, result)

        threading.Thread(target=worker, name="mesh-control", daemon=True).start()

    @staticmethod
    def control(request, timeout=10):
        """One request on meshd's control socket as uid 0 (a mutation)."""
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(timeout)
            s.connect(CONTROL_SOCKET)
            s.sendall(json.dumps(request, separators=(",", ":")).encode() + b"\n")
            buf = b""
            while not buf.endswith(b"\n") and len(buf) < 1 << 20:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
        return json.loads(buf or b"{}")

    @staticmethod
    def _systemctl(*args):
        return subprocess.run([SYSTEMCTL, *args, MESHD_UNIT], capture_output=True, text=True, timeout=60, check=False)

    # -- desired state and boot reconcile -------------------------------------------------
    @staticmethod
    def _write_intent(enabled, actor_uid):
        INTENT_FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(INTENT_FILE.parent, 0o700)
        fd, name = tempfile.mkstemp(prefix=".intent.", dir=INTENT_FILE.parent)
        try:
            with os.fdopen(fd, "w") as out:
                json.dump({"enabled": bool(enabled), "actorUid": actor_uid}, out)
                out.flush()
                os.fsync(out.fileno())
            os.chmod(name, 0o600)
            os.replace(name, INTENT_FILE)
        finally:
            pathlib.Path(name).unlink(missing_ok=True)
        MeshOperations._publish_switch(enabled)

    @staticmethod
    def _publish_switch(enabled):
        """SWITCH_FILE = {"enabled": bool}, 0644; None removes it (no administrator choice)."""
        if enabled is None:
            SWITCH_FILE.unlink(missing_ok=True)
            return
        appmage_modes.folder(SWITCH_FILE.parent, 0o755)
        fd, name = tempfile.mkstemp(prefix=".mesh-switch.", dir=SWITCH_FILE.parent)
        try:
            with os.fdopen(fd, "w") as out:
                json.dump({"enabled": bool(enabled)}, out)
                out.flush()
                os.fsync(out.fileno())
            os.chmod(name, 0o644)
            os.replace(name, SWITCH_FILE)
        finally:
            pathlib.Path(name).unlink(missing_ok=True)

    @staticmethod
    def desired():
        """(enabled, source): the administrator's choice, else whether this computer is joined.
        A choice "on" counts only while joined: without an account there is no mesh to be in."""
        joined = JOINED_FILE.exists()
        try:
            choice = json.loads(INTENT_FILE.read_text())
            if isinstance(choice, dict) and isinstance(choice.get("enabled"), bool) and (joined or not choice["enabled"]):
                return choice["enabled"], "administrator"
        except (OSError, ValueError):
            pass
        return joined, "joined"

    def is_off(self, wait=15):
        """Whether the mesh service is off for good: not enabled, and stopped within WAIT seconds.
        Not for the main loop: the service asks Root1 for its empty inbound set while it stops."""
        until = time.monotonic() + wait
        while True:
            if self._systemctl("is-active").stdout.strip() in ("inactive", "failed"):
                return self._systemctl("is-enabled").returncode != 0
            if time.monotonic() >= until:
                return False
            time.sleep(0.25)

    def reconcile(self, reason="boot"):
        """Make the unit match the desired state. Never raises: Root1 must start regardless."""
        try:
            want, source = self.desired()
            self._publish_switch(want if source == "administrator" else None)
            enabled = self._systemctl("is-enabled").returncode == 0
            active = self._systemctl("is-active").returncode == 0
            changed = False
            if want and not (enabled and active):
                self._systemctl("enable", "--now", "--no-block")
                changed = True
            elif not want and (enabled or active):
                off = self._systemctl("disable", "--now", "--no-block")
                self.apply([])
                if off.returncode != 0:
                    raise RuntimeError(f"the mesh service could not be turned off (exit {off.returncode})")
                changed = True
            if changed:
                self.service.log.event("info", "mesh.reconciled", f"Mesh unit turned {'on' if want else 'off'} ({source}, {reason}).")
            return {"ok": True, "desired": want, "source": source, "changed": changed, "reason": reason}
        except Exception as error:  # noqa: BLE001 - logged and reported; boot continues
            self.service.log.event("warning", "mesh.reconcile.failed", f"Mesh reconcile failed ({reason}): {error}")
            return {"ok": False, "reason": reason, "error": str(error)}

    def reconcile_at_start(self):
        self.reconcile("boot")
        return False  # GLib.idle_add: run once

    def set_enabled(self, enabled, sender):
        return self._set_enabled(bool(enabled), self._admin(sender))

    def set_enabled_async(self, enabled, sender, reply, error):
        uid = self._admin(sender)  # on the main loop: authorization before anything starts
        self.run_detached(lambda: self._set_enabled(bool(enabled), uid), reply, error)

    def _set_enabled(self, enabled, actor_uid):
        self._write_intent(enabled, actor_uid)
        if enabled:
            result = self._systemctl("enable", "--now")
            if result.returncode != 0:
                raise dbus.exceptions.DBusException(f"Could not start the mesh: {(result.stderr or result.stdout).strip()[:300]}", name="org.appmage.Root1.Error.OperationFailed")
            reply = self.control({"type": "mesh-set-enabled", "enabled": True})
        else:
            reply = {"ok": True, "state": "disabled"}
            try:
                reply = self.control({"type": "mesh-set-enabled", "enabled": False})
            except OSError:
                pass  # not running: stopping it below is enough
            self._systemctl("disable", "--now")
            self.apply([])
        self.service.log.event("info", "mesh.enabled.changed", f"Mesh turned {'on' if enabled else 'off'}.", actorUid=actor_uid)
        return json.dumps(reply, separators=(",", ":"))

    def leave(self, sender):
        return self._leave(self._admin(sender))

    def leave_async(self, sender, reply, error):
        uid = self._admin(sender)
        self.run_detached(lambda: self._leave(uid), reply, error)

    def _leave(self, actor_uid):
        try:
            reply = self.control({"type": "mesh-leave"})
        except OSError as e:
            raise dbus.exceptions.DBusException(f"The mesh service is not running: {e}", name="org.appmage.Root1.Error.OperationFailed")
        self.service.log.event("info", "mesh.left", "This computer left the mesh.", actorUid=actor_uid)
        return json.dumps(reply, separators=(",", ":"))
