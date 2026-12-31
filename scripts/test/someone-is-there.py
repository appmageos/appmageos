#!/usr/bin/env python3
"""A mouse that moves a little every two minutes, as when somebody sits at the computer, so that the screen
doesn't lock in the middle of a live run. Changes no setting. Started and ended by scripts/test-apps-live.mjs."""
import fcntl
import os
import struct
import time

SETUP = [(100, 2), (102, 0), (102, 1), (100, 1), (101, 272)]  # relative movement; one button, or it counts as no mouse
device = os.open("/dev/uinput", os.O_WRONLY)
for number, value in SETUP:
    fcntl.ioctl(device, 1 << 30 | 4 << 16 | 0x55 << 8 | number, value)
os.write(device, struct.pack("80sHHHHi", b"appmage-live-presence", 3, 1, 1, 1, 0) + bytes(1024))
fcntl.ioctl(device, 0x55 << 8 | 1)
while True:
    time.sleep(120)
    for step in (1, -1):
        os.write(device, struct.pack("llHHi", 0, 0, 2, 0, step) + struct.pack("llHHi", 0, 0, 0, 0, 0))
        time.sleep(0.1)
