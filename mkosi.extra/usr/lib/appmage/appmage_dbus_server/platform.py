"""Static capability snapshot plus event-refreshed operational availability."""

from __future__ import annotations

import json
import http.client
import os
import pathlib
import socket
import ssl
import struct
import threading
import time
import urllib.parse

import fcntl

import dbus
from gi.repository import GLib

import appmage_modes
from appmage_dbus_server.connectivity import ConnectivityMonitor
from appmage_dbus_server.lanes import on_main
from appmage_dbus_server.system_config import resolve_portal_url


NETWORK_INTERFACES = ("org.freedesktop.network1.Manager", "org.freedesktop.network1.Link",
                      "org.freedesktop.resolve1.Manager", "net.connman.iwd.Station",
                      "net.connman.iwd.Device")
POWER_SUPPLIES = pathlib.Path("/sys/class/power_supply")
STATIC = pathlib.Path("/run/appmage/platform-capabilities.json")
STATE = pathlib.Path("/run/appmage/operational-state.json")


def now_ms(): return int(time.time() * 1000)


def leaf(identifier, state, reason, generation, ttl=30_000, dependencies=None, evidence=None):
    observed = now_ms()
    return {"id": identifier, "state": state, "reason": reason,
            "observedAt": observed, "validUntil": observed + ttl,
            "generation": generation, "dependencies": dependencies or [],
            "evidence": evidence or {}}


