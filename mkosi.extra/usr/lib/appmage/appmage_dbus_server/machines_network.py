"""Isolated-egress networks for untrusted guests (cloud-try-compute-pool.md section 9.4).

Changing one is root-equivalent (Incus admin), so a person reaches it only here: the desktop's
administrator window, the session agent, then org.appmage.machines.network. Root1 validates the typed
request and hands it on stdin to one fixed helper that compiles and applies the policy through
Incus's admin socket. Reading a network's state stays unprivileged (the Machines app reads Incus).
"""

import ipaddress
import json
import re
import subprocess

import dbus

ACTION = "org.appmage.machines.network"
HELPER = ["/usr/bin/bun", "/usr/share/appmage/web-runtime/apps/system-ui-server/src/bin/appmage-machines-network.js", "ensure"]
FIELDS = {"network", "acl", "site", "extraDeny", "turnPorts", "dnsUpstreams"}
NETWORK = re.compile(r"^[a-z][a-z0-9-]{0,14}$")
ACL = re.compile(r"^[a-z][a-z0-9-]{0,62}$")
PORT = re.compile(r"^\d{1,5}(-\d{1,5})?$")


def _invalid(message):
    return dbus.exceptions.DBusException(message, name="org.appmage.Root1.Error.InvalidArgument")


def _networks(values, what, limit=64):
    if not isinstance(values, list) or len(values) > limit:
        raise _invalid(f"{what} must be a list of at most {limit} addresses.")
    for value in values:
        try:
            ipaddress.ip_network(str(value), strict=False)
        except ValueError:
            raise _invalid(f"{what}: {value!r} is not an address or range.") from None
    return [str(v) for v in values]


def validate_request(payload):
    """The request, checked field by field; raises InvalidArgument. The helper re-checks in the compiler."""
    if len(payload) > 32 * 1024:
        raise _invalid("Request too large.")
    try:
        request = json.loads(payload)
    except ValueError:
        raise _invalid("Request is not JSON.") from None
    if not isinstance(request, dict) or set(request) - FIELDS:
        raise _invalid("Unknown request fields.")
    if not NETWORK.match(str(request.get("network", ""))):
        raise _invalid("Network name must be lowercase letters, digits and dashes, up to 15 characters.")
    if "acl" in request and not ACL.match(str(request["acl"])):
        raise _invalid("ACL name is invalid.")
    site = request.get("site")
    if not isinstance(site, dict) or set(site) - {"publicAddresses", "notApplicable"}:
        raise _invalid("The site's public address must be declared, or said not to apply.")
    addresses = _networks(site.get("publicAddresses", []), "Site public address", 16)
    if (site.get("notApplicable") is True) == bool(addresses):
        raise _invalid("The site's public address must be declared, or said not to apply.")
    _networks(request.get("extraDeny", []), "Extra deny")
    ports = request.get("turnPorts", [])
    if not isinstance(ports, list) or len(ports) > 16 or any(not PORT.match(str(p)) for p in ports):
        raise _invalid("STUN/TURN ports must be at most 16 ports or ranges.")
    upstreams = request.get("dnsUpstreams", ["9.9.9.9"])
    if not isinstance(upstreams, list) or not 1 <= len(upstreams) <= 4:
        raise _invalid("DNS upstreams must be 1 to 4 public IPv4 resolvers.")
    for upstream in upstreams:
        try:
            address = ipaddress.ip_address(str(upstream))
        except ValueError:
            raise _invalid("DNS upstreams must be public IPv4 resolvers.") from None
        if address.version != 4 or not address.is_global:
            raise _invalid("DNS upstreams must be public IPv4 resolvers.")
    return request


class MachinesNetworkOperations:
    def __init__(self, service, runner=subprocess.run):
        self.service, self.runner = service, runner

    def isolate(self, payload_json, sender):
        self.service.authorize_admin(sender, ACTION)
        request = validate_request(str(payload_json))
        result = self.runner(HELPER, input=json.dumps(request), capture_output=True, text=True, timeout=180, check=False)
        lines = (result.stdout or "").strip().splitlines()
        try:
            answer = json.loads(lines[-1]) if lines else {}
        except ValueError:
            answer = {}
        if result.returncode != 0 or not answer.get("ok"):
            raise dbus.exceptions.DBusException(
                str(answer.get("error") or "The network could not be isolated.")[:300],
                name="org.appmage.Root1.Error.Failed",
            )
        return json.dumps(answer, separators=(",", ":"))
