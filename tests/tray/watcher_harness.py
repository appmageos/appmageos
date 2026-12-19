#!/usr/bin/env python3
"""Runs the real tray code of appmage-dbus-daemon.py (watcher + host + control socket) and its
freedesktop notification server on the session bus in DBUS_SESSION_BUS_ADDRESS. Nothing reaches a
real session runtime: tray item lists it would post are appended to <publish-log> as JSON lines and
other posts are dropped. Usage: watcher_harness.py <daemon.py> <publish-log>"""
import json
import os
import runpy
import sys
import threading

daemon_path, publish_log = sys.argv[1], sys.argv[2]
ns = runpy.run_path(daemon_path, run_name='appmage_dbus_daemon_under_test')
dbus = ns['dbus']
GLib = ns['GLib']


def publish(items):
    with open(publish_log, 'a') as handle:
        handle.write(json.dumps(items) + '\n')
    return True


bus = dbus.SessionBus()
host_name = f'org.kde.StatusNotifierHost-{os.getpid()}'
host = dbus.service.BusName(host_name, bus)
name = dbus.service.BusName('org.kde.StatusNotifierWatcher', bus)
ns['post_to_unix_socket'].__globals__['post_to_unix_socket'] = (
    lambda path, data: publish(data.get('items')) if path == '/api/tray' else True)
try:
    watcher = ns['StatusNotifierWatcher'](bus, publish=publish, host_name=host_name)
except TypeError:
    watcher = ns['StatusNotifierWatcher'](bus)  # the pre-fix daemon, for the fails-on-old-code proof
ns['start_http_server'].__globals__['tray_watcher'] = watcher
# The notification server too.
notifications_name = dbus.service.BusName('org.freedesktop.Notifications', bus)
notifications = ns['NotificationService'](bus)
threading.Thread(target=ns['start_http_server'], daemon=True).start()
print('ready', flush=True)
GLib.MainLoop().run()
