#!/usr/bin/env python3
import sys
import os
import time
import dbus
import dbus.service
import dbus.mainloop.glib
from gi.repository import GLib

# Ensure GLib main loop integration is enabled
dbus.mainloop.glib.threads_init()
dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)


def send_dbus_notification(title, message):
    try:
        bus = dbus.SessionBus()
        obj = bus.get_object('org.freedesktop.Notifications', '/org/freedesktop/Notifications')
        notif_iface = dbus.Interface(obj, 'org.freedesktop.Notifications')
        
        app_name = dbus.String("TrayTester")
        replaces_id = dbus.UInt32(0)
        app_icon = dbus.String("bi-bell-fill")
        summary = dbus.String(title)
        body = dbus.String(message)
        actions = dbus.Array([], signature='s')
        hints = dbus.Dictionary({}, signature='sv')
        expire_timeout = dbus.Int32(-1)
        
        notif_iface.Notify(app_name, replaces_id, app_icon, summary, body, actions, hints, expire_timeout)
        print(f"[Tray Tester] Triggered standard D-Bus notification: {title} - {message}")
    except Exception as e:
        print(f"[Tray Tester] Failed to send D-Bus notification: {e}")


class TrayItem(dbus.service.Object):
    def __init__(self, bus):
        # Claim unique SNI bus name
        self.bus_name = dbus.service.BusName('org.kde.StatusNotifierItem.AppMageTrayTest', bus)
        dbus.service.Object.__init__(self, bus, '/StatusNotifierItem')
        self.icon_names = ["/usr/share/appmage/logo.png", "bi-check-circle-fill", "bi-heart-fill", "bi-star-fill"]
        self.icon_index = 0

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='ss', out_signature='v')
    def Get(self, interface_name, property_name):
        if interface_name == 'org.kde.StatusNotifierItem':
            if property_name == 'Category': return dbus.String('ApplicationStatus')
            elif property_name == 'Id': return dbus.String('AppMageTrayTest')
            elif property_name == 'Title': return dbus.String('Tray Test Utility')
            elif property_name == 'Status': return dbus.String('Active')
            elif property_name == 'IconName': return dbus.String(self.icon_names[self.icon_index])
            elif property_name == 'AttentionIconName': return dbus.String('bi-bell')
            elif property_name == 'Menu': return dbus.ObjectPath('/MenuBar')
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface_name):
        if interface_name == 'org.kde.StatusNotifierItem':
            return {
                'Category': dbus.String('ApplicationStatus'),
                'Id': dbus.String('AppMageTrayTest'),
                'Title': dbus.String('Tray Test Utility'),
                'Status': dbus.String('Active'),
                'IconName': dbus.String(self.icon_names[self.icon_index]),
                'AttentionIconName': dbus.String('bi-bell'),
                'Menu': dbus.ObjectPath('/MenuBar')
            }
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')

    @dbus.service.method('org.kde.StatusNotifierItem', in_signature='ii', out_signature='')
    def Activate(self, x, y):
        print(f"[Tray Tester] Activate (click) received at coordinates ({x}, {y})")
        import threading
        threading.Thread(
            target=send_dbus_notification,
            args=("Icon Clicked", "Standard D-Bus Activate method was triggered successfully!"),
            daemon=True
        ).start()

    @dbus.service.method('org.kde.StatusNotifierItem', in_signature='ii', out_signature='')
    def ContextMenu(self, x, y):
        print(f"[Tray Tester] ContextMenu requested at ({x}, {y})")

    @dbus.service.signal('org.kde.StatusNotifierItem', signature='')
    def NewIcon(self):
        pass

    @dbus.service.signal('org.kde.StatusNotifierItem', signature='')
    def NewTitle(self):
        pass

    @dbus.service.signal('org.kde.StatusNotifierItem', signature='s')
    def NewStatus(self, status):
        pass

    def cycle_icon(self):
        self.icon_index = (self.icon_index + 1) % len(self.icon_names)
        new_icon = self.icon_names[self.icon_index]
        print(f"[Tray Tester] Cycling icon to: {new_icon}")
        self.NewIcon()
        import threading
        threading.Thread(
            target=send_dbus_notification,
            args=("Icon Changed", f"Tray icon updated to {new_icon}"),
            daemon=True
        ).start()


