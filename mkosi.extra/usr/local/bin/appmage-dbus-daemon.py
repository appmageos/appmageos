#!/usr/bin/env python3
"""Compatibility launcher for the canonical AppMageOS user D-Bus daemon."""
import runpy

runpy.run_path(
    "/usr/share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py",
    run_name="__main__",
)
