"""Brightness of an external monitor over its video cable (DDC/CI).

Spec: project/docs/architecture/design/ui/monitors.md, "Picture settings". An I2C bus also reaches other chips, so
no person or app gets access to one. This module finds the bus of a connected monitor itself and sends two fixed
messages to one fixed address: read the brightness (VCP code 0x10) and set it. Callers name a connector and a
percentage only. No password is asked: like the laptop's own brightness key, it changes only how bright the screen is.
The request must come from the caller's session agent, and that account must be using this computer's own screen now.
"""
from __future__ import annotations

import fcntl
import json
import os
import pathlib
import re
import subprocess
import time

import dbus

import appmage_sign_in_scale as screens

from .lanes import on_main

MAX_PAYLOAD = 256
I2C_SLAVE = 0x0703
ADDRESS = 0x37
BRIGHTNESS = 0x10
# The standard's waiting times: after a question, and after a new value.
ANSWER_WAIT_S, WRITE_WAIT_S = 0.05, 0.06
# Monitors keep the value in memory that wears: a slider that is dragged writes at most this often.
MIN_WRITE_GAP_S = 0.25
ATTEMPTS = 3
OWN_SCREEN = re.compile(r"(?:eDP|LVDS|DSI)-", re.ASCII)


def _error(message, name):
    return dbus.exceptions.DBusException(message, name=f"org.appmage.Root1.Error.{name}")


def parse(payload):
    """(connector, percent or None) from {"output"[, "percent"]}, or InvalidArgument."""
    raw = str(payload)
    try:
        request = json.loads(raw) if len(raw) <= MAX_PAYLOAD else None
        output, percent = request["output"], request.get("percent")
        if set(request) - {"output", "percent"} or not isinstance(output, str) or not screens.CONNECTOR.fullmatch(output):
            raise ValueError
        if "percent" in request and (type(percent) is not int or not 0 <= percent <= 100):
            raise ValueError
        return output, percent
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise _error("The brightness request is not valid.", "InvalidArgument") from None


def bus_of(connector, drm=screens.DRM):
    """The I2C bus number of a connected external monitor, or None. Read from the connector's own device only."""
    folder = None if OWN_SCREEN.match(connector) else screens._connector_dir(connector, drm)
    if folder is None:
        return None
    names = [(folder / "ddc").resolve().name] if (folder / "ddc").exists() else []
    names += sorted(path.name for path in folder.glob("i2c-*"))
    return next((int(name[4:]) for name in names if re.fullmatch(r"i2c-[0-9]{1,4}", name)), None)


def message(*body):
    """A message to the monitor: source address, length, body and checksum."""
    data = [0x51, 0x80 | len(body), *body]
    check = ADDRESS << 1
    for byte in data:
        check ^= byte
    return bytes([*data, check])


def answer(data):
    """(now, most) from the monitor's answer, or None when it is no valid answer about the brightness."""
    if len(data) != 11 or data[0] != ADDRESS << 1 or data[1] != 0x88 or data[2] != 0x02 or data[4] != BRIGHTNESS:
        return None
    check = 0x50
    for byte in data[:10]:
        check ^= byte
    most, now = data[6] << 8 | data[7], data[8] << 8 | data[9]
    return (min(now, most), most) if check == data[10] and data[3] == 0 and most > 0 else None


class Wire:
    """One I2C bus, open for the monitor's address."""
    def __init__(self, bus, dev=pathlib.Path("/dev")):
        path = dev / f"i2c-{int(bus)}"
        if not path.exists():
            # The buses have no device files until somebody needs them.
            subprocess.run(["/usr/bin/modprobe", "i2c-dev"], check=False, timeout=5, capture_output=True)
            for _ in range(20):
                if path.exists():
                    break
                time.sleep(0.05)
        self.fd = os.open(path, os.O_RDWR | os.O_CLOEXEC)
        try:
            fcntl.ioctl(self.fd, I2C_SLAVE, ADDRESS)
        except OSError:
            os.close(self.fd)
            raise

    def write(self, data): os.write(self.fd, data)
    def read(self, size): return os.read(self.fd, size)
    def __enter__(self): return self
    def __exit__(self, *_error): os.close(self.fd)


def read_brightness(wire, sleep=time.sleep):
    """(now, most). A monitor misses a question now and then, so it is asked up to three times."""
    for _ in range(ATTEMPTS):
        try:
            wire.write(message(0x01, BRIGHTNESS))
            sleep(ANSWER_WAIT_S)
            value = answer(wire.read(11))
        except OSError:
            value = None
        if value:
            return value
        sleep(ANSWER_WAIT_S)
    return None


class MonitorBrightnessOperations:
    def __init__(self, service, open_wire=Wire, drm=screens.DRM, sleep=time.sleep, clock=time.monotonic):
        self.service, self.open_wire, self.drm, self.sleep, self.clock = service, open_wire, drm, sleep, clock
        self.written = {}

    def _permit(self, payload, sender):
        uid = self.service.sender_uid(sender)
        if not on_main(lambda: self.service.sign_in_scale.at_this_computer(uid)):
            raise _error("Only someone using this computer's own screen can change this.", "NotAuthorized")
        return parse(payload)

    def _talk(self, connector, percent):
        bus = bus_of(connector, self.drm)
        if bus is None:
            return {"ok": True, "supported": False}
        try:
            with self.open_wire(bus) as wire:
                value = read_brightness(wire, self.sleep)
                if value is None:
                    return {"ok": True, "supported": False}
                now, most = value
                if percent is not None and round(percent * most / 100) != now:
                    self.sleep(max(0.0, self.written.get(bus, float("-inf")) + MIN_WRITE_GAP_S - self.clock()))
                    wanted = round(percent * most / 100)
                    wire.write(message(0x03, BRIGHTNESS, wanted >> 8, wanted & 0xFF))
                    self.written[bus] = self.clock()
                    self.sleep(WRITE_WAIT_S)
                    now, most = read_brightness(wire, self.sleep) or (now, most)
        except (OSError, subprocess.SubprocessError):
            return {"ok": True, "supported": False}
        return {"ok": True, "supported": True, "percent": round(now * 100 / most)}

    def run(self, payload, sender):
        """In its lane: a slow monitor does not hold up everybody else's requests."""
        connector, percent = self._permit(payload, sender)
        return json.dumps(self._talk(connector, percent), separators=(",", ":"))
