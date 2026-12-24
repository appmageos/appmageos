"""Machine-wide systemd-networkd configuration owned by Root1."""

import ipaddress
import json
import os
import pathlib
import re
import tempfile

import dbus


INTERFACE_NAME = re.compile(r"^[A-Za-z0-9_.:-]{1,32}$")
NETWORK_DIR = pathlib.Path("/etc/systemd/network")


def _plain(parse, value):
    """An address as networkd takes it. An IPv6 zone ("%...") may hold any text, line breaks too, so none is taken."""
    text = str(value)
    if "%" in text:
        raise ValueError("an address with a zone is not supported")
    return str(parse(text))


class NetworkOperations:
    def __init__(self, service):
        self.service = service

    def configure(self, interface, raw_config, sender):
        interface = str(interface)
        if (
            not INTERFACE_NAME.fullmatch(interface)
            or interface == "lo"
            or not (pathlib.Path("/sys/class/net") / interface).exists()
        ):
            raise dbus.exceptions.DBusException(
                "Invalid network interface.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        try:
            config = json.loads(str(raw_config))
        except Exception:
            raise dbus.exceptions.DBusException(
                "Network configuration must be JSON.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        if not isinstance(config, dict):
            raise dbus.exceptions.DBusException(
                "Network configuration must be an object.",
                name="org.appmage.Root1.Error.InvalidArgument",
            )
        dhcp = bool(config.get("dhcp"))
        lines = ["[Match]", f"Name={interface}", "", "[Network]"]
        if dhcp:
            lines.append("DHCP=yes")
        else:
            try:
                address = _plain(ipaddress.ip_interface, config.get("address") or "")
            except ValueError:
                raise dbus.exceptions.DBusException(
                    "A valid static address with CIDR prefix is required.",
                    name="org.appmage.Root1.Error.InvalidArgument",
                )
            lines.append(f"Address={address}")
            if config.get("gateway"):
                try:
                    gateway = _plain(ipaddress.ip_address, config["gateway"])
                except ValueError:
                    raise dbus.exceptions.DBusException(
                        "Invalid network gateway.",
                        name="org.appmage.Root1.Error.InvalidArgument",
                    )
                lines.append(f"Gateway={gateway}")
            if config.get("dns"):
                try:
                    servers = [
                        _plain(ipaddress.ip_address, item)
                        for item in str(config["dns"]).replace(",", " ").split()
                    ]
                except ValueError:
                    raise dbus.exceptions.DBusException(
                        "Invalid DNS server address.",
                        name="org.appmage.Root1.Error.InvalidArgument",
                    )
                if not servers or len(servers) > 4:
                    raise dbus.exceptions.DBusException(
                        "One to four DNS servers are supported.",
                        name="org.appmage.Root1.Error.InvalidArgument",
                    )
                lines.append(f"DNS={' '.join(servers)}")

        NETWORK_DIR.mkdir(parents=True, exist_ok=True)
        target = NETWORK_DIR / f"20-{interface}.network"
        fd, temporary = tempfile.mkstemp(prefix=f".{target.name}.", dir=NETWORK_DIR)
        try:
            with os.fdopen(fd, "w") as output:
                output.write("\n".join(lines) + "\n")
                output.flush()
                os.fsync(output.fileno())
            os.chmod(temporary, 0o644)
            os.replace(temporary, target)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        self.service.run_command(
            ["systemctl", "restart", "systemd-networkd.service"], timeout=60
        )
        return json.dumps(
            {"success": True, "interface": interface, "path": str(target)}
        )
