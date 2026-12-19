#!/usr/bin/env python3
"""StatusNotifierItem / dbusmenu compliance of the tray in appmage-dbus-daemon.py.

Spec: project/docs/architecture/design/ui/desktop-shell-integration-architecture.md, "System tray
(StatusNotifierItem)"; freedesktop/KDE StatusNotifierItem and com.canonical.dbusmenu.

Runs a private dbus-daemon, the daemon's real tray code (tests/tray/watcher_harness.py) and fake
items in their own processes (tests/tray/fake_sni_item.py), then talks to the watcher over D-Bus and
to the host over its tray control socket, as the panel does.

    python3 -m unittest tests.test_tray_sni_compliance -v
Set APPMAGE_TRAY_DAEMON to test another copy of the daemon (used to prove the tests fail on old code).
"""
import base64
import http.client
import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
DAEMON = os.environ.get('APPMAGE_TRAY_DAEMON') or os.path.join(
    REPO, 'mkosi.extra/usr/share/appmage/web-runtime/runtime/src/appmage-dbus-daemon.py')
FAKE_ITEM = os.path.join(HERE, 'tray', 'fake_sni_item.py')
HARNESS = os.path.join(HERE, 'tray', 'watcher_harness.py')
WATCHER = 'org.kde.StatusNotifierWatcher'

try:
    import dbus
    import dbus.mainloop.glib
    from gi.repository import GLib
    HAVE_DBUS = shutil.which('dbus-daemon') is not None
except ImportError:  # pragma: no cover - the builder and the image both have python-dbus
    HAVE_DBUS = False


def wait_for(predicate, timeout=5.0, step=0.02):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        GLib.MainContext.default().iteration(False)
        value = predicate()
        if value:
            return value
        time.sleep(step)
    return predicate()


def png_info(data_url):
    """(width, height, first pixel RGBA) of a data:image/png URL."""
    raw = base64.b64decode(data_url.split(',', 1)[1])
    assert raw[:8] == b'\x89PNG\r\n\x1a\n'
    width, height = struct.unpack('>II', raw[16:24])
    offset, idat = 8, b''
    while offset < len(raw):
        length = struct.unpack('>I', raw[offset:offset + 4])[0]
        tag = raw[offset + 4:offset + 8]
        if tag == b'IDAT':
            idat += raw[offset + 8:offset + 8 + length]
        offset += 12 + length
    pixels = zlib.decompress(idat)
    return width, height, tuple(pixels[1:5])