class DBusMenu(dbus.service.Object):
    def __init__(self, bus, tray_item):
        dbus.service.Object.__init__(self, bus, '/MenuBar')
        self.tray_item = tray_item

    @dbus.service.method('com.canonical.dbusmenu', in_signature='iias', out_signature='u(ia{sv}av)')
    def GetLayout(self, parentId, recursionDepth, propertyNames):
        # Standard Menu Layout
        layout = (
            0,
            dbus.Struct((
                0,
                dbus.Dictionary({}, signature='sv'),
                dbus.Array([
                    dbus.Struct((
                        1,
                        dbus.Dictionary({'label': dbus.String('Trigger Test Notification')}, signature='sv'),
                        dbus.Array([], signature='v')
                    ), signature='(ia{sv}av)'),
                    dbus.Struct((
                        2,
                        dbus.Dictionary({'label': dbus.String('Change Icon')}, signature='sv'),
                        dbus.Array([], signature='v')
                    ), signature='(ia{sv}av)'),
                    dbus.Struct((
                        3,
                        dbus.Dictionary({'type': dbus.String('separator'), 'label': dbus.String('')}, signature='sv'),
                        dbus.Array([], signature='v')
                    ), signature='(ia{sv}av)'),
                    dbus.Struct((
                        4,
                        dbus.Dictionary({'label': dbus.String('Exit Tester')}, signature='sv'),
                        dbus.Array([], signature='v')
                    ), signature='(ia{sv}av)')
                ], signature='v')
            ), signature='(ia{sv}av)')
        )
        return layout


    @dbus.service.method('com.canonical.dbusmenu', in_signature='isvu', out_signature='')
    def Event(self, id, eventId, data, timestamp):
        print(f"[Tray Tester Menu] Event ID={id} eventId={eventId} received.")
        if eventId == "clicked":
            if id == 1:
                import threading
                threading.Thread(
                    target=send_dbus_notification,
                    args=("D-Bus Menu Action", "You successfully triggered this from the D-Bus context menu!"),
                    daemon=True
                ).start()
            elif id == 2:
                self.tray_item.cycle_icon()
            elif id == 4:
                print("[Tray Tester] Exit selected. Exiting mainloop...")
                loop.quit()


if __name__ == '__main__':
    print("[Tray Tester] Initializing standard-compliant D-Bus StatusNotifierItem & Menu...")
    time.sleep(1)

    try:
        bus = dbus.SessionBus()
    except Exception as e:
        print(f"[Tray Tester] Failed to connect to Session Bus: {e}", file=sys.stderr)
        sys.exit(1)

    # Instantiate Item and Menu
    item = TrayItem(bus)
    menu = DBusMenu(bus, item)

    # Register item to watcher
    try:
        watcher_obj = bus.get_object('org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher')
        watcher_iface = dbus.Interface(watcher_obj, 'org.kde.StatusNotifierWatcher')
        watcher_iface.RegisterStatusNotifierItem('org.kde.StatusNotifierItem.AppMageTrayTest')
        print("[Tray Tester] Registered successfully with StatusNotifierWatcher.")
    except Exception as e:
        print(f"[Tray Tester] Watcher registration failed: {e}", file=sys.stderr)

    send_dbus_notification("Tester Started", "Standard compliant Tray & Notification tester is ready.")

    loop = GLib.MainLoop()
    try:
        loop.run()
    except KeyboardInterrupt:
        print("[Tray Tester] Interrupted.")
    print("[Tray Tester] Exited.")
