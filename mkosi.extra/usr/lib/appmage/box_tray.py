"""Export selected guest StatusNotifierItems on independent desktop connections."""
import itertools
import os
import re

import dbus
import dbus.service
from gi.repository import GLib

WATCH = "org.kde.StatusNotifierWatcher"
WATCH_PATH = "/StatusNotifierWatcher"
ITEM = "org.kde.StatusNotifierItem"
ITEM_PATH = "/StatusNotifierItem"
MENU = "com.canonical.dbusmenu"
MENU_PATH = "/MenuBar"
BUS = "org.freedesktop.DBus"
PROPS = BUS + ".Properties"
SEQUENCE = itertools.count(1)


def refused(message):
    return dbus.exceptions.DBusException(message, name=BUS + ".Error.AccessDenied")


def theme_icon(value):
    # Host icon lookup must never see a path from a guest.
    return str(value) if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,191}", value) else ""


def pixmaps(values):
    images = dbus.Array([], signature="(iiay)")
    if isinstance(values, dbus.Array) and values.signature == "(iiay)":
        for width, height, data in values[:8]:
            if 0 < width <= 256 and 0 < height <= 256 and len(data) == width * height * 4:
                images.append((width, height, dbus.ByteArray(bytes(data))))
    return images


def menu_layout(node, remaining, depth=0):
    # Never forward arbitrary variants (including descriptors) to the host.
    if depth > 12 or remaining[0] <= 0:
        raise ValueError("Menu too large")
    remaining[0] -= 1
    number, properties, children = node
    result = {}
    for key in ("label", "type", "toggle-type", "children-display", "disposition"):
        if isinstance(properties.get(key), str):
            result[key] = dbus.String(properties[key][:256])
    for key in ("enabled", "visible"):
        if isinstance(properties.get(key), dbus.Boolean):
            result[key] = properties[key]
    if isinstance(properties.get("toggle-state"), dbus.Int32):
        result["toggle-state"] = properties["toggle-state"]
    if "icon-name" in properties:
        result["icon-name"] = dbus.String(theme_icon(properties["icon-name"]))
    return dbus.Struct((dbus.Int32(number), dbus.Dictionary(result, signature="sv"),
                        dbus.Array([menu_layout(child, remaining, depth + 1) for child in children], signature="v")),
                       signature="ia{sv}av")


class Menu(dbus.service.Object):
    def __init__(self, item):
        super().__init__(item.connection, MENU_PATH)
        self.item = item
        self.path = None
        self.match = None

    def use(self, path):
        if self.path == path:
            return
        if self.match:
            self.match.remove()
            self.match = None
        self.path = path
        if path:
            self.match = self.item.guest.add_signal_receiver(
                self.LayoutUpdated, "LayoutUpdated", MENU, bus_name=self.item.sender, path=path)

    def call(self, method, signature, args, reply, error):
        if not self.path:
            raise refused("No menu")
        self.item.guest.call_async(self.item.sender, self.path, MENU, method, signature, args,
                                   reply, lambda exc: error(refused("Menu unavailable")), timeout=3)

    @dbus.service.method(MENU, in_signature="iias", out_signature="u(ia{sv}av)", async_callbacks=("reply", "error"))
    def GetLayout(self, parent, depth, properties, reply, error):
        def received(revision, layout):
            try:
                clean = menu_layout(layout, [512])
                version = dbus.UInt32(revision)
            except (TypeError, ValueError, OverflowError, AttributeError):
                error(refused("Invalid menu"))
                return
            reply(version, clean)

        self.call("GetLayout", "iias", (parent, depth, properties), received, error)

    @dbus.service.method(MENU, in_signature="isvu", out_signature="", async_callbacks=("reply", "error"))
    def Event(self, number, event, data, timestamp, reply, error):
        if event not in ("clicked", "hovered", "opened", "closed"):
            raise refused("Unknown menu event")
        self.call("Event", "isvu", (number, event, dbus.String(""), timestamp), reply, error)

    @dbus.service.method(MENU, in_signature="i", out_signature="b", async_callbacks=("reply", "error"))
    def AboutToShow(self, number, reply, error):
        self.call("AboutToShow", "i", (number,), reply, error)

    @dbus.service.signal(MENU, signature="ui")
    def LayoutUpdated(self, revision, parent):
        pass