@unittest.skipUnless(HAVE_DBUS, 'python-dbus, PyGObject and dbus-daemon are required')
class TraySniCompliance(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix='tray-sni-')
        cls.bus_proc = subprocess.Popen(['dbus-daemon', '--session', '--nofork', '--print-address=1'],
                                        stdout=subprocess.PIPE, text=True)
        address = cls.bus_proc.stdout.readline().strip()
        cls.env = dict(os.environ, DBUS_SESSION_BUS_ADDRESS=address, XDG_RUNTIME_DIR=cls.tmp, NO_AT_BRIDGE='1', GIO_USE_VFS='local',
                       GTK_A11Y='none')
        os.environ['DBUS_SESSION_BUS_ADDRESS'] = address
        cls.publish_log = os.path.join(cls.tmp, 'published.jsonl')
        cls.harness_log = open(os.path.join(cls.tmp, 'harness.log'), 'w')
        cls.harness = subprocess.Popen([sys.executable, HARNESS, DAEMON, cls.publish_log], env=cls.env,
                                       stdout=subprocess.PIPE, stderr=cls.harness_log, text=True)
        assert cls.harness.stdout.readline().strip() == 'ready', 'watcher harness did not start'
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        cls.bus = dbus.bus.BusConnection(address)
        assert wait_for(lambda: cls.bus.name_has_owner(WATCHER)), 'watcher name not claimed'
        cls.signals = []
        cls.bus.add_signal_receiver(lambda *a, **kw: cls.signals.append((kw['member'], [str(x) for x in a])),
                                    dbus_interface=WATCHER, member_keyword='member')
        cls.items = []

    @classmethod
    def tearDownClass(cls):
        for proc in cls.items + [cls.harness, cls.bus_proc]:
            if proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
        for stream in (cls.harness.stdout, cls.bus_proc.stdout, cls.harness_log):
            stream.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    # -- helpers -------------------------------------------------------------------------------
    def watcher_prop(self, name):
        obj = self.bus.get_object(WATCHER, '/StatusNotifierWatcher')
        return obj.Get(WATCHER, name, dbus_interface='org.freedesktop.DBus.Properties')

    def registered(self):
        return [str(x) for x in self.watcher_prop('RegisteredStatusNotifierItems')]

    def control(self, route, body):
        conn = http.client.HTTPConnection('localhost', timeout=10)
        conn.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        conn.sock.connect(os.path.join(self.tmp, 'appmage-tray-control.sock'))
        payload = json.dumps(body)
        conn.request('POST', route, body=payload, headers={'Content-Type': 'application/json'})
        res = conn.getresponse()
        data = res.read().decode()
        try:
            return res.status, json.loads(data)
        except ValueError:
            return res.status, data

    def published(self):
        """The last item list the host pushed to the panel."""
        try:
            with open(self.publish_log) as handle:
                lines = [line for line in handle if line.strip()]
        except FileNotFoundError:
            return []
        return json.loads(lines[-1]) if lines else []

    def published_item(self, item_id):
        return next((i for i in self.published() if i.get('service') == item_id), None)

    def start_item(self, **config):
        log = os.path.join(self.tmp, f'item-{len(self.items)}.jsonl')
        proc = subprocess.Popen([sys.executable, FAKE_ITEM, json.dumps(config), log], env=self.env)
        self.items.append(proc)
        registration = wait_for(lambda: next((e for e in self.events(log) if e['call'] == 'registered'), None))
        self.assertTrue(registration, 'fake item did not register')
        return proc, log, registration

    @staticmethod
    def events(log):
        try:
            with open(log) as handle:
                return [json.loads(line) for line in handle if line.strip()]
        except FileNotFoundError:
            return []

    # -- watcher ------------------------------------------------------------------------------
    def test_host_is_registered_and_protocol_version(self):
        # libappindicator, Qt and Electron only register when a host is present.
        self.assertTrue(bool(self.watcher_prop('IsStatusNotifierHostRegistered')))
        self.assertEqual(int(self.watcher_prop('ProtocolVersion')), 0)

    def test_register_by_bus_name(self):
        proc, log, reg = self.start_item(register='name', title='By Name')
        item_id = reg['argument'] + '/StatusNotifierItem'
        self.assertTrue(wait_for(lambda: item_id in self.registered()))
        self.assertTrue(wait_for(lambda: ('StatusNotifierItemRegistered', [item_id]) in self.signals))
        item = wait_for(lambda: self.published_item(item_id))
        self.assertEqual(item['title'], 'By Name')
        self.assertEqual(item['iconName'], 'mail-unread')
        self.assertEqual(item['status'], 'Active')

    def test_register_by_object_path_ayatana_style(self):
        # libappindicator/Ayatana, Qt and Electron pass an object path; the item is sender + path.
        proc, log, reg = self.start_item(register='path', title='Ayatana Style')
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        self.assertTrue(wait_for(lambda: item_id in self.registered()), self.registered())
        item = wait_for(lambda: self.published_item(item_id))
        self.assertTrue(item, self.published())
        self.assertEqual(item['title'], 'Ayatana Style')
        # Not dropped as "dead" later (the old watcher polled /StatusNotifierItem every 5 s).
        time.sleep(6)
        self.assertIn(item_id, self.registered())

    def test_register_bus_name_and_path_combined(self):
        proc, log, reg = self.start_item(register='combined', title='Combined')
        self.assertTrue(wait_for(lambda: reg['argument'] in self.registered()))
        self.assertTrue(wait_for(lambda: self.published_item(reg['argument'])))

    def test_invalid_registrations_are_refused(self):
        watcher = dbus.Interface(self.bus.get_object(WATCHER, '/StatusNotifierWatcher'), WATCHER)
        with self.assertRaises(dbus.exceptions.DBusException):
            watcher.RegisterStatusNotifierItem('org.example.NobodyOwnsThis')
        with self.assertRaises(dbus.exceptions.DBusException):
            watcher.RegisterStatusNotifierItem('not a name')

    # -- item properties -------------------------------------------------------------------------
    def test_pixmap_only_icon_becomes_png(self):
        proc, log, reg = self.start_item(register='path', icon='pixmap', title='Pixmap')
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        item = wait_for(lambda: self.published_item(item_id))
        self.assertTrue(item['iconUrl'].startswith('data:image/png;base64,'))
        width, height, rgba = png_info(item['iconUrl'])
        # The 32 px (blue) image is chosen over 16 px (red); ARGB network order became RGBA.
        self.assertEqual((width, height), (32, 32))
        self.assertEqual(rgba, (0, 0, 255, 255))

    def test_tooltip(self):
        proc, log, reg = self.start_item(register='path', tooltip=True)
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        item = wait_for(lambda: self.published_item(item_id))
        self.assertEqual(item['tooltip'], {'title': 'Fake tooltip', 'text': '3 new & unread'})

    def test_status_changes_follow_new_status(self):
        proc, log, reg = self.start_item(register='path', title='Status')
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        self.assertTrue(wait_for(lambda: self.published_item(item_id)))
        test_iface = dbus.Interface(self.bus.get_object(reg['unique'], '/org/ayatana/NotificationItem/fake_item'),
                                    'org.appmage.TrayTest')
        test_iface.SetStatus('NeedsAttention')
        item = wait_for(lambda: (self.published_item(item_id) or {}).get('status') == 'NeedsAttention' and self.published_item(item_id))
        self.assertTrue(item, self.published_item(item_id))
        self.assertEqual(item['attentionIconName'], 'dialog-warning')
        test_iface.SetStatus('Passive')
        self.assertTrue(wait_for(lambda: (self.published_item(item_id) or {}).get('status') == 'Passive'))
        status, body = self.control('/items', {})
        self.assertEqual(status, 200)
        self.assertEqual(next(i for i in body['items'] if i['service'] == item_id)['status'], 'Passive')

    # -- host actions ------------------------------------------------------------------------------
    def test_activate_secondary_scroll_and_context(self):
        proc, log, reg = self.start_item(register='path')
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        self.assertTrue(wait_for(lambda: self.published_item(item_id)))
        self.assertEqual(self.control('/interact', {'service': item_id, 'action': 'activate', 'x': 10, 'y': 20}),
                         (200, {'success': True}))
        self.control('/interact', {'service': item_id, 'action': 'secondary', 'x': 1, 'y': 2})
        self.control('/interact', {'service': item_id, 'action': 'scroll', 'delta': -1, 'orientation': 'horizontal'})
        self.control('/interact', {'service': item_id, 'action': 'context', 'x': 3, 'y': 4})
        calls = [e for e in self.events(log) if e['call'] != 'registered']
        self.assertEqual(calls, [
            {'call': 'Activate', 'x': 10, 'y': 20},
            {'call': 'SecondaryActivate', 'x': 1, 'y': 2},
            {'call': 'Scroll', 'delta': -1, 'orientation': 'horizontal'},
            {'call': 'ContextMenu', 'x': 3, 'y': 4},
        ])
        # Only registered items can be poked: an arbitrary bus name is refused.
        status, body = self.control('/interact', {'service': 'org.freedesktop.DBus/StatusNotifierItem', 'action': 'activate'})
        self.assertEqual(status, 404)

    def test_item_is_menu_and_missing_activate_open_the_menu(self):
        proc, log, reg = self.start_item(register='path', itemIsMenu=True, menu=True)
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        item = wait_for(lambda: self.published_item(item_id))
        self.assertTrue(item['itemIsMenu'] and item['hasMenu'])
        self.assertEqual(self.control('/interact', {'service': item_id, 'action': 'activate'}),
                         (200, {'success': True, 'showMenu': True}))
        self.assertNotIn('Activate', [e['call'] for e in self.events(log)])
        proc2, log2, reg2 = self.start_item(register='name', menu=True, activate=False)
        item2 = reg2['argument'] + '/StatusNotifierItem'
        self.assertTrue(wait_for(lambda: self.published_item(item2)))
        self.assertEqual(self.control('/interact', {'service': item2, 'action': 'activate'}),
                         (200, {'success': True, 'showMenu': True}))

    def test_dbusmenu_layout_and_click(self):
        proc, log, reg = self.start_item(register='path', menu=True)
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        self.assertTrue(wait_for(lambda: (self.published_item(item_id) or {}).get('hasMenu')))
        status, body = self.control('/menu', {'service': item_id})
        self.assertEqual(status, 200, body)
        children = body['menu']['children']
        by_id = {c['id']: c for c in children}
        self.assertEqual(by_id[1]['label'], 'Open Inbox')               # mnemonic '_' removed
        self.assertEqual(by_id[2]['type'], 'separator')
        self.assertEqual((by_id[3]['toggleType'], by_id[3]['toggleState']), ('checkmark', 1))
        self.assertFalse(by_id[4]['enabled'])
        self.assertFalse(by_id[5]['visible'])
        accounts = by_id[6]['children']                                  # filled after AboutToShow(6)
        self.assertEqual([(c['label'], c['toggleType'], c['toggleState']) for c in accounts],
                         [('Work', 'radio', 1), ('Home', 'radio', 0)])
        calls = [(e['call'], e.get('id'), e.get('event')) for e in self.events(log)]
        self.assertIn(('AboutToShow', 0, None), calls)
        self.assertIn(('Event', 0, 'opened'), calls)
        self.assertIn(('AboutToShow', 6, None), calls)
        revision = self.published_item(item_id)['menuRevision']
        self.assertEqual(self.control('/interact', {'service': item_id, 'action': 'menu_click', 'id': 3}),
                         (200, {'success': True}))
        self.assertIn(('Event', 3, 'clicked'), [(e['call'], e.get('id'), e.get('event')) for e in self.events(log)])
        # LayoutUpdated from the item is noticed (menuRevision changes) and a fresh layout shows the new state.
        self.assertTrue(wait_for(lambda: self.published_item(item_id)['menuRevision'] > revision))
        status, body = self.control('/menu', {'service': item_id})
        self.assertEqual({c['id']: c for c in body['menu']['children']}[3]['toggleState'], 0)

    # -- liveness ----------------------------------------------------------------------------------
    def test_item_exit_unregisters_promptly(self):
        proc, log, reg = self.start_item(register='path', title='Short Lived')
        item_id = reg['unique'] + '/org/ayatana/NotificationItem/fake_item'
        self.assertTrue(wait_for(lambda: self.published_item(item_id)))
        started = time.monotonic()
        proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=5)
        self.assertTrue(wait_for(lambda: ('StatusNotifierItemUnregistered', [item_id]) in self.signals, timeout=3))
        self.assertLess(time.monotonic() - started, 2.0, 'removal must follow NameOwnerChanged, not a poll')
        self.assertNotIn(item_id, self.registered())
        self.assertTrue(wait_for(lambda: self.published_item(item_id) is None))
        status, body = self.control('/items', {})
        self.assertNotIn(item_id, [i['service'] for i in body['items']])

    def test_quit_from_menu_removes_item(self):
        proc, log, reg = self.start_item(register='name', menu=True)
        item_id = reg['argument'] + '/StatusNotifierItem'
        self.assertTrue(wait_for(lambda: self.published_item(item_id)))
        self.control('/interact', {'service': item_id, 'action': 'menu_click', 'id': 9})
        proc.wait(timeout=5)
        self.assertTrue(wait_for(lambda: item_id not in self.registered(), timeout=3))


    # -- a real client library ------------------------------------------------------------------------
    def test_real_libayatana_appindicator_client(self):
        probe = subprocess.run([sys.executable, '-c', "import gi; gi.require_version('Gtk','3.0'); "
                                "gi.require_version('AyatanaAppIndicator3','0.1'); from gi.repository import Gtk, AyatanaAppIndicator3; "
                                "import sys; sys.exit(0 if Gtk.init_check()[0] else 1)"], env=self.env, capture_output=True)
        if probe.returncode != 0:
            self.skipTest('AyatanaAppIndicator3 typelib or a display for GTK is not available')
        log = os.path.join(self.tmp, 'ayatana.jsonl')
        proc = subprocess.Popen([sys.executable, os.path.join(HERE, 'tray', 'ayatana_client.py')],
                                env=dict(self.env, TRAY_LOG=log), stderr=subprocess.DEVNULL)
        self.items.append(proc)
        item = wait_for(lambda: next((i for i in self.published() if i['id'] == 'appmage-ayatana-probe'), None), timeout=10)
        self.assertTrue(item, self.published())
        # libayatana-appindicator registers with an object path, so the id is its unique name + that path.
        self.assertRegex(item['service'], r'^:\d+\.\d+/org/ayatana/NotificationItem/')
        self.assertEqual((item['title'], item['iconName'], item['status']), ('Ayatana Probe', 'mail-unread', 'Active'))
        self.assertTrue(item['hasMenu'])
        status, body = self.control('/menu', {'service': item['service']})
        self.assertEqual(status, 200, body)
        labels = [(c['label'], c['type'], c['enabled'], c['toggleType']) for c in body['menu']['children'] if c['visible']]
        self.assertIn(('Say hello', 'standard', True, ''), labels)
        self.assertIn(('Mute', 'standard', True, 'checkmark'), labels)
        self.assertIn(('Disabled', 'standard', False, ''), labels)
        self.assertIn(('', 'separator', True, ''), labels)
        more = next(c for c in body['menu']['children'] if c['label'] == 'More')
        self.assertEqual([c['label'] for c in more['children']], ['Deep item'])
        hello = next(c for c in body['menu']['children'] if c['label'] == 'Say hello')
        self.assertEqual(self.control('/interact', {'service': item['service'], 'action': 'menu_click', 'id': hello['id']})[0], 200)
        self.assertTrue(wait_for(lambda: any(e.get('click') == 'hello' for e in self.events(log))))
        # Ayatana items have no Activate: a primary click falls back to the menu, as KDE does.
        status, body = self.control('/interact', {'service': item['service'], 'action': 'activate'})
        self.assertEqual((status, body.get('showMenu')), (200, True))
        attention = next(c for c in self.control('/menu', {'service': item['service']})[1]['menu']['children'] if c['label'] == 'Need attention')
        self.control('/interact', {'service': item['service'], 'action': 'menu_click', 'id': attention['id']})
        self.assertTrue(wait_for(lambda: (self.published_item(item['service']) or {}).get('status') == 'NeedsAttention'))
        self.assertEqual(self.published_item(item['service'])['attentionIconName'], 'dialog-warning')
        quit_item = next(c for c in self.control('/menu', {'service': item['service']})[1]['menu']['children'] if c['label'] == 'Quit')
        self.control('/interact', {'service': item['service'], 'action': 'menu_click', 'id': quit_item['id']})
        proc.wait(timeout=5)
        self.assertTrue(wait_for(lambda: item['service'] not in self.registered(), timeout=3))

    # -- notifications (same daemon) ------------------------------------------------------------------
    def test_notification_closed_is_emitted_once(self):
        """Desktop Notifications 1.3: ActionInvoked reaches the sender, and NotificationClosed is sent
        once per notification even when the app closes it after the action and the centre clears it."""
        seen = []
        self.bus.add_signal_receiver(lambda *a, **kw: seen.append((kw['member'], [str(x) for x in a])),
                                     dbus_interface='org.freedesktop.Notifications', member_keyword='member')
        obj = self.bus.get_object('org.freedesktop.Notifications', '/org/freedesktop/Notifications')
        server = dbus.Interface(obj, 'org.freedesktop.Notifications')
        control = dbus.Interface(obj, 'org.appmage.NotificationControl')
        nid = int(server.Notify('Probe', dbus.UInt32(0), '', 'Title', 'Body', ['default', 'Open'], {}, -1))
        control.InvokeAction(dbus.UInt32(nid), 'default', '')        # the person clicks the card
        server.CloseNotification(dbus.UInt32(nid))                    # libnotify closes it after the action
        control.Close(dbus.UInt32(nid), dbus.UInt32(2))               # the centre clears the clicked card
        self.assertTrue(wait_for(lambda: ('NotificationClosed', [str(nid), '3']) in seen))
        wait_for(lambda: False, timeout=0.5)
        self.assertIn(('ActionInvoked', [str(nid), 'default']), seen)
        self.assertEqual([s for s in seen if s[0] == 'NotificationClosed'], [('NotificationClosed', [str(nid), '3'])])
        # Ids do not restart at 1 with the daemon (the centre keeps records keyed by id).
        self.assertGreater(nid, 1000000)
        other = int(server.Notify('Probe', dbus.UInt32(0), '', 'Dismiss me', '', [], {}, -1))
        control.Close(dbus.UInt32(other), dbus.UInt32(2))             # dismissed by the person
        self.assertTrue(wait_for(lambda: ('NotificationClosed', [str(other), '2']) in seen))

if __name__ == '__main__':
    unittest.main()
