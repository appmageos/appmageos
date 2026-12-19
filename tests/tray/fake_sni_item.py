#!/usr/bin/env python3
"""A fake StatusNotifierItem (+ com.canonical.dbusmenu) for the tray compliance test.

Usage: fake_sni_item.py <config-json> <event-log-path>
config: {"register": "name" | "path" | "combined", "icon": "name" | "pixmap", "tooltip": bool,
         "itemIsMenu": bool, "menu": bool, "activate": bool}
Every method call the host makes is appended to the event log as one JSON line. The test drives
state changes through org.appmage.TrayTest.SetStatus.
"""
import json
import os
import sys

import dbus
import dbus.service
import dbus.mainloop.glib
from gi.repository import GLib

dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)

ITEM_IFACE = 'org.kde.StatusNotifierItem'
MENU_IFACE = 'com.canonical.dbusmenu'
TEST_IFACE = 'org.appmage.TrayTest'
MENU_PATH = '/org/appmage/TrayTest/Menu'

config = json.loads(sys.argv[1])
event_log = sys.argv[2]


def record(**event):
    with open(event_log, 'a') as handle:
        handle.write(json.dumps(event) + '\n')


def argb(width, height, a, r, g, b):
    return dbus.Struct((dbus.Int32(width), dbus.Int32(height), dbus.ByteArray(bytes([a, r, g, b]) * (width * height))),
                       signature='iiay')


class Item(dbus.service.Object):
    def __init__(self, bus, path):
        dbus.service.Object.__init__(self, bus, path)
        self.status = 'Active'

    def props(self):
        p = {
            'Category': dbus.String('ApplicationStatus'),
            'Id': dbus.String(config.get('id', 'fake-item')),
            'Title': dbus.String(config.get('title', 'Fake Item')),
            'Status': dbus.String(self.status),
            'WindowId': dbus.Int32(0),
            'ItemIsMenu': dbus.Boolean(config.get('itemIsMenu', False)),
            'AttentionIconName': dbus.String('dialog-warning'),
            'AttentionIconPixmap': dbus.Array([], signature='(iiay)'),
            'OverlayIconName': dbus.String(''),
            'OverlayIconPixmap': dbus.Array([], signature='(iiay)'),
            'Menu': dbus.ObjectPath(MENU_PATH if config.get('menu') else '/'),
        }
        if config.get('icon') == 'pixmap':
            p['IconName'] = dbus.String('')
            # 16 px red and 32 px blue: the host must pick the 32 px one for a 16 CSS px icon on 2x.
            p['IconPixmap'] = dbus.Array([argb(16, 16, 255, 255, 0, 0), argb(32, 32, 255, 0, 0, 255)], signature='(iiay)')
        else:
            p['IconName'] = dbus.String('mail-unread')
            p['IconPixmap'] = dbus.Array([], signature='(iiay)')
        if config.get('tooltip'):
            p['ToolTip'] = dbus.Struct((dbus.String(''), dbus.Array([], signature='(iiay)'), dbus.String('Fake tooltip'),
                                        dbus.String('<b>3</b> new &amp; unread')), signature='sa(iiay)ss')
        return p

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature='ss', out_signature='v')
    def Get(self, interface, name):
        return self.props()[name]

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        if interface != ITEM_IFACE:
            raise dbus.exceptions.DBusException('no such interface', name='org.freedesktop.DBus.Error.UnknownInterface')
        return self.props()

    if config.get('activate', True):
        @dbus.service.method(ITEM_IFACE, in_signature='ii', out_signature='')
        def Activate(self, x, y):
            record(call='Activate', x=int(x), y=int(y))

    @dbus.service.method(ITEM_IFACE, in_signature='ii', out_signature='')
    def SecondaryActivate(self, x, y):
        record(call='SecondaryActivate', x=int(x), y=int(y))

    @dbus.service.method(ITEM_IFACE, in_signature='ii', out_signature='')
    def ContextMenu(self, x, y):
        record(call='ContextMenu', x=int(x), y=int(y))

    @dbus.service.method(ITEM_IFACE, in_signature='is', out_signature='')
    def Scroll(self, delta, orientation):
        record(call='Scroll', delta=int(delta), orientation=str(orientation))

    @dbus.service.signal(ITEM_IFACE, signature='s')
    def NewStatus(self, status):
        pass

    @dbus.service.signal(ITEM_IFACE, signature='')
    def NewToolTip(self):
        pass

    @dbus.service.method(TEST_IFACE, in_signature='s', out_signature='')
    def SetStatus(self, status):
        self.status = str(status)
        self.NewStatus(self.status)