class PlatformOperations:
    def __init__(self, service, static_path=STATIC, state_path=STATE):
        self.service, self.static_path, self.state_path = service, pathlib.Path(static_path), pathlib.Path(state_path)
        self._lock, self.generation, self._fingerprint = threading.RLock(), 0, None
        self._identity, self._network_changed_at = None, 0
        self._probe_running=False
        self._probe={"state":"unknown","reason":"not-probed","observedAt":0,"validUntil":0,
                     "providerState":"unknown","providerReason":"not-probed","reachable":0,"configured":0}
        # The connectivity probe (connectivity.py) is the only source
        # of network.internet; nothing here reads a network manager for it.
        self.connectivity = ConnectivityMonitor(self._route_dns, resolve_portal_url, self._connectivity_changed)
        for interface in ("org.freedesktop.home1.Manager", "org.freedesktop.UPower"):
            try:
                service.bus.add_signal_receiver(self._changed, signal_name="PropertiesChanged",
                                                dbus_interface="org.freedesktop.DBus.Properties",
                                                arg0=interface)
            except Exception:
                pass
        for interface in NETWORK_INTERFACES:
            try:
                service.bus.add_signal_receiver(self._network_changed, signal_name="PropertiesChanged",
                                                dbus_interface="org.freedesktop.DBus.Properties",
                                                arg0=interface)
            except Exception:
                pass
        try:
            service.bus.add_signal_receiver(self.connectivity.resumed, signal_name="PrepareForSleep",
                                            dbus_interface="org.freedesktop.login1.Manager")
        except Exception:
            pass
        try:
            service.bus.add_signal_receiver(self._changed,signal_name="JobRemoved",
                dbus_interface="org.freedesktop.systemd1.Manager")
        except Exception: pass
        # A change a refresh(emit=False) saw first (the storage scheduler's thread) and no session has
        # heard yet: the next emitting refresh sends it, or "back online" could be lost between them.
        self._unsent = False
        self.refresh(emit=False)
        self._unsent = False  # nobody listens before the service is up; watchers read the state first

    def _changed(self, *_args, **_kwargs):
        # D-Bus callbacks run on Root1's GLib loop. Every probe is a bounded
        # local read; no DNS or Internet request occurs here.
        self.refresh()

    def _network_changed(self, *_args, **_kwargs):
        # Link, route, DNS or Wi-Fi changed: refresh the local leaves now and
        # re-run the connectivity probe (debounced, in its worker thread).
        self.connectivity.network_changed()
        self.refresh()

    def _connectivity_changed(self):
        # Runs on the GLib loop after the probe's published state changed.
        self.refresh()

    def _route_dns(self):
        _links, route, dns = self._network()
        return route, dns

    def start_connectivity(self):
        """First probe once Root1's loop runs (GLib idle source, one shot)."""
        self.connectivity.start("startup")
        return False

    def recheck_connectivity(self):
        self.connectivity.recheck()

    def _internet(self):
        connectivity = self.connectivity.snapshot()
        return connectivity["state"], connectivity["reason"]

    def _probe_origins(self):
        origins=set()
        try:
            for account in self.service.storage_accounts.store.list():
                provider=account.get("provider")
                if provider in {"s3","backblaze-b2"}: origins.add(account.get("endpoint",""))
                elif provider=="google-drive":origins.add("https://www.googleapis.com")
                elif provider=="microsoft-drive":origins.add("https://graph.microsoft.com")
        except Exception:pass
        result=[]
        for origin in origins:
            parsed=urllib.parse.urlsplit(origin)
            if parsed.scheme=="https" and parsed.hostname and not parsed.username and not parsed.password:
                result.append((parsed.hostname,parsed.port or 443))
        return sorted(result)

    def _probe_worker(self,origins):
        # unsigned-download: a HEAD request that only says whether the origin answers
        reachable=0
        context=ssl.create_default_context()
        for host,port in origins:
            connection=None
            try:
                connection=http.client.HTTPSConnection(host,port,timeout=3,context=context)
                connection.request("HEAD","/",headers={"User-Agent":"AppMageOS-Capability-Probe/1"})
                response=connection.getresponse();response.read(1024)
                if 100<=response.status<600:reachable+=1
            except (OSError,ssl.SSLError,http.client.HTTPException):pass
            finally:
                if connection:
                    try:connection.close()
                    except Exception:pass
        observed=now_ms();success=reachable>0
        with self._lock:
            self._probe={"state":"available" if success else "unavailable",
                "reason":"configured-provider-reachable" if success else "configured-providers-unreachable",
                "observedAt":observed,"validUntil":observed+(60_000 if success else 30_000),
                "providerState":"available" if reachable==len(origins) and origins else ("degraded" if reachable else "unavailable"),
                "providerReason":"all-providers-reachable" if reachable==len(origins) and origins else ("some-providers-unreachable" if reachable else "providers-unreachable"),
                "reachable":reachable,"configured":len(origins)}
            self._probe_running=False
        GLib.idle_add(self._refresh_idle)

    def _refresh_idle(self):
        """Refresh once when marshalled from a worker thread.

        GLib keeps an idle source installed while its callback returns a
        truthy value. ``refresh()`` deliberately returns the capability
        payload for synchronous callers, so registering it directly turns
        the main loop into an unbounded busy loop after the first provider
        probe. Keep the GLib callback contract separate and always remove the
        source after this one refresh.
        """
        self.refresh()
        return GLib.SOURCE_REMOVE

    def _maybe_probe(self,route,dns):
        origins=self._probe_origins();current=now_ms()
        if not origins or not route or not dns or self._probe_running or self._probe["validUntil"]>current:return
        self._probe_running=True
        threading.Thread(target=self._probe_worker,args=(origins,),name="platform-provider-probe",daemon=True).start()

    def _static(self):
        try:
            data = json.loads(self.static_path.read_text(encoding="utf-8"))
            return data if data.get("schemaVersion") == 1 and isinstance(data.get("capabilities"), dict) else None
        except (OSError, ValueError, AttributeError):
            return None

    @staticmethod
    def _network():
        links = []
        for path in pathlib.Path("/sys/class/net").glob("*"):
            if path.name == "lo": continue
            try:
                if (path / "operstate").read_text().strip() in {"up", "unknown"}: links.append(path.name)
            except OSError: pass
        route = False
        try:
            route = any(line.split()[1] == "00000000" for line in pathlib.Path("/proc/net/route").read_text().splitlines()[1:] if len(line.split()) > 1)
        except OSError: pass
        if not route:
            # An IPv6-only network has its default route only here.
            try:
                route = any(fields[0] == "0" * 32 and fields[1] == "00" and fields[9] != "lo"
                            for fields in (line.split() for line in pathlib.Path("/proc/net/ipv6_route").read_text().splitlines())
                            if len(fields) >= 10)
            except OSError: pass
        try:
            dns = any(line.strip().startswith("nameserver ") for line in pathlib.Path("/etc/resolv.conf").read_text().splitlines())
        except OSError: dns = False
        return links, route, dns

    @staticmethod
    def _wifi_adapter(root="/sys/class/net"):
        """Whether this computer has a Wi-Fi adapter now (one can be plugged in later)."""
        return any((path / "phy80211").exists() or (path / "wireless").exists() for path in pathlib.Path(root).glob("*"))

    @staticmethod
    def _network_identity():
        """Which network this is, from local state: each default route's interface, gateway and
        this computer's IPv4 address on it. Compared here only, never published."""
        found = set()
        try:
            for fields in (line.split() for line in pathlib.Path("/proc/net/route").read_text().splitlines()[1:]):
                if len(fields) < 3 or fields[1] != "00000000": continue
                address = ""
                try:
                    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
                        answer = fcntl.ioctl(probe.fileno(), 0x8915, struct.pack("256s", fields[0][:15].encode()))  # SIOCGIFADDR
                    address = socket.inet_ntoa(answer[20:24])
                except OSError: pass
                found.add((fields[0], fields[2], address))
        except OSError: pass
        try:
            for fields in (line.split() for line in pathlib.Path("/proc/net/ipv6_route").read_text().splitlines()):
                if len(fields) >= 10 and fields[0] == "0" * 32 and fields[1] == "00" and fields[9] != "lo":
                    found.add((fields[9], fields[4], ""))
        except OSError: pass
        return tuple(sorted(found))

    def _note_network(self):
        """Remember when this computer last came onto a network or changed to another one (ms)."""
        identity = self._network_identity()
        if identity != self._identity:
            self._identity = identity
            if identity: self._network_changed_at = max(now_ms(), self._network_changed_at + 1)
        return self._network_changed_at

    def _metered(self):
        try:
            proxy=self.service.bus.get_object("org.freedesktop.NetworkManager","/org/freedesktop/NetworkManager")
            props=dbus.Interface(proxy,"org.freedesktop.DBus.Properties")
            value=int(props.Get("org.freedesktop.NetworkManager","Metered"))
            # NMMetered: 1 yes, 2 no, 3 guessed yes, 4 guessed no.
            if value in {2,4}:return "available","unmetered"
            if value in {1,3}:return "degraded","metered"
            return "unknown","metering-unknown"
        except Exception:return "unknown","manager-state-unavailable"

    @staticmethod
    def _power():
        batteries=[];external=[]
        for path in POWER_SUPPLIES.glob("*"):
            try: kind=(path/"type").read_text().strip()
            except OSError:continue
            # The battery of a mouse or a headset (scope "Device") says nothing about this computer's power.
            try:own=(path/"scope").read_text().strip()!="Device"
            except OSError:own=True
            if not own:continue
            if kind=="Battery":
                try:batteries.append((int((path/"capacity").read_text().strip()),(path/"status").read_text().strip().lower()))
                except (OSError,ValueError):pass
            elif kind in {"Mains","USB","USB_C"}:
                try:external.append((path/"online").read_text().strip()=="1")
                except OSError:pass
        if not batteries:return "available","no-battery",{"onExternalPower":True,"batteryPresent":False}
        capacity=min(item[0] for item in batteries);charging=any(item[1] in {"charging","full"} for item in batteries)
        plugged=any(external) or charging
        state="degraded" if capacity<20 and not plugged else "available"
        return state,"battery-low" if state=="degraded" else "power-sufficient",{"onExternalPower":plugged,"batteryPresent":True,"capacityPercent":capacity}

    def _homes(self):
        configured=set()
        try:configured={int(item["assignedUid"]) for item in self.service.home_sync.store.list() if item.get("enabled")}
        except Exception:pass
        if not configured:return "available","no-configured-home-sync",{"configured":0,"active":0}
        active=0
        try:
            manager=dbus.Interface(self.service.bus.get_object("org.freedesktop.home1","/org/freedesktop/home1"),"org.freedesktop.home1.Manager")
            for uid in configured:
                result=manager.GetHomeByUID(dbus.UInt32(uid),timeout=3)
                if str(result[1])=="active":active+=1
        except Exception:return "unknown","homed-state-unavailable",{"configured":len(configured)}
        return ("available" if active==len(configured) else "degraded"), ("all-homes-active" if active==len(configured) else "homes-inactive"), {"configured":len(configured),"active":active}

    def _storage(self):
        try:accounts=self.service.storage_accounts.store.list()
        except Exception:accounts=[]
        usable=sum(item.get("health") in {"usable","degraded"} for item in accounts)
        failed=sum(item.get("health") in {"unusable","revoked"} for item in accounts)
        account_state="available" if usable else ("unavailable" if accounts else "unknown")
        account_reason="accounts-usable" if usable else ("accounts-unusable" if accounts else "no-accounts")
        try:drives=self.service.storage_drives.store.list()
        except Exception:drives=[]
        enabled=[item for item in drives if item.get("enabled")]
        mounted=sum(os.path.ismount(item.get("mountPath","")) for item in enabled)
        mount_state="available" if mounted==len(enabled) else ("degraded" if mounted else ("unknown" if not enabled else "unavailable"))
        mount_reason="all-enabled-mounted" if mounted==len(enabled) else "mounts-missing"
        return (account_state,account_reason,{"configured":len(accounts),"usable":usable,"failed":failed}), (mount_state,mount_reason,{"enabled":len(enabled),"mounted":mounted})

    @staticmethod
    def _security():
        database=pathlib.Path("/var/lib/clamav");main=list(database.glob("main.c?d"));daily=list(database.glob("daily.c?d"))
        files=main+daily
        if not main or not daily:signature=("unavailable","signature-database-missing",{"files":len(files)})
        else:
            newest=max(path.stat().st_mtime for path in files);age=max(0,int(time.time()-newest));stale=age>7*24*60*60
            signature=("degraded" if stale else "available","signatures-stale" if stale else "signatures-current",{"ageSeconds":age,"files":len(files)})
        socket=pathlib.Path("/run/clamav/clamd.ctl")
        scanner=("available","scanner-socket-ready",{}) if socket.is_socket() else (("unavailable","scanner-not-ready",{}) if files else ("blocked","signatures-required",{}))
        return signature,scanner

    @staticmethod
    def _firewall():
        try:
            policy=json.loads(pathlib.Path("/var/lib/appmage/firewall/policy.json").read_text());enabled=bool(policy.get("enabled"));gateway=policy.get("supernet",{});routing=bool(enabled and (gateway.get("shareLan") or gateway.get("exitGateway")))
            rules=pathlib.Path("/run/appmage/firewall/appmage.nft").is_file()
            firewall=(("available","generation-applied") if enabled and rules else (("disabled","administrator-disabled") if not enabled else ("degraded","rules-not-applied")))+({"generation":int(policy.get("generation",0))},)
            if not routing:return firewall,("disabled","routing-disabled",{"shareLan":False,"exitGateway":False})
            forwarding=[]
            for path in (pathlib.Path("/proc/sys/net/ipv4/ip_forward"),pathlib.Path("/proc/sys/net/ipv6/conf/all/forwarding")):
                if path.exists():forwarding.append(path.read_text().strip()=="1")
            ready=bool(forwarding) and all(forwarding)
            return firewall,("available" if ready else "degraded","forwarding-enabled" if ready else "forwarding-not-ready",{"shareLan":bool(gateway.get("shareLan")),"exitGateway":bool(gateway.get("exitGateway"))})
        except (OSError,ValueError,TypeError,AttributeError):return ("unknown","policy-unavailable",{}),("disabled","routing-disabled",{"shareLan":False,"exitGateway":False})

    def _resume_security_jobs(self):
        for job in self.service.jobs.store.list():
            if job.get("kind")!="security.scan-restore" or job.get("state")!="blocked" or job.get("reason")!="security-capability-not-ready":continue
            try:
                self.service.jobs.store.update(job["jobId"],state="queued",phase="capability-ready",reason=None,message="Security scanner ready; resuming scan.")
                self.service.run_command(["systemctl","start","--no-block",f"appmage-job@{job['jobId']}.service"],timeout=15)
            except Exception:
                try:self.service.jobs.store.update(job["jobId"],state="blocked",phase="waiting-for-capability",reason="security-capability-not-ready")
                except Exception:pass

    def refresh(self, emit=True):
        # It asks other services over the bus: on the main loop, also for a method in its lane.
        return on_main(lambda: self._refresh(emit))

    def _refresh(self, emit):
        with self._lock:
            static, links, route, dns = self._static(), *self._network()
            wifi_adapter = self._wifi_adapter()
            network_changed_at = self._note_network()
            self._maybe_probe(route,dns)
            internet_state, internet_reason = self._internet()
            connectivity = self.connectivity.snapshot()
            probe_fresh=self._probe["validUntil"]>now_ms()
            provider_state=self._probe["providerState"] if probe_fresh else ("checking" if self._probe_running else "unknown")
            provider_reason=self._probe["providerReason"] if probe_fresh else ("probe-in-progress" if self._probe_running else "observation-expired")
            metered_state,metered_reason=self._metered()
            power_state,power_reason,power_evidence=self._power()
            home_state,home_reason,home_evidence=self._homes()
            account, mounts=self._storage()
            signatures,scanner=self._security();firewall,gateway=self._firewall()
            try:
                # The one low-space threshold, the same as the cache valve and the session's
                # storage model (system-monitor-widgets.md, One resource monitor), never a separate percentage.
                import appmage_cache_policy  # type: ignore
                _free, _threshold, var_low = appmage_cache_policy.free_space("/var")
                usage = os.statvfs("/var")
                free_pct = round((usage.f_bavail / max(usage.f_blocks, 1)) * 100, 2)
            except (OSError, ImportError): free_pct = None; var_low = False
            disk_state = "unknown" if free_pct is None else ("degraded" if var_low else "available")
            # The snapshot's content, not only whether there is one: a refreshed snapshot (the GPU came
            # after boot: desktop.drm no-dri-device -> available) must be a new generation, or sessions
            # keep the old state and Boxes stay refused (a 0.3.0 test laptop, 2026-12-18).
            static_facts = sorted((key, value.get("state"), value.get("usable")) for key, value in
                                  (static.get("capabilities") or {}).items() if isinstance(value, dict)) if static else "unknown"
            facts = {"static": static_facts, "links": bool(links), "wifiAdapter": wifi_adapter,
                     "route": route, "dns": dns, "network": network_changed_at, "internet": internet_state, "connectivity": [connectivity["reason"], connectivity["captivePortalUrl"], connectivity["clockSuspect"]], "metered":metered_state,
                     "providers":provider_state,"power":power_state,"homes":home_state,"accounts":account[:2],"mounts":mounts[:2],"disk": disk_state,"signatures":signatures[:2],"scanner":scanner[:2],"firewall":firewall[:2],"gateway":gateway[:2]}
            fingerprint = json.dumps(facts, sort_keys=True)
            changed = fingerprint != self._fingerprint
            if changed:
                self.generation += 1
            generation = self.generation
            dynamic = {
                "network.link": leaf("network.link", "available" if links else "unavailable", "carrier-present" if links else "no-active-link", generation, evidence={"count": len(links)}),
                "network.wifiAdapter": leaf("network.wifiAdapter", "available" if wifi_adapter else "unavailable", "present" if wifi_adapter else "not-present", generation),
                "network.route": leaf("network.route", "available" if route else "unavailable", "default-route" if route else "no-default-route", generation, dependencies=["network.link"]),
                "network.dns": leaf("network.dns", "available" if dns else "unavailable", "resolver-configured" if dns else "no-resolver", generation, dependencies=["network.route"]),
                "network.internet": leaf("network.internet", internet_state, internet_reason, generation, dependencies=["network.route", "network.dns"], evidence={"captivePortalUrl": connectivity["captivePortalUrl"], "clockSuspect": connectivity["clockSuspect"], "since": connectivity["since"], "generation": connectivity["generation"]}),
                "network.providers":leaf("network.providers",provider_state,provider_reason,generation,dependencies=["network.internet"],evidence={"configured":self._probe["configured"],"reachable":self._probe["reachable"]}),
                "network.metering":leaf("network.metering",metered_state,metered_reason,generation,dependencies=["network.link"]),
                "power.backgroundWork":leaf("power.backgroundWork",power_state,power_reason,generation,evidence=power_evidence),
                "homed.configuredHomes":leaf("homed.configuredHomes",home_state,home_reason,generation,evidence=home_evidence),
                "storage.accounts":leaf("storage.accounts",account[0],account[1],generation,dependencies=["network.route","network.dns"],evidence=account[2]),
                "storage.mounts":leaf("storage.mounts",mounts[0],mounts[1],generation,dependencies=["storage.accounts","storage.fuse"],evidence=mounts[2]),
                "disk.varSpace": leaf("disk.varSpace", disk_state, "stat-failed" if free_pct is None else ("low-space" if var_low else "space-sufficient"), generation, evidence={} if free_pct is None else {"freePercent": free_pct}),
                "security.signatures":leaf("security.signatures",signatures[0],signatures[1],generation,evidence=signatures[2]),
                "security.scanner":leaf("security.scanner",scanner[0],scanner[1],generation,dependencies=["security.clamav","security.signatures"],evidence=scanner[2]),
                "firewall.policy":leaf("firewall.policy",firewall[0],firewall[1],generation,dependencies=["firewall.nftables"],evidence=firewall[2]),
                "supernet.gateway":leaf("supernet.gateway",gateway[0],gateway[1],generation,dependencies=["firewall.policy","network.route"],evidence=gateway[2]),
            }
            caps = static.get("capabilities", {}) if static else {}
            hard = [caps.get("storage.rclone", {}).get("state", "unknown"), dynamic["network.route"]["state"], dynamic["network.dns"]["state"]]
            object_state = "available" if all(value == "available" for value in hard) else ("unknown" if "unknown" in hard else "unavailable")
            dynamic["storage.objectAccounts"] = leaf("storage.objectAccounts", object_state, "dependencies-ready" if object_state == "available" else "dependency-unavailable", generation, dependencies=["storage.rclone", "network.route", "network.dns"])
            sync_hard=[object_state,account[0],dynamic["disk.varSpace"]["state"]]
            sync_state="available" if all(value=="available" for value in sync_hard) else ("degraded" if all(value in {"available","degraded"} for value in sync_hard) else ("unknown" if "unknown" in sync_hard else "blocked"))
            dynamic["storage.sync"] = leaf("storage.sync",sync_state,"dependencies-ready" if sync_state=="available" else "dependency-not-ready",generation,dependencies=["storage.objectAccounts","storage.accounts","disk.varSpace","power.backgroundWork"])
            payload = {"schemaVersion": 1, "generation": generation, "static": static,
                       "operational": dynamic, "connectivity": connectivity,
                       # A new Wi-Fi or address with the internet reachable before and after changes
                       # nothing above; a connection that is waiting to retry needs to know.
                       "networkChangedAt": network_changed_at,
                       # When the internet was last probed: a caller that asked for a new check
                       # (PlatformRefresh) knows from it whether this is that check's answer.
                       "connectivityCheckedAt": self.connectivity.checked_at, "observedAt": now_ms()}
            appmage_modes.folder(self.state_path.parent, 0o755)
            temporary = self.state_path.with_suffix(".tmp")
            temporary.write_text(json.dumps(payload, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
            os.chmod(temporary, 0o644); os.replace(temporary, self.state_path)
            # Only now: when writing failed, the next refresh still sees and sends the change.
            self._fingerprint = fingerprint
            self._unsent = self._unsent or changed
            if scanner[0]=="available":self._resume_security_jobs()
            if self._unsent and emit and hasattr(self.service, "PlatformStateChanged"):
                self._unsent = False
                self.service.PlatformStateChanged(json.dumps(payload))
            if changed:
                self.service.log.event("info", "platform.state.changed", "Operational platform state changed.", generation=generation)
                if hasattr(self.service, "storage_scheduler"):
                    self.service.storage_scheduler.wake()
            return payload

    # A change first noticed by a reader is still a change: every session hears it, not only the reader.
    def get(self): return json.dumps(self.refresh())
