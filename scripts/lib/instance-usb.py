"""Bounded, typed hotplug of one explicitly selected USB device via QEMU HMP."""
import argparse
import json
import os
import pathlib
import re
import socket
import sys
import time


def device_id(value):
    if not re.fullmatch(r"[0-9a-fA-F]{4}:[0-9a-fA-F]{4}", value):
        raise ValueError("USB target must be VENDOR:PRODUCT, four hexadecimal digits each")
    return "appmage_usb_" + value.lower().replace(":", "_")


def host_device(value):
    vendor, product = value.lower().split(":")
    matches = []
    for entry in pathlib.Path("/sys/bus/usb/devices").iterdir():
        try:
            if entry.joinpath("idVendor").read_text().strip() == vendor and entry.joinpath("idProduct").read_text().strip() == product:
                matches.append((int(entry.joinpath("busnum").read_text()), int(entry.joinpath("devnum").read_text())))
        except (FileNotFoundError, NotADirectoryError):
            continue
    if len(matches) != 1:
        raise ValueError(f"Expected exactly one connected USB device {value}, found {len(matches)}")
    bus, address = matches[0]
    node = f"/dev/bus/usb/{bus:03d}/{address:03d}"
    if not os.access(node, os.R_OK | os.W_OK):
        raise PermissionError(f"QEMU user needs read/write access to {node}; no permissions were changed")
    return bus, address


class Monitor:
    def __init__(self, path):
        self.connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.connection.settimeout(5)
        self.connection.connect(path)
        self.read_prompt()

    def read_prompt(self):
        output = bytearray()
        while not output.endswith(b"(qemu) "):
            chunk = self.connection.recv(4096)
            if not chunk:
                raise RuntimeError("QEMU monitor closed before acknowledging the command")
            output.extend(chunk)
            if len(output) > 1024 * 1024:
                raise RuntimeError("QEMU monitor output exceeded bounded limit")
        return output.decode("utf-8", errors="replace")

    def command(self, value):
        self.connection.sendall(value.encode("ascii") + b"\n")
        return self.read_prompt()

    def close(self):
        self.connection.close()


def hotplug(monitor_path, action, usb):
    identity = device_id(usb)
    if action not in {"attach", "detach"}:
        raise ValueError("Unsupported USB operation")
    location = host_device(usb) if action == "attach" else None
    monitor = Monitor(monitor_path)
    marker = f'id "{identity}"'
    try:
        exists = marker in monitor.command("info qtree")
        if exists == (action == "attach"):
            return {"success": True, "changed": False, "deviceId": identity}
        command = (f"device_add usb-host,hostbus={location[0]},hostaddr={location[1]},id={identity}"
                   if action == "attach" else f"device_del {identity}")
        acknowledgement = monitor.command(command)
        if re.search(r"Error:|failed|Could not", acknowledgement, re.IGNORECASE):
            raise RuntimeError(acknowledgement[-2000:])
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            exists = marker in monitor.command("info qtree")
            if exists == (action == "attach"):
                return {"success": True, "changed": True, "deviceId": identity}
            time.sleep(0.1)
        raise RuntimeError("USB operation was dispatched but device state could not be verified")
    finally:
        monitor.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--monitor", required=True)
    parser.add_argument("--action", choices=["attach", "detach"], required=True)
    parser.add_argument("--usb", required=True)
    args = parser.parse_args()
    try:
        result = hotplug(args.monitor, args.action, args.usb)
    except (ValueError, OSError, RuntimeError) as error:
        sys.stderr.write(json.dumps({"success": False, "error": str(error)}) + "\n")
        sys.exit(1)
    sys.stdout.write(json.dumps(result) + "\n")