def node(node_id, props, children=()):
    return dbus.Struct((dbus.Int32(node_id), dbus.Dictionary(props, signature='sv'),
                        dbus.Array(list(children), signature='v')), signature='ia{sv}av')


class Menu(dbus.service.Object):
    def __init__(self, bus):
        dbus.service.Object.__init__(self, bus, MENU_PATH)
        self.revision = 1
        self.checked = 1

    def layout(self):
        return node(0, {'children-display': 'submenu'}, [
            node(1, {'label': '_Open Inbox'}),
            node(2, {'type': 'separator'}),
            node(3, {'label': 'Do not disturb', 'toggle-type': 'checkmark', 'toggle-state': dbus.Int32(self.checked)}),
            node(4, {'label': 'Disabled thing', 'enabled': False}),
            node(5, {'label': 'Hidden thing', 'visible': False}),
            # A submenu filled only after AboutToShow(6), as Qt/Electron do for dynamic menus.
            node(6, {'label': 'Accounts', 'children-display': 'submenu'}),
            node(9, {'label': 'Quit'}),
        ])

    @dbus.service.method(MENU_IFACE, in_signature='iias', out_signature='u(ia{sv}av)')
    def GetLayout(self, parent, depth, names):
        record(call='GetLayout', parent=int(parent))
        if int(parent) == 6:
            return (dbus.UInt32(self.revision), node(6, {'label': 'Accounts', 'children-display': 'submenu'}, [
                node(7, {'label': 'Work', 'toggle-type': 'radio', 'toggle-state': dbus.Int32(1)}),
                node(8, {'label': 'Home', 'toggle-type': 'radio', 'toggle-state': dbus.Int32(0)}),
            ]))
        return (dbus.UInt32(self.revision), self.layout())

    @dbus.service.method(MENU_IFACE, in_signature='i', out_signature='b')
    def AboutToShow(self, node_id):
        record(call='AboutToShow', id=int(node_id))
        return False

    @dbus.service.method(MENU_IFACE, in_signature='isvu', out_signature='')
    def Event(self, node_id, event_id, data, timestamp):
        record(call='Event', id=int(node_id), event=str(event_id))
        if str(event_id) == 'clicked' and int(node_id) == 3:
            self.checked = 0 if self.checked else 1
            self.revision += 1
            self.LayoutUpdated(dbus.UInt32(self.revision), dbus.Int32(0))
        if str(event_id) == 'clicked' and int(node_id) == 9:
            GLib.idle_add(loop.quit)

    @dbus.service.signal(MENU_IFACE, signature='ui')
    def LayoutUpdated(self, revision, parent):
        pass


bus = dbus.SessionBus()
mode = config.get('register', 'name')
item_path = '/StatusNotifierItem' if mode == 'name' else '/org/ayatana/NotificationItem/fake_item'
item = Item(bus, item_path)
menu = Menu(bus) if config.get('menu') else None
keep_name = None
if mode == 'name':
    well_known = f'org.kde.StatusNotifierItem-{os.getpid()}-1'
    keep_name = dbus.service.BusName(well_known, bus)
    argument = well_known
elif mode == 'path':
    argument = item_path
else:
    argument = bus.get_unique_name() + item_path

watcher = dbus.Interface(bus.get_object('org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher'),
                         'org.kde.StatusNotifierWatcher')
watcher.RegisterStatusNotifierItem(argument)
record(call='registered', argument=argument, unique=bus.get_unique_name())
loop = GLib.MainLoop()
loop.run()