class Item(dbus.service.Object):
    """Cache validated properties so a stalled guest cannot block panel reads."""

    def __init__(self, guest, sender, path, host):
        super().__init__(host, ITEM_PATH)
        self.guest, self.sender, self.path = guest, sender, path
        self.host = host
        self.host.set_exit_on_disconnect(False)
        self.name = dbus.service.BusName(f"org.kde.StatusNotifierItem-{os.getpid()}-{next(SEQUENCE)}",
                                         host, do_not_queue=True)
        self.menu = Menu(self)
        self.properties = {}
        self.refreshing = self.again = self.closed = False
        self.timer = 0
        self.matches = [guest.add_signal_receiver(self.schedule, event, ITEM, bus_name=sender, path=path)
                        for event in ("NewIcon", "NewTitle", "NewStatus", "NewToolTip",
                                      "NewOverlayIcon", "NewAttentionIcon")]
        self.matches.append(guest.add_signal_receiver(self.schedule, "PropertiesChanged", PROPS,
                                                      bus_name=sender, path=path, arg0=ITEM))
        self.refresh()

    def close(self):
        self.closed = True
        if self.timer:
            GLib.source_remove(self.timer)
        for match in self.matches:
            match.remove()
        self.menu.use(None)
        self.menu.remove_from_connection()
        self.remove_from_connection()
        self.name = None
        self.host.close()

    def schedule(self, *_):
        if not self.closed and not self.timer:
            self.timer = GLib.timeout_add(80, self.refresh)

    def refresh(self):
        self.timer = 0
        if self.refreshing:
            self.again = True
            return False
        self.refreshing = True
        self.guest.call_async(self.sender, self.path, PROPS, "GetAll", "s", (ITEM,),
                              self.received, lambda exc: self.received(None), timeout=3, byte_arrays=True)
        return False

    def received(self, raw):
        self.refreshing = False
        if self.closed:
            return
        if self.again:
            self.again = False
            self.schedule()
        if not isinstance(raw, dict):
            return
        props = {}
        for key in ("Category", "Id", "Title", "Status"):
            if isinstance(raw.get(key), str):
                props[key] = dbus.String(raw[key][:256])
        for prefix in ("", "Overlay", "Attention"):
            props[prefix + "IconName"] = dbus.String(theme_icon(raw.get(prefix + "IconName")))
            props[prefix + "IconPixmap"] = pixmaps(raw.get(prefix + "IconPixmap"))
        tip = raw.get("ToolTip")
        if isinstance(tip, tuple) and len(tip) == 4 and isinstance(tip[2], str) and isinstance(tip[3], str):
            props["ToolTip"] = dbus.Struct((theme_icon(tip[0]), pixmaps(tip[1]), tip[2][:256], tip[3][:512]),
                                           signature="sa(iiay)ss")
        if isinstance(raw.get("ItemIsMenu"), dbus.Boolean):
            props["ItemIsMenu"] = raw["ItemIsMenu"]
        menu = raw.get("Menu")
        if not isinstance(menu, dbus.ObjectPath) or menu in ("/", "/NO_DBUSMENU"):
            menu = None
        self.menu.use(menu)
        if menu:
            props["Menu"] = dbus.ObjectPath(MENU_PATH)
        old, self.properties = self.properties, props
        if not old:
            self.register()
        elif old != props:
            self.NewIcon()
            if old.get("Title") != props.get("Title"):
                self.NewTitle()
            if old.get("Status") != props.get("Status"):
                self.NewStatus(props.get("Status", "Active"))
            if old.get("ToolTip") != props.get("ToolTip"):
                self.NewToolTip()

    def register(self):
        if self.properties and not self.closed:
            self.host.call_async(WATCH, WATCH_PATH, WATCH, "RegisterStatusNotifierItem", "s",
                                 (self.name.get_name(),), lambda: None, lambda exc: None, timeout=3)

    @dbus.service.method(PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface != ITEM:
            raise refused("Unknown interface")
        return self.properties

    @dbus.service.method(PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface, key):
        if key not in self.GetAll(interface):
            raise refused("Unknown property")
        return self.properties[key]

    def invoke(self, method, signature, args, reply, error):
        self.guest.call_async(self.sender, self.path, ITEM, method, signature, args,
                              reply, lambda exc: error(refused("Tray item unavailable")), timeout=3)

    @dbus.service.method(ITEM, in_signature="ii", out_signature="", async_callbacks=("reply", "error"))
    def Activate(self, x, y, reply, error):
        self.invoke("Activate", "ii", (x, y), reply, error)

    @dbus.service.method(ITEM, in_signature="ii", out_signature="", async_callbacks=("reply", "error"))
    def ContextMenu(self, x, y, reply, error):
        self.invoke("ContextMenu", "ii", (x, y), reply, error)

    @dbus.service.method(ITEM, in_signature="ii", out_signature="", async_callbacks=("reply", "error"))
    def SecondaryActivate(self, x, y, reply, error):
        self.invoke("SecondaryActivate", "ii", (x, y), reply, error)

    @dbus.service.method(ITEM, in_signature="is", out_signature="", async_callbacks=("reply", "error"))
    def Scroll(self, delta, orientation, reply, error):
        self.invoke("Scroll", "is", (delta, orientation), reply, error)

    @dbus.service.signal(ITEM, signature="")
    def NewIcon(self):
        pass

    @dbus.service.signal(ITEM, signature="")
    def NewTitle(self):
        pass

    @dbus.service.signal(ITEM, signature="s")
    def NewStatus(self, status):
        pass

    @dbus.service.signal(ITEM, signature="")
    def NewToolTip(self):
        pass


class Tray(dbus.service.Object):
    def __init__(self, guest, host, connect=lambda: dbus.SessionBus(private=True)):
        super().__init__(guest, WATCH_PATH)
        self.name = dbus.service.BusName(WATCH, guest, do_not_queue=True)
        self.connect = connect
        self.items = {}
        guest.add_signal_receiver(self.lost, "NameOwnerChanged", BUS, bus_name=BUS, path="/org/freedesktop/DBus")
        host.add_signal_receiver(self.desktop, "NameOwnerChanged", BUS, bus_name=BUS,
                                 path="/org/freedesktop/DBus", arg0=WATCH)

    def desktop(self, name, old, current):
        if current:
            for item in self.items.values():
                item.register()

    def lost(self, name, old, current):
        if old:
            for key, item in list(self.items.items()):
                if old == item.sender and name in (key, item.sender):
                    del self.items[key]
                    item.close()
                    self.StatusNotifierItemUnregistered(key)

    @dbus.service.method(WATCH, in_signature="s", out_signature="", sender_keyword="sender")
    def RegisterStatusNotifierItem(self, service, sender=None):
        if service.startswith("/"):
            try:
                dbus.validate_object_path(service)
            except ValueError:
                raise refused("Invalid tray path") from None
            path = service
            key = sender + path
        else:
            if not service or self.connection.get_name_owner(service) != sender:
                raise refused("Only the owner can register a tray item")
            key, path = service, ITEM_PATH
        if key in self.items:
            return
        if len(self.items) >= 32:
            raise refused("Tray item limit reached")
        self.items[key] = Item(self.connection, sender, path, self.connect())
        self.StatusNotifierItemRegistered(key)

    @dbus.service.method(PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface != WATCH:
            raise refused("Unknown interface")
        return {"RegisteredStatusNotifierItems": dbus.Array(list(self.items), signature="s"),
                "IsStatusNotifierHostRegistered": dbus.Boolean(True), "ProtocolVersion": dbus.Int32(0)}

    @dbus.service.method(PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface, key):
        if key not in self.GetAll(interface):
            raise refused("Unknown property")
        return self.GetAll(interface)[key]

    @dbus.service.signal(WATCH, signature="s")
    def StatusNotifierItemRegistered(self, key):
        pass

    @dbus.service.signal(WATCH, signature="s")
    def StatusNotifierItemUnregistered(self, key):
        pass
