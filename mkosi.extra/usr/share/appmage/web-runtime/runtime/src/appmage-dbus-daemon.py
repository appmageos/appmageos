#!/usr/bin/env python3
import sys
import os
import base64
import html
import itertools
import logging
import re
import json
import urllib.request
import threading
import queue
import socket
import socketserver
import struct
import time
import zlib
from http.server import BaseHTTPRequestHandler
import dbus
import dbus.service
import dbus.mainloop.glib
from gi.repository import GLib

# Logs go to this unit's journal (journalctl --user -u appmage-session-services),
# never to a shared file such as /tmp (keyring spec §7.7).
try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except Exception:
    pass

# Set up glib main loop for dbus

dbus.mainloop.glib.threads_init()
dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)

def post_to_unix_socket(path, data):
    uid = os.getuid()
    socket_path = f"/run/appmage/sessions/{uid}/runtime.sock"
    if not os.path.exists(socket_path):
        return False
    try:
        payload = json.dumps(data).encode('utf-8')
        headers = (
            f"POST {path} HTTP/1.1\r\n"
            f"Host: localhost\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(payload)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode('utf-8')
        
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(1.0)
        s.connect(socket_path)
        s.sendall(headers + payload)
        
        # Read response to clean up socket
        response = b""
        while True:
            chunk = s.recv(4096)
            if not chunk:
                break
            response += chunk
        s.close()
        return True
    except Exception as e:
        logging.getLogger("appmage-dbus-daemon.tray").warning(
            "Session runtime socket post failed", extra={"APPMAGE_COMPONENT": "dbus-daemon", "APPMAGE_EVENT": "runtime.post.failed",
                                                         "APPMAGE_FIELDS": {"route": path, "error": type(e).__name__}})
        return False

def _hint_value(value):
    """A D-Bus hint as plain JSON (only the simple types the centre reads)."""
    if isinstance(value, (dbus.Boolean, bool)):
        return bool(value)
    if isinstance(value, (dbus.Byte, dbus.Int16, dbus.UInt16, dbus.Int32, dbus.UInt32, dbus.Int64, dbus.UInt64, int)):
        return int(value)
    if isinstance(value, (dbus.String, dbus.ObjectPath, str)):
        return str(value)[:512]
    return None


NOTIFICATION_HINTS = ("desktop-entry", "resident", "transient", "urgency", "category")


class NotificationService(dbus.service.Object):
    """org.freedesktop.Notifications (Desktop Notifications spec 1.3).

    Each Notify becomes a record in the notification centre (OSNotificationService, over the
    session runtime socket). Clicking it there, its buttons and dismissing it come back through
    org.appmage.NotificationControl, so ActionInvoked / ActivationToken / NotificationClosed are
    emitted by this, the name owner, as libnotify clients require.
    """

    def __init__(self, bus):
        dbus.service.Object.__init__(self, bus, '/org/freedesktop/Notifications')
        # Ids are unique for this server's lifetime (spec 1.3). The centre keeps records across a
        # restart of this daemon and keys them by id, so a restart must not start again at 1 (that
        # silently replaced older, unrelated notifications): start from the clock instead.
        self._next_id = max(1, int(time.time()) & 0x3fffffff)
        # Ids not yet closed: NotificationClosed is emitted once per notification (spec 1.3,
        # "Signals"), even when the app closes it and the centre then clears it too.
        self._open_ids = set()

    @dbus.service.method('org.freedesktop.Notifications',
                         in_signature='susssasa{sv}i',
                         out_signature='u')
    def Notify(self, app_name, replaces_id, app_icon, summary, body, actions, hints, expire_timeout):
        nid = int(replaces_id) if replaces_id > 0 else self._next_id
        if replaces_id == 0:
            self._next_id += 1
        self._open_ids.add(nid)

        kept_hints = {}
        for key in NOTIFICATION_HINTS:
            if key in hints:
                value = _hint_value(hints[key])
                if value is not None:
                    kept_hints[key] = value

        data = {
            "dbusId": nid,
            "title": str(summary),
            "text": str(body),
            "appName": str(app_name),
            "icon": str(app_icon),
            "actions": [str(item) for item in list(actions)[:32]],
            "hints": kept_hints,
            "expireTimeout": int(expire_timeout),
        }

        # Forward directly to user's runtime socket
        post_to_unix_socket("/api/notification", data)

        return dbus.UInt32(nid)

    @dbus.service.method('org.freedesktop.Notifications', in_signature='u', out_signature='')
    def CloseNotification(self, nid):
        post_to_unix_socket("/api/notification/close", {"id": int(nid)})
        self._closed(nid, 3)

    def _closed(self, nid, reason):
        if int(nid) in self._open_ids:
            self._open_ids.discard(int(nid))
            self.NotificationClosed(dbus.UInt32(nid), dbus.UInt32(reason))

    @dbus.service.method('org.freedesktop.Notifications', in_signature='', out_signature='ssss')
    def GetServerInformation(self):
        return ("AppMageOS Notification Daemon", "AppMage", "1.0", "1.3")

    @dbus.service.method('org.freedesktop.Notifications', in_signature='', out_signature='as')
    def GetCapabilities(self):
        # "persistence": notifications stay in the notification centre after their toast.
        return ["body", "actions", "persistence"]

    @dbus.service.signal('org.freedesktop.Notifications', signature='us')
    def ActionInvoked(self, nid, action_key):
        pass

    @dbus.service.signal('org.freedesktop.Notifications', signature='us')
    def ActivationToken(self, nid, activation_token):
        pass

    @dbus.service.signal('org.freedesktop.Notifications', signature='uu')
    def NotificationClosed(self, nid, reason):
        pass

    def _same_user(self, sender):
        try:
            return int(self.connection.get_unix_user(sender)) == os.getuid()
        except Exception:
            return False

    # The session's own notification centre (OSNotificationService) reports what the person did.
    @dbus.service.method('org.appmage.NotificationControl', in_signature='uss', out_signature='',
                         sender_keyword='sender')
    def InvokeAction(self, nid, action_key, activation_token, sender=None):
        if not self._same_user(sender):
            raise dbus.exceptions.DBusException('Not allowed', name='org.freedesktop.DBus.Error.AccessDenied')
        if activation_token:
            self.ActivationToken(dbus.UInt32(nid), dbus.String(activation_token))
        self.ActionInvoked(dbus.UInt32(nid), dbus.String(action_key))

    @dbus.service.method('org.appmage.NotificationControl', in_signature='uu', out_signature='',
                         sender_keyword='sender')
    def Close(self, nid, reason, sender=None):
        if not self._same_user(sender):
            raise dbus.exceptions.DBusException('Not allowed', name='org.freedesktop.DBus.Error.AccessDenied')
        self._closed(nid, reason if 1 <= reason <= 4 else 4)


# ---------------------------------------------------------------------------
# System tray: StatusNotifierWatcher + host side of StatusNotifierItem and com.canonical.dbusmenu.
#
# Spec: project/docs/architecture/design/ui/desktop-shell-integration-architecture.md, "System tray
# (StatusNotifierItem)". Standards: freedesktop/KDE StatusNotifierItem 0.4
# (https://www.freedesktop.org/wiki/Specifications/StatusNotifierItem/) and the dbusmenu interface
# (com.canonical.dbusmenu). Behaviour matches the reference hosts (KDE plasma-workspace
# statusnotifierwatcher, waybar's sni module, the GNOME AppIndicator extension):
#   * RegisterStatusNotifierItem takes a bus name, an object path (then the item is the caller's unique
#     name + that path: libappindicator/Ayatana, Qt, Electron) or "busname/path". The item id is the
#     bus name followed by the path, exactly as KDE and waybar publish it.
#   * An item is removed when its bus name loses its owner (NameOwnerChanged), never by polling, and
#     StatusNotifierItemUnregistered is emitted with the same id.
#   * Properties are re-read only when the item emits one of its New* signals (scoped to that item's
#     sender and path), never on a timer.
#   * This daemon is the host for the panel, so IsStatusNotifierHostRegistered is true; without it
#     libappindicator, Qt and Electron decide there is no tray and never register.
# ---------------------------------------------------------------------------

SNI_WATCHER_IFACE = 'org.kde.StatusNotifierWatcher'
SNI_ITEM_IFACES = ('org.kde.StatusNotifierItem', 'org.freedesktop.StatusNotifierItem')
DBUSMENU_IFACE = 'com.canonical.dbusmenu'
DBUS_PROPS_IFACE = 'org.freedesktop.DBus.Properties'
SNI_DEFAULT_ITEM_PATH = '/StatusNotifierItem'
SNI_PROTOCOL_VERSION = 0
SNI_ITEM_SIGNALS = ('NewTitle', 'NewIcon', 'NewAttentionIcon', 'NewOverlayIcon', 'NewToolTip',
                    'NewStatus', 'NewMenu', 'NewIconThemePath')
SNI_CALL_TIMEOUT = 5.0
TRAY_ICON_TARGET_PX = 32      # 16 CSS px on a 2x output
TRAY_ICON_MAX_PX = 64
TRAY_ICON_FILE_MAX_BYTES = 512 * 1024
TRAY_ICON_EXTENSIONS = {'.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg'}
TRAY_MAX_ITEMS = 64
TRAY_MENU_MAX_NODES = 512


class _JsonLineFormatter(logging.Formatter):
    """One JSON object per line on stderr, which the unit's journal keeps (structured logging standard)."""

    def format(self, record):
        entry = {"level": record.levelname.lower(), "msg": record.getMessage(),
                 "component": getattr(record, "APPMAGE_COMPONENT", record.name),
                 "event": getattr(record, "APPMAGE_EVENT", "")}
        fields = getattr(record, "APPMAGE_FIELDS", None)
        if fields:
            entry.update(fields)
        return json.dumps(entry, default=str)


def _make_tray_logger():
    logger = logging.getLogger("appmage-dbus-daemon.tray")
    if not logger.handlers:
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(_JsonLineFormatter())
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
        logger.propagate = False
    return logger


tray_logger = _make_tray_logger()


def tray_log(level, message, event, **fields):
    tray_logger.log(level, message, extra={"APPMAGE_COMPONENT": "dbus-daemon:tray", "APPMAGE_EVENT": event,
                                           "APPMAGE_FIELDS": fields})


def _png_from_rgba(width, height, rgba):
    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    stride = width * 4
    raw = b''.join(b'\x00' + bytes(rgba[row * stride:(row + 1) * stride]) for row in range(height))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b''))


def _scale_rgba(width, height, rgba, max_px):
    """Nearest-neighbour downscale so the larger side is at most max_px."""
    scale = max(width, height) / float(max_px)
    if scale <= 1:
        return width, height, rgba
    new_w, new_h = max(1, int(round(width / scale))), max(1, int(round(height / scale)))
    out = bytearray(new_w * new_h * 4)
    for y in range(new_h):
        src_row = min(height - 1, int(y * scale)) * width
        for x in range(new_w):
            src = (src_row + min(width - 1, int(x * scale))) * 4
            dst = (y * new_w + x) * 4
            out[dst:dst + 4] = rgba[src:src + 4]
    return new_w, new_h, out


def sni_pixmap_to_data_url(pixmaps, target=TRAY_ICON_TARGET_PX):
    """IconPixmap a(iiay): ARGB32 in network byte order. Pick the smallest image at least `target`
    pixels (else the largest), convert to RGBA PNG and return a data: URL, or None."""
    valid = []
    for entry in list(pixmaps or [])[:32]:
        try:
            width, height, data = int(entry[0]), int(entry[1]), bytes(bytearray(entry[2]))
        except (TypeError, ValueError, IndexError):
            continue
        if 0 < width <= 1024 and 0 < height <= 1024 and len(data) == width * height * 4:
            valid.append((width, height, data))
    if not valid:
        return None
    large_enough = [p for p in valid if min(p[0], p[1]) >= target]
    width, height, argb = min(large_enough, key=lambda p: p[0] * p[1]) if large_enough else max(valid, key=lambda p: p[0] * p[1])
    rgba = bytearray(len(argb))
    rgba[0::4], rgba[1::4], rgba[2::4], rgba[3::4] = argb[1::4], argb[2::4], argb[3::4], argb[0::4]
    width, height, rgba = _scale_rgba(width, height, rgba, TRAY_ICON_MAX_PX)
    return "data:image/png;base64," + base64.b64encode(_png_from_rgba(width, height, rgba)).decode('ascii')


def _icon_file_data_url(path):
    mime = TRAY_ICON_EXTENSIONS.get(os.path.splitext(path)[1].lower())
    if not mime:
        return None
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > TRAY_ICON_FILE_MAX_BYTES:
            return None
        with open(path, 'rb') as handle:
            return f"data:{mime};base64," + base64.b64encode(handle.read()).decode('ascii')
    except OSError:
        return None


def _find_in_theme_path(name, theme_path):
    """An icon name looked up in the item's IconThemePath (KDE extension), like waybar's findIconInThemePath:
    the directory itself, then <dir>/<theme>/<size>/<context>/, preferring the size nearest the target."""
    if not theme_path or '/' in name or not os.path.isdir(theme_path):
        return None
    best, best_score, seen = None, None, 0
    for root, dirs, files in os.walk(theme_path):
        depth = root[len(theme_path):].count(os.sep)
        if depth >= 4:
            dirs[:] = []
        seen += len(files)
        if seen > 4000:
            break
        for ext in ('.png', '.svg'):
            if name + ext not in files:
                continue
            size_match = re.search(r'(\d+)x\d+', root)
            if ext == '.svg' or 'scalable' in root:
                score = 0
            elif size_match:
                score = abs(int(size_match.group(1)) - TRAY_ICON_TARGET_PX)
            else:
                score = 1
            if best_score is None or score < best_score:
                best, best_score = os.path.join(root, name + ext), score
    return best


def sni_icon(name, pixmaps, theme_path):
    """(iconName, iconUrl) for one of an item's icons. A file path or a name found in IconThemePath is
    sent as a data: URL (the panel page cannot read the app's files); a plain theme name is left for
    the panel's /assets/icons lookup; IconPixmap is used when there is no usable name."""
    name = str(name or '').strip()[:256]
    if name.startswith('/'):
        url = _icon_file_data_url(name)
        if url:
            return '', url
        name = ''
    elif name:
        found = _find_in_theme_path(name, str(theme_path or ''))
        if found:
            url = _icon_file_data_url(found)
            if url:
                return name, url
    url = sni_pixmap_to_data_url(pixmaps)
    if url and not name:
        return '', url
    if url and name:
        # A theme name the panel may not have, plus the app's own pixels: the pixels are certain.
        return name, url
    return name, None


def _plain_text(markup, limit=512):
    text = re.sub(r'<br\s*/?>', '\n', str(markup or ''), flags=re.I)
    text = html.unescape(re.sub(r'<[^>]*>', '', text))
    return text.strip()[:limit]


def sni_tooltip(value):
    """ToolTip (sa(iiay)ss): icon name, icon pixmaps, title, description (description may hold markup)."""
    try:
        return {"title": _plain_text(value[2], 256), "text": _plain_text(value[3])}
    except (TypeError, IndexError):
        return {"title": "", "text": ""}


def dbusmenu_label(label):
    """Mnemonics: a single '_' marks the access key and is dropped, '__' is a literal underscore."""
    return re.sub(r'_(_?)', lambda m: '_' if m.group(1) else '', str(label or ''))[:256]


def parse_dbusmenu_node(node, budget=None):
    """One (ia{sv}av) layout node as plain JSON, with the dbusmenu property defaults applied."""
    budget = budget if budget is not None else [TRAY_MENU_MAX_NODES]
    budget[0] -= 1
    node_id, props = int(node[0]), dict(node[1]) if len(node) > 1 else {}
    kind = str(props.get('type', 'standard'))
    icon_data = props.get('icon-data')
    icon_url = None
    if icon_data is not None and len(icon_data) <= TRAY_ICON_FILE_MAX_BYTES:
        icon_url = "data:image/png;base64," + base64.b64encode(bytes(bytearray(icon_data))).decode('ascii')
    toggle_type = str(props.get('toggle-type', ''))
    children = []
    if len(node) > 2:
        for child in node[2]:
            if budget[0] <= 0:
                break
            children.append(parse_dbusmenu_node(child, budget))
    shortcut = props.get('shortcut')
    shortcut_text = ''
    if shortcut:
        try:
            shortcut_text = ', '.join('+'.join(str(k) for k in combo) for combo in shortcut)[:64]
        except TypeError:
            shortcut_text = ''
    return {
        "id": node_id,
        "type": 'separator' if kind == 'separator' else 'standard',
        "label": dbusmenu_label(props.get('label', '')),
        "enabled": bool(props.get('enabled', True)),
        "visible": bool(props.get('visible', True)),
        "iconName": str(props.get('icon-name', ''))[:256],
        "iconUrl": icon_url,
        "toggleType": toggle_type if toggle_type in ('checkmark', 'radio') else '',
        "toggleState": int(props.get('toggle-state', -1)),
        "shortcut": shortcut_text,
        "childrenDisplay": str(props.get('children-display', '')),
        "children": children,
    }


def _valid_object_path(path):
    try:
        dbus.validate_object_path(path)
        return True
    except (TypeError, ValueError):
        return False


def _valid_bus_name(name):
    try:
        dbus.validate_bus_name(name)
        return True
    except (TypeError, ValueError):
        return False


class TrayItem:
    """One registered StatusNotifierItem: where it lives and what it last reported."""

    def __init__(self, item_id, bus_name, path):
        self.id = item_id
        self.bus_name = bus_name
        self.path = path
        self.iface = SNI_ITEM_IFACES[0]
        self.props = {}
        self.ready = False
        self.matches = []
        self.menu_matches = []
        self.menu_path = ''
        self.menu_revision = 0
        self.name_watch = None
        self.refresh_source = None
        self.order = 0
        self._icons = None

    def set_props(self, props):
        self.props = props
        self._icons = None

    def snapshot(self):
        p = self.props
        if self._icons is None:
            theme = p.get('IconThemePath')
            self._icons = (sni_icon(p.get('IconName'), p.get('IconPixmap'), theme),
                           sni_icon(p.get('AttentionIconName'), p.get('AttentionIconPixmap'), theme),
                           sni_icon(p.get('OverlayIconName'), p.get('OverlayIconPixmap'), theme))
        (icon_name, icon_url), (attention_name, attention_url), (overlay_name, overlay_url) = self._icons
        status = str(p.get('Status', 'Active'))
        return {
            "service": self.id,        # the item id, as hosts publish it ("busname/path")
            "id": str(p.get('Id', ''))[:256],
            "title": str(p.get('Title', ''))[:256],
            "category": str(p.get('Category', 'ApplicationStatus'))[:64],
            "status": status if status in ('Active', 'Passive', 'NeedsAttention') else 'Active',
            "iconName": icon_name,
            "iconUrl": icon_url,
            "attentionIconName": attention_name,
            "attentionIconUrl": attention_url,
            "overlayIconName": overlay_name,
            "overlayIconUrl": overlay_url,
            "tooltip": sni_tooltip(p.get('ToolTip')) if 'ToolTip' in p else {"title": "", "text": ""},
            "itemIsMenu": bool(p.get('ItemIsMenu', False)),
            "hasMenu": bool(self.menu_path),
            "windowId": int(p.get('WindowId', 0) or 0),
            "menuRevision": self.menu_revision,
        }


class StatusNotifierWatcher(dbus.service.Object):
    def __init__(self, bus, publish=None, host_name=None):
        dbus.service.Object.__init__(self, bus, '/StatusNotifierWatcher')
        self.bus = bus
        self.items = {}
        self.hosts = {}
        self._order = itertools.count(1)
        self._publish = publish or (lambda items: post_to_unix_socket("/api/tray", {"items": items}))
        self._publish_source = None
        self._last_published_items = None
        # This daemon is the panel's host (see the section comment).
        self.own_host = host_name
        if host_name:
            self.hosts[host_name] = None

    # -- watcher interface ------------------------------------------------------------------
    def _check_caller(self, sender):
        if sender is None:
            return
        try:
            same_user = int(self.connection.get_unix_user(sender)) == os.getuid()
        except Exception:
            same_user = False
        if not same_user:
            raise dbus.exceptions.DBusException('Not allowed', name='org.freedesktop.DBus.Error.AccessDenied')

    def _resolve(self, service, sender, default_path):
        service = str(service)
        if service.startswith('/'):
            bus_name, path = str(sender or ''), service
        elif '/' in service:
            bus_name, rest = service.split('/', 1)
            path = '/' + rest
        else:
            bus_name, path = service, default_path
        if not _valid_bus_name(bus_name) or not _valid_object_path(path):
            raise dbus.exceptions.DBusException(f'Invalid service or path: {service}',
                                                name='org.freedesktop.DBus.Error.InvalidArgs')
        return bus_name, path

    @dbus.service.method(SNI_WATCHER_IFACE, in_signature='s', out_signature='', sender_keyword='sender')
    def RegisterStatusNotifierItem(self, service, sender=None):
        self._check_caller(sender)
        bus_name, path = self._resolve(service, sender, SNI_DEFAULT_ITEM_PATH)
        item_id = bus_name + path
        if item_id in self.items:
            self.refresh_item(item_id)
            return
        if len(self.items) >= TRAY_MAX_ITEMS:
            raise dbus.exceptions.DBusException('Too many tray items', name='org.freedesktop.DBus.Error.LimitsExceeded')
        if not self.bus.name_has_owner(bus_name):
            raise dbus.exceptions.DBusException(f'{bus_name} has no owner', name='org.freedesktop.DBus.Error.ServiceUnknown')
        self.add_item(item_id, bus_name, path)

    @dbus.service.method(SNI_WATCHER_IFACE, in_signature='s', out_signature='', sender_keyword='sender')
    def RegisterStatusNotifierHost(self, service, sender=None):
        self._check_caller(sender)
        name = str(service)
        if name.startswith('/') or not _valid_bus_name(name):
            name = str(sender or '')
        if not name or name in self.hosts:
            return
        was_registered = bool(self.hosts)
        self.hosts[name] = self.bus.watch_name_owner(name, lambda owner, n=name: owner or self._host_vanished(n))
        tray_log(logging.INFO, "Status notifier host registered", "tray.host.registered", host=name)
        if not was_registered:
            self.StatusNotifierHostRegistered()

    def _host_vanished(self, name):
        watch = self.hosts.pop(name, None)
        if watch is not None:
            watch.cancel()
        tray_log(logging.INFO, "Status notifier host left", "tray.host.unregistered", host=name)
        if not self.hosts:
            self.StatusNotifierHostUnregistered()

    @dbus.service.signal(SNI_WATCHER_IFACE, signature='s')
    def StatusNotifierItemRegistered(self, service):
        pass

    @dbus.service.signal(SNI_WATCHER_IFACE, signature='s')
    def StatusNotifierItemUnregistered(self, service):
        pass

    @dbus.service.signal(SNI_WATCHER_IFACE, signature='')
    def StatusNotifierHostRegistered(self):
        pass

    @dbus.service.signal(SNI_WATCHER_IFACE, signature='')
    def StatusNotifierHostUnregistered(self):
        pass

    def _properties(self):
        return {
            'RegisteredStatusNotifierItems': dbus.Array([i for i in self.items], signature='s'),
            'IsStatusNotifierHostRegistered': dbus.Boolean(bool(self.hosts)),
            'ProtocolVersion': dbus.Int32(SNI_PROTOCOL_VERSION),
        }

    @dbus.service.method(DBUS_PROPS_IFACE, in_signature='ss', out_signature='v')
    def Get(self, interface_name, property_name):
        if interface_name == SNI_WATCHER_IFACE and property_name in self._properties():
            return self._properties()[property_name]
        raise dbus.exceptions.DBusException(f'No property {interface_name}.{property_name}',
                                            name='org.freedesktop.DBus.Error.InvalidArgs')

    @dbus.service.method(DBUS_PROPS_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface_name):
        if interface_name == SNI_WATCHER_IFACE:
            return self._properties()
        raise dbus.exceptions.DBusException(f'No interface {interface_name}',
                                            name='org.freedesktop.DBus.Error.InvalidArgs')

    @dbus.service.method(DBUS_PROPS_IFACE, in_signature='ssv', out_signature='')
    def Set(self, interface_name, property_name, value):
        raise dbus.exceptions.DBusException('Watcher properties are read-only',
                                            name='org.freedesktop.DBus.Error.PropertyReadOnly')

    @dbus.service.signal(DBUS_PROPS_IFACE, signature='sa{sv}as')
    def PropertiesChanged(self, interface_name, changed, invalidated):
        pass

    # -- item tracking --------------------------------------------------------------------------
    def add_item(self, item_id, bus_name, path):
        item = TrayItem(item_id, bus_name, path)
        item.order = next(self._order)
        self.items[item_id] = item
        for iface in SNI_ITEM_IFACES:
            item.matches.append(self.bus.add_signal_receiver(
                lambda *args, _id=item_id, **kw: self._on_item_signal(_id, kw.get('member')),
                dbus_interface=iface, bus_name=bus_name, path=path, member_keyword='member'))
        # Liveness: the item lives exactly as long as its bus name has an owner.
        item.name_watch = self.bus.watch_name_owner(bus_name, lambda owner, _id=item_id: owner or self.remove_item(_id, 'vanished'))
        tray_log(logging.INFO, "Tray item registered", "tray.item.registered", item=item_id)
        self.StatusNotifierItemRegistered(item_id)
        self.PropertiesChanged(SNI_WATCHER_IFACE, {'RegisteredStatusNotifierItems': self._properties()['RegisteredStatusNotifierItems']}, [])
        self.refresh_item(item_id, delay_ms=0)

    def remove_item(self, item_id, reason):
        item = self.items.pop(item_id, None)
        if item is None:
            return
        for match in item.matches + item.menu_matches:
            match.remove()
        if item.name_watch is not None:
            item.name_watch.cancel()
        if item.refresh_source is not None:
            GLib.source_remove(item.refresh_source)
        tray_log(logging.INFO, "Tray item removed", "tray.item.unregistered", item=item_id, reason=reason)
        self.StatusNotifierItemUnregistered(item_id)
        self.PropertiesChanged(SNI_WATCHER_IFACE, {'RegisteredStatusNotifierItems': self._properties()['RegisteredStatusNotifierItems']}, [])
        self.schedule_publish()

    def _on_item_signal(self, item_id, member):
        if member in SNI_ITEM_SIGNALS:
            self.refresh_item(item_id)

    def refresh_item(self, item_id, delay_ms=50):
        """Re-read an item's properties (debounced: one change commonly emits several New* signals)."""
        item = self.items.get(item_id)
        if item is None or item.refresh_source is not None:
            return

        def run():
            item.refresh_source = None
            self._fetch_properties(item, 0)
            return False
        item.refresh_source = GLib.timeout_add(delay_ms, run)

    def _fetch_properties(self, item, iface_index):
        iface = SNI_ITEM_IFACES[iface_index]

        def ok(props):
            if self.items.get(item.id) is not item:
                return
            if not props and iface_index + 1 < len(SNI_ITEM_IFACES):
                self._fetch_properties(item, iface_index + 1)
                return
            item.iface = iface
            item.set_props(dict(props))
            item.ready = True
            self._update_menu(item)
            self.schedule_publish()

        def failed(error):
            if self.items.get(item.id) is not item:
                return
            if iface_index + 1 < len(SNI_ITEM_IFACES):
                self._fetch_properties(item, iface_index + 1)
                return
            # Kept (its name is alive) but not shown until it answers; a New* signal retries.
            tray_log(logging.WARNING, "Tray item properties could not be read", "tray.item.unreadable",
                     item=item.id, error=error.get_dbus_name() if hasattr(error, 'get_dbus_name') else type(error).__name__)
            if item.ready:
                item.ready = False
                self.schedule_publish()

        try:
            obj = self.bus.get_object(item.bus_name, item.path, introspect=False, follow_name_owner_changes=False)
            obj.GetAll(iface, dbus_interface=DBUS_PROPS_IFACE, reply_handler=ok, error_handler=failed,
                       timeout=SNI_CALL_TIMEOUT, byte_arrays=True)
        except dbus.exceptions.DBusException as error:
            failed(error)

    def _update_menu(self, item):
        menu = str(item.props.get('Menu', '') or '')
        menu = menu if menu not in ('', '/') and _valid_object_path(menu) else ''
        if menu == item.menu_path:
            return
        for match in item.menu_matches:
            match.remove()
        item.menu_matches = []
        item.menu_path = menu
        if menu:
            for signal_name in ('LayoutUpdated', 'ItemsPropertiesUpdated'):
                item.menu_matches.append(self.bus.add_signal_receiver(
                    lambda *args, _id=item.id: self._on_menu_changed(_id), signal_name=signal_name,
                    dbus_interface=DBUSMENU_IFACE, bus_name=item.bus_name, path=menu))

    def _on_menu_changed(self, item_id):
        item = self.items.get(item_id)
        if item is not None:
            item.menu_revision += 1
            self.schedule_publish()

    # -- publishing to the panel ----------------------------------------------------------------------
    def tray_items(self):
        ready = sorted((i for i in self.items.values() if i.ready), key=lambda i: i.order)
        return [i.snapshot() for i in ready]

    def schedule_publish(self, delay_ms=50):
        if self._publish_source is None:
            self._publish_source = GLib.timeout_add(delay_ms, self._publish_now)

    def _publish_now(self):
        self._publish_source = None
        items = self.tray_items()
        published = json.dumps(items, sort_keys=True, separators=(',', ':'))
        # Identical state stays silent (no D-Bus -> Bun -> UI storm from a chatty item).
        if published == self._last_published_items:
            return False
        if self._publish(items):
            self._last_published_items = published
        else:
            # The session runtime is not up yet (or restarting): try again; the panel also pulls /items.
            self.schedule_publish(2000)
        return False

    # -- host actions (from the panel, over the tray control socket; called on the main loop) --------
    def item_for(self, item_id):
        item = self.items.get(str(item_id or ''))
        if item is None or not item.ready:
            raise LookupError('Unknown tray item')
        return item

    def call_item(self, item_id, method, args, signature, reply, error):
        item = self.item_for(item_id)
        obj = self.bus.get_object(item.bus_name, item.path, introspect=False, follow_name_owner_changes=False)
        obj.get_dbus_method(method, item.iface)(*args, signature=signature, reply_handler=reply,
                                                 error_handler=error, timeout=SNI_CALL_TIMEOUT)

    def call_menu(self, item_id, method, args, signature, reply, error):
        item = self.item_for(item_id)
        if not item.menu_path:
            raise LookupError('This tray item has no menu')
        obj = self.bus.get_object(item.bus_name, item.menu_path, introspect=False, follow_name_owner_changes=False)
        obj.get_dbus_method(method, DBUSMENU_IFACE)(*args, signature=signature, reply_handler=reply,
                                                     error_handler=error, timeout=SNI_CALL_TIMEOUT)


tray_watcher = None


def call_on_main_async(start, timeout=SNI_CALL_TIMEOUT + 1):
    """Run start(reply, error) on the GLib main loop (it issues an asynchronous D-Bus call) and wait here,
    on the control-socket thread, for its reply. A slow tray item never blocks the main loop."""
    results = queue.Queue(maxsize=1)

    def begin():
        try:
            start(lambda *reply: results.put((True, reply)), lambda error: results.put((False, error)))
        except Exception as error:
            results.put((False, error))
        return False
    GLib.idle_add(begin)
    try:
        ok, value = results.get(timeout=timeout)
    except queue.Empty:
        raise TimeoutError('The tray item did not answer')
    if not ok:
        raise value
    return value


def _dbus_error_name(error):
    return error.get_dbus_name() if isinstance(error, dbus.exceptions.DBusException) else ''


def tray_interact(params):
    """Activate / SecondaryActivate / ContextMenu / Scroll on an item, or a dbusmenu click."""
    watcher = tray_watcher
    item_id = params.get("service")
    action = params.get("action", "activate")
    x, y = int(params.get("x", 0) or 0), int(params.get("y", 0) or 0)
    snapshot = run_on_main_thread(lambda: (lambda i: {"itemIsMenu": bool(i.props.get('ItemIsMenu', False)),
                                                      "hasMenu": bool(i.menu_path)})(watcher.item_for(item_id)))
    if action == "activate" and snapshot["itemIsMenu"] and snapshot["hasMenu"]:
        # ItemIsMenu: the item only has a menu; the host shows it instead of calling Activate.
        return {"success": True, "showMenu": True}
    if action in ("activate", "secondary", "context"):
        method = {"activate": "Activate", "secondary": "SecondaryActivate", "context": "ContextMenu"}[action]
        try:
            call_on_main_async(lambda ok, err: watcher.call_item(item_id, method, (dbus.Int32(x), dbus.Int32(y)), 'ii', ok, err))
        except dbus.exceptions.DBusException as error:
            # An item without Activate (libappindicator) shows its menu on a primary click, as KDE does.
            if action == "activate" and snapshot["hasMenu"] and _dbus_error_name(error) in (
                    'org.freedesktop.DBus.Error.UnknownMethod', 'org.freedesktop.DBus.Error.NotSupported'):
                return {"success": True, "showMenu": True}
            raise
        return {"success": True}
    if action == "scroll":
        orientation = "horizontal" if params.get("orientation") == "horizontal" else "vertical"
        delta = max(-1000, min(1000, int(params.get("delta", 0) or 0)))
        call_on_main_async(lambda ok, err: watcher.call_item(item_id, "Scroll", (dbus.Int32(delta), orientation), 'is', ok, err))
        return {"success": True}
    if action == "menu_click":
        menu_item = int(params.get("id", 0) or 0)
        stamp = dbus.UInt32(int(time.time()) & 0xffffffff)
        call_on_main_async(lambda ok, err: watcher.call_menu(item_id, "Event", (dbus.Int32(menu_item), "clicked", dbus.Int32(0), stamp), 'isvu', ok, err))
        try:
            call_on_main_async(lambda ok, err: watcher.call_menu(item_id, "Event", (dbus.Int32(0), "closed", dbus.Int32(0), stamp), 'isvu', ok, err))
        except Exception:
            pass
        return {"success": True}
    raise ValueError(f"Unknown tray action: {action}")


def tray_menu(params):
    """The item's menu for the panel: AboutToShow + 'opened' then GetLayout, as hosts do before showing it.
    Submenus that are only filled on demand get their own AboutToShow + GetLayout."""
    watcher = tray_watcher
    item_id = params.get("service")
    stamp = dbus.UInt32(int(time.time()) & 0xffffffff)

    def about_to_show(node_id):
        try:
            call_on_main_async(lambda ok, err: watcher.call_menu(item_id, "AboutToShow", (dbus.Int32(node_id),), 'i', ok, err))
        except Exception:
            pass  # optional for the item; the layout is still read

    def layout(node_id):
        revision, root = call_on_main_async(lambda ok, err: watcher.call_menu(
            item_id, "GetLayout", (dbus.Int32(node_id), dbus.Int32(-1), dbus.Array([], signature='s')), 'iias', ok, err))
        return int(revision), root

    about_to_show(0)
    try:
        call_on_main_async(lambda ok, err: watcher.call_menu(item_id, "Event", (dbus.Int32(0), "opened", dbus.Int32(0), stamp), 'isvu', ok, err))
    except Exception:
        pass
    revision, root = layout(0)
    menu = parse_dbusmenu_node(root)
    lazy = []

    def collect(node):
        for child in node["children"]:
            if child["childrenDisplay"] == "submenu" and not child["children"]:
                lazy.append(child)
            collect(child)
    collect(menu)
    for node in lazy[:16]:
        about_to_show(node["id"])
        try:
            node["children"] = parse_dbusmenu_node(layout(node["id"])[1])["children"]
        except Exception:
            pass
    return {"success": True, "menu": menu, "revision": revision}


def tray_items(_params):
    return {"success": True, "items": run_on_main_thread(lambda: tray_watcher.tray_items() if tray_watcher else [])}


TRAY_CONTROL_ROUTES = {"/interact": tray_interact, "/menu": tray_menu, "/items": tray_items}


# The panel's tray actions reach the items through this (the tray control socket), always on the GLib loop.
def run_on_main_thread(func, *args, **kwargs):
    q = queue.Queue()
    def wrapper():
        try:
            res = func(*args, **kwargs)
            q.put((True, res))
        except Exception as e:
            q.put((False, e))
        return False
    GLib.idle_add(wrapper)
    success, val = q.get()
    if success:
        return val
    else:
        raise val


class ControlHttpHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass # Suppress logging

    def _reply(self, status, body):
        payload = json.dumps(body).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self):
        route = globals().get("TRAY_CONTROL_ROUTES", {}).get(self.path)
        if route is None:
            self.send_response(404)
            self.end_headers()
            return
        try:
            length = min(int(self.headers.get('Content-Length') or 0), 65536)
            params = json.loads(self.rfile.read(length).decode('utf-8') or '{}')
            self._reply(200, route(params))
        except LookupError as error:
            self._reply(404, {"success": False, "error": str(error)})
        except Exception as error:
            name = _dbus_error_name(error) or type(error).__name__
            tray_log(logging.WARNING, "Tray action failed", "tray.action.failed", route=self.path, error=name)
            self._reply(500, {"success": False, "error": name})


def tray_control_socket_path():
    """The tray control socket: only in this user's 0700 runtime directory, never TCP."""
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    return os.path.join(runtime_dir, "appmage-tray-control.sock")


class TrayControlServer(socketserver.ThreadingUnixStreamServer):
    """HTTP over a per-user Unix socket. A peer whose uid differs from ours is refused (SO_PEERCRED).
    Threaded, so one slow tray item does not hold up clicks on the others."""
    daemon_threads = True

    def verify_request(self, request, client_address):
        try:
            creds = request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            _pid, uid, _gid = struct.unpack("3i", creds)
        except OSError:
            return False
        return uid == os.getuid()


class TrayControlHandler(ControlHttpHandler):
    def address_string(self):
        return "unix"


def start_http_server():
    path = tray_control_socket_path()
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    old_umask = os.umask(0o177)
    try:
        server = TrayControlServer(path, TrayControlHandler)
    finally:
        os.umask(old_umask)
    os.chmod(path, 0o600)
    server.serve_forever()


# Global states for Keyring Secret Service.
# Behaviour contract: keyring spec §7
# (project/docs/architecture/design/subsystems/web-runtime/apps/keyring-ui-app.md).
# This daemon never sees a stored secret in clear for DH sessions, never logs a
# secret value, label or attribute (§7.7), and never writes secrets to disk.
bus = None
collections_map = {}
alias_map = {}
items_map = {}
sessions_map = {}

SECRETS_ROOT = "/org/freedesktop/secrets"
ALGORITHM_PLAIN = "plain"
ALGORITHM_DH = "dh-ietf1024-sha256-aes128-cbc-pkcs7"
SUPPORTED_ALGORITHMS = (ALGORITHM_PLAIN, ALGORITHM_DH)
PROMPT_TIMEOUT_SECONDS = 75.0
_session_counter = itertools.count(1)
_prompt_counter = itertools.count(1)


def secret_log(message):
    print(f"[D-Bus Daemon] {message}", flush=True)


def secret_error(name, message):
    return dbus.exceptions.DBusException(message, name=name)


def node_error(res, fallback):
    """Map a KeyringService failure to a Secret Service D-Bus error (spec §7.2, §7.5)."""
    res = res or {}
    code = res.get("error_code")
    message = str(res.get("error") or fallback)[:200]
    if code == "NotSupported":
        return secret_error('org.freedesktop.DBus.Error.NotSupported', message)
    if code == "InvalidArgs":
        return secret_error('org.freedesktop.DBus.Error.InvalidArgs', message)
    lowered = message.lower()
    if "locked" in lowered:
        return secret_error('org.freedesktop.Secret.Error.IsLocked', message)
    if "not found" in lowered:
        return secret_error('org.freedesktop.Secret.Error.NoSuchObject', message)
    return secret_error('org.freedesktop.Secret.Error.Failed', fallback)


def call_node_api(path, data, timeout=10.0):
    uid = os.getuid()
    socket_path = f"/run/appmage/sessions/{uid}/runtime.sock"
    if not os.path.exists(socket_path):
        return {"success": False, "error": "Socket not found"}
    try:
        payload = json.dumps(data).encode('utf-8')
        headers = (
            f"POST {path} HTTP/1.1\r\n"
            f"Host: localhost\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(payload)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode('utf-8')

        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect(socket_path)
        s.sendall(headers + payload)

        response = b""
        while True:
            chunk = s.recv(4096)
            if not chunk:
                break
            response += chunk
        s.close()

        parts = response.split(b"\r\n\r\n", 1)
        if len(parts) == 2:
            body = parts[1].decode('utf-8')
            return json.loads(body)
        return {"success": False, "error": "Invalid HTTP response"}
    except Exception as e:
        # The exception text never contains the payload.
        return {"success": False, "error": type(e).__name__}


def get_caller_info(bus_conn, sender):
    if not sender:
        return 0, "unknown"
    try:
        bus_obj = bus_conn.get_object('org.freedesktop.DBus', '/org/freedesktop/DBus')
        pid = int(dbus.Interface(bus_obj, 'org.freedesktop.DBus').GetConnectionUnixProcessID(sender))
        name = "unknown"
        if os.path.exists(f"/proc/{pid}/comm"):
            with open(f"/proc/{pid}/comm", "r") as f:
                name = f.read().strip()
        return pid, name
    except Exception as e:
        secret_log(f"Could not resolve the caller's process: {type(e).__name__}")
        return 0, "unknown"


def b64(data):
    return base64.b64encode(bytes(bytearray(data or []))).decode('ascii')


def byte_array(b64_text):
    return dbus.Array(list(base64.b64decode(b64_text or "")), signature='y')


def session_transfer(session_path, sender):
    """The caller's own open session, or NoSession (spec §7.2)."""
    session = sessions_map.get(str(session_path))
    if session is None or session.owner != sender:
        raise secret_error('org.freedesktop.Secret.Error.NoSession', 'No such session')
    return {"algorithm": session.algorithm, "key_b64": session.key_b64}


def incoming_secret(secret, sender):
    """(transfer, secret payload) for a client-sent (oayays) secret struct."""
    transfer = session_transfer(secret[0], sender)
    return transfer, {
        "parameters_b64": b64(secret[1]),
        "value_b64": b64(secret[2]),
        "content_type": str(secret[3])[:128] if len(secret) > 3 else "text/plain",
    }


def outgoing_secret(session_path, encoded):
    return (
        dbus.ObjectPath(session_path),
        byte_array(encoded.get("parameters_b64")),
        byte_array(encoded.get("value_b64")),
        dbus.String(encoded.get("content_type") or "text/plain"),
    )


def close_sessions_of(owner):
    for session in [s for s in sessions_map.values() if s.owner == owner]:
        session.close()


def on_name_owner_changed(name, old_owner, new_owner):
    # A client left the bus: its sessions and their keys go with it (spec §7.2).
    if old_owner and not new_owner and name == old_owner:
        close_sessions_of(old_owner)


class SecretsSession(dbus.service.Object):
    def __init__(self, bus_conn, path, owner, algorithm, key_b64):
        self.path = path
        self.owner = owner
        self.algorithm = algorithm
        self.key_b64 = key_b64
        dbus.service.Object.__init__(self, bus_conn, self.path)

    def close(self):
        self.key_b64 = ""
        if sessions_map.pop(self.path, None) is not None:
            self.remove_from_connection()

    @dbus.service.method('org.freedesktop.Secret.Session', in_signature='', out_signature='', sender_keyword='sender')
    def Close(self, sender=None):
        if sender != self.owner:
            raise secret_error('org.freedesktop.DBus.Error.AccessDenied', 'Not the session owner')
        self.close()


class SecretsPrompt(dbus.service.Object):
    """A Secret Service Prompt (spec §7.5): the work runs off the main loop, then Completed."""

    def __init__(self, bus_conn, owner, work, on_done=None):
        self.path = f"{SECRETS_ROOT}/prompt/p{next(_prompt_counter)}"
        self.owner = owner
        self.work = work
        self.on_done = on_done
        self.started = False
        self.done = False
        dbus.service.Object.__init__(self, bus_conn, self.path)

    @dbus.service.method('org.freedesktop.Secret.Prompt', in_signature='s', out_signature='', sender_keyword='sender')
    def Prompt(self, window_id, sender=None):
        if sender != self.owner:
            raise secret_error('org.freedesktop.DBus.Error.AccessDenied', 'Not the prompt owner')
        if self.started or self.done:
            return
        self.started = True
        threading.Thread(target=self._run, daemon=True).start()

    @dbus.service.method('org.freedesktop.Secret.Prompt', in_signature='', out_signature='', sender_keyword='sender')
    def Dismiss(self, sender=None):
        if sender != self.owner:
            raise secret_error('org.freedesktop.DBus.Error.AccessDenied', 'Not the prompt owner')
        self._finish(True, None)

    @dbus.service.signal('org.freedesktop.Secret.Prompt', signature='bv')
    def Completed(self, dismissed, result):
        pass

    def _run(self):
        try:
            dismissed, result = self.work()
        except Exception as e:
            secret_log(f"Prompt failed: {type(e).__name__}")
            dismissed, result = True, None
        GLib.idle_add(self._finish, dismissed, result)

    def _finish(self, dismissed, result):
        if self.done:
            return False
        self.done = True
        if self.on_done and not dismissed:
            try:
                self.on_done()
            except Exception as e:
                secret_log(f"Prompt follow-up failed: {type(e).__name__}")
        if dismissed or result is None:
            value = dbus.String("", variant_level=1)
        else:
            value = result
        self.Completed(dbus.Boolean(bool(dismissed)), value)
        self.remove_from_connection()
        return False


class SecretsService(dbus.service.Object):
    def __init__(self, bus_conn):
        dbus.service.Object.__init__(self, bus_conn, SECRETS_ROOT)
        self.bus_conn = bus_conn

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='sv', out_signature='vo', sender_keyword='sender')
    def OpenSession(self, algorithm, input_val, sender=None):
        # Spec §7.2: plain and dh-ietf1024-sha256-aes128-cbc-pkcs7; anything else is NotSupported.
        algorithm = str(algorithm)
        secret_log(f"OpenSession alg={algorithm[:64]}")
        if algorithm not in SUPPORTED_ALGORITHMS:
            raise secret_error('org.freedesktop.DBus.Error.NotSupported', 'Algorithm is not supported')
        input_b64 = ""
        if algorithm == ALGORITHM_DH:
            if not isinstance(input_val, (dbus.Array, dbus.ByteArray, bytes, bytearray, list)):
                raise secret_error('org.freedesktop.DBus.Error.InvalidArgs', 'The DH input must be a byte array')
            input_b64 = b64(input_val)
        res = call_node_api("/api/keyring/dbus", {
            "action": "open_session",
            "algorithm": algorithm,
            "input_b64": input_b64,
        })
        if not (res and res.get("success")):
            raise node_error(res, 'Failed to open session')
        session_path = f"{SECRETS_ROOT}/session/s{next(_session_counter)}"
        sessions_map[session_path] = SecretsSession(self.bus_conn, session_path, sender, algorithm, res.get("key_b64", ""))
        if algorithm == ALGORITHM_DH:
            output = dbus.Array(list(base64.b64decode(res.get("output_b64", ""))), signature='y', variant_level=1)
        else:
            output = dbus.String("", variant_level=1)
        return (output, dbus.ObjectPath(session_path))

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='a{sv}s', out_signature='oo', sender_keyword='sender')
    def CreateCollection(self, properties, alias, sender=None):
        pid, name = get_caller_info(self.bus_conn, sender)
        alias = str(alias)
        secret_log(f"CreateCollection by {name} (PID {pid})")
        # Spec §7.3: an alias that already names a collection returns it, no prompt.
        if alias:
            existing = call_node_api("/api/keyring/dbus", {"action": "read_alias", "name": alias})
            path = (existing or {}).get("collection_path")
            if existing and existing.get("success") and path and path != "/":
                return (dbus.ObjectPath(path), dbus.ObjectPath('/'))
        label = str(properties.get("org.freedesktop.Secret.Collection.Label", "Unnamed Collection"))
        request = {
            "action": "create_collection",
            "alias": alias,
            "label": label,
            "caller_pid": pid,
            "caller_name": name
        }

        def work():
            res = call_node_api("/api/keyring/dbus", request, timeout=PROMPT_TIMEOUT_SECONDS)
            if res and res.get("success") and res.get("collection_path"):
                return False, dbus.ObjectPath(res["collection_path"], variant_level=1)
            return True, None

        prompt = SecretsPrompt(self.bus_conn, sender, work, on_done=sync_secrets)
        return (dbus.ObjectPath('/'), dbus.ObjectPath(prompt.path))

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='a{ss}', out_signature='aoao', sender_keyword='sender')
    def SearchItems(self, attributes, sender=None):
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "search_all",
            "attributes": dict(attributes),
            "caller_pid": pid,
            "caller_name": name
        })
        if res and res.get("success"):
            unlocked = [dbus.ObjectPath(p) for p in res.get("unlocked", [])]
            locked = [dbus.ObjectPath(p) for p in res.get("locked", [])]
            return (dbus.Array(unlocked, signature='o'), dbus.Array(locked, signature='o'))
        return (dbus.Array([], signature='o'), dbus.Array([], signature='o'))

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='aoo', out_signature='a{o(oayays)}', sender_keyword='sender')
    def GetSecrets(self, items, session, sender=None):
        transfer = session_transfer(session, sender)
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "get_secrets",
            "items": [str(item) for item in items],
            "transfer": transfer,
            "caller_pid": pid,
            "caller_name": name
        })
        secrets_res = {}
        if res and res.get("success"):
            for item_path, encoded in res.get("secrets", {}).items():
                secrets_res[dbus.ObjectPath(item_path)] = outgoing_secret(str(session), encoded)
        return dbus.Dictionary(secrets_res, signature='o(oayays)')

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='ao', out_signature='aoo', sender_keyword='sender')
    def Unlock(self, objects, sender=None):
        pid, name = get_caller_info(self.bus_conn, sender)
        objects = [str(obj) for obj in objects]
        # Spec §7.5: answer at once for unlocked objects; a locked keyring gets a Prompt.
        res = call_node_api("/api/keyring/dbus", {
            "action": "unlock",
            "objects": objects,
            "prompt": False,
            "caller_pid": pid,
            "caller_name": name
        })
        if not (res and res.get("success")):
            raise node_error(res, 'Failed to unlock')
        unlocked = [dbus.ObjectPath(p) for p in res.get("unlocked", [])]
        still_locked = [str(p) for p in res.get("locked", [])]
        if not still_locked:
            return (dbus.Array(unlocked, signature='o'), dbus.ObjectPath('/'))

        def work():
            done = call_node_api("/api/keyring/dbus", {
                "action": "unlock",
                "objects": still_locked,
                "prompt": True,
                "caller_pid": pid,
                "caller_name": name
            }, timeout=PROMPT_TIMEOUT_SECONDS)
            paths = (done or {}).get("unlocked", []) if (done or {}).get("success") else []
            if not paths:
                return True, None
            return False, dbus.Array([dbus.ObjectPath(p) for p in paths], signature='o', variant_level=1)

        prompt = SecretsPrompt(self.bus_conn, sender, work, on_done=sync_secrets)
        return (dbus.Array(unlocked, signature='o'), dbus.ObjectPath(prompt.path))

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='ao', out_signature='aoo', sender_keyword='sender')
    def Lock(self, objects, sender=None):
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "lock",
            "objects": [str(obj) for obj in objects],
            "caller_pid": pid,
            "caller_name": name
        })
        locked = []
        if res and res.get("success"):
            locked = [dbus.ObjectPath(p) for p in res.get("locked", [])]
            sync_secrets()
        return (dbus.Array(locked, signature='o'), dbus.ObjectPath('/'))

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='s', out_signature='o', sender_keyword='sender')
    def ReadAlias(self, name, sender=None):
        res = call_node_api("/api/keyring/dbus", {
            "action": "read_alias",
            "name": str(name),
        })
        if res and res.get("success") and res.get("collection_path"):
            return dbus.ObjectPath(res.get("collection_path"))
        return dbus.ObjectPath('/')

    @dbus.service.method('org.freedesktop.Secret.Service', in_signature='so', out_signature='', sender_keyword='sender')
    def SetAlias(self, name, collection, sender=None):
        pid, caller_name = get_caller_info(self.bus_conn, sender)
        call_node_api("/api/keyring/dbus", {
            "action": "set_alias",
            "name": str(name),
            "collection": str(collection),
            "caller_pid": pid,
            "caller_name": caller_name
        })

    def _collection_paths(self):
        return dbus.Array([dbus.ObjectPath(p) for p in collections_map.keys()], signature='o')

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='ss', out_signature='v')
    def Get(self, interface_name, property_name):
        if interface_name == 'org.freedesktop.Secret.Service' and property_name == 'Collections':
            return dbus.Array(self._collection_paths(), signature='o', variant_level=1)
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface_name):
        if interface_name == 'org.freedesktop.Secret.Service':
            return {'Collections': self._collection_paths()}
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')


class SecretsCollection(dbus.service.Object):
    def __init__(self, bus_conn, name, label, locked, created, modified, path=None):
        self.path = path or f"{SECRETS_ROOT}/collection/{name}"
        dbus.service.Object.__init__(self, bus_conn, self.path)
        self.name = name
        self.label = label
        self.locked = locked
        self.created = created
        self.modified = modified
        self.item_paths = []
        self.bus_conn = bus_conn

    @dbus.service.method('org.freedesktop.Secret.Collection', in_signature='a{ss}', out_signature='ao', sender_keyword='sender')
    def SearchItems(self, attributes, sender=None):
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "search_collection",
            "collection": self.name,
            "attributes": dict(attributes),
            "caller_pid": pid,
            "caller_name": name
        })
        if res and res.get("success"):
            return dbus.Array([dbus.ObjectPath(p) for p in res.get("items", [])], signature='o')
        return dbus.Array([], signature='o')

    @dbus.service.method('org.freedesktop.Secret.Collection', in_signature='a{sv}(oayays)b', out_signature='oo', sender_keyword='sender')
    def CreateItem(self, properties, secret, replace, sender=None):
        transfer, secret_payload = incoming_secret(secret, sender)
        pid, name = get_caller_info(self.bus_conn, sender)
        label = properties.get("org.freedesktop.Secret.Item.Label", "Unnamed Item")
        attrs_dbus = properties.get("org.freedesktop.Secret.Item.Attributes", {})
        attributes = {}
        for k, v in attrs_dbus.items():
            attributes[str(k)] = str(v)

        res = call_node_api("/api/keyring/dbus", {
            "action": "create_item",
            "collection": self.name,
            "label": str(label),
            "attributes": attributes,
            "transfer": transfer,
            "secret": secret_payload,
            "replace": bool(replace),
            "caller_pid": pid,
            "caller_name": name
        })
        if res and res.get("success"):
            item_path = res.get("item_path")
            sync_secrets()
            return (dbus.ObjectPath(item_path), dbus.ObjectPath('/'))
        raise node_error(res, 'Failed to create item')

    @dbus.service.method('org.freedesktop.Secret.Collection', in_signature='', out_signature='o', sender_keyword='sender')
    def Delete(self, sender=None):
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "delete_collection",
            "collection": self.name,
            "caller_pid": pid,
            "caller_name": name
        })
        if res and res.get("success"):
            sync_secrets()
            return dbus.ObjectPath('/')
        raise node_error(res, 'Failed to delete collection')

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='ss', out_signature='v')
    def Get(self, interface_name, property_name):
        if interface_name == 'org.freedesktop.Secret.Collection':
            if property_name == 'Items':
                return dbus.Array([dbus.ObjectPath(p) for p in self.item_paths], signature='o', variant_level=1)
            elif property_name == 'Label':
                return dbus.String(self.label, variant_level=1)
            elif property_name == 'Locked':
                return dbus.Boolean(self.locked, variant_level=1)
            elif property_name == 'Created':
                return dbus.UInt64(self.created, variant_level=1)
            elif property_name == 'Modified':
                return dbus.UInt64(self.modified, variant_level=1)
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface_name):
        if interface_name == 'org.freedesktop.Secret.Collection':
            return {
                'Items': dbus.Array([dbus.ObjectPath(p) for p in self.item_paths], signature='o'),
                'Label': dbus.String(self.label),
                'Locked': dbus.Boolean(self.locked),
                'Created': dbus.UInt64(self.created),
                'Modified': dbus.UInt64(self.modified)
            }
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')


def sanitize_dbus_path(path_str):
    if not path_str:
        return "/"
    parts = str(path_str).split('/')
    sanitized = [re.sub(r'[^A-Za-z0-9_]', '_', p) if p else '' for p in parts]
    res = '/'.join(sanitized)
    return res if res.startswith('/') else '/' + res

def sanitize_dbus_element(element_str):
    return re.sub(r'[^A-Za-z0-9_]', '_', str(element_str))


class SecretsItem(dbus.service.Object):
    def __init__(self, bus_conn, collection_name, item_id, label, attributes, locked, created, modified, raw_id=None, item_path=None):
        safe_col = sanitize_dbus_element(collection_name)
        safe_id = sanitize_dbus_element(item_id)
        self.path = item_path if item_path else f"{SECRETS_ROOT}/collection/{safe_col}/item/{safe_id}"
        self.path = sanitize_dbus_path(self.path)
        dbus.service.Object.__init__(self, bus_conn, self.path)
        self.collection_name = collection_name
        self.item_id = raw_id if raw_id else item_id
        self.label = label
        self.attributes = attributes
        self.locked = locked
        self.created = created
        self.modified = modified
        self.bus_conn = bus_conn

    @dbus.service.method('org.freedesktop.Secret.Item', in_signature='o', out_signature='(oayays)', sender_keyword='sender')
    def GetSecret(self, session, sender=None):
        transfer = session_transfer(session, sender)
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "get_secret",
            "collection": self.collection_name,
            "item_id": self.item_id,
            "transfer": transfer,
            "caller_pid": pid,
            "caller_name": name
        })
        if res and res.get("success") and isinstance(res.get("secret"), dict):
            return outgoing_secret(str(session), res["secret"])
        raise node_error(res, 'Failed to retrieve secret')

    @dbus.service.method('org.freedesktop.Secret.Item', in_signature='(oayays)', out_signature='', sender_keyword='sender')
    def SetSecret(self, secret, sender=None):
        transfer, secret_payload = incoming_secret(secret, sender)
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "set_secret",
            "collection": self.collection_name,
            "item_id": self.item_id,
            "transfer": transfer,
            "secret": secret_payload,
            "caller_pid": pid,
            "caller_name": name
        })
        if res and res.get("success"):
            sync_secrets()
            return
        raise node_error(res, 'Failed to set secret')

    @dbus.service.method('org.freedesktop.Secret.Item', in_signature='', out_signature='o', sender_keyword='sender')
    def Delete(self, sender=None):
        pid, name = get_caller_info(self.bus_conn, sender)
        res = call_node_api("/api/keyring/dbus", {
            "action": "delete_item",
            "collection": self.collection_name,
            "item_id": self.item_id,
            "caller_pid": pid,
            "caller_name": name
        })
        if res and res.get("success"):
            sync_secrets()
            return dbus.ObjectPath('/')
        raise node_error(res, 'Failed to delete item')

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='ss', out_signature='v')
    def Get(self, interface_name, property_name):
        if interface_name == 'org.freedesktop.Secret.Item':
            if property_name == 'Locked':
                return dbus.Boolean(self.locked, variant_level=1)
            elif property_name == 'Attributes':
                return dbus.Dictionary(self.attributes, signature='ss', variant_level=1)
            elif property_name == 'Label':
                return dbus.String(self.label, variant_level=1)
            elif property_name == 'Created':
                return dbus.UInt64(self.created, variant_level=1)
            elif property_name == 'Modified':
                return dbus.UInt64(self.modified, variant_level=1)
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface_name):
        if interface_name == 'org.freedesktop.Secret.Item':
            return {
                'Locked': dbus.Boolean(self.locked),
                'Attributes': dbus.Dictionary(self.attributes, signature='ss'),
                'Label': dbus.String(self.label),
                'Created': dbus.UInt64(self.created),
                'Modified': dbus.UInt64(self.modified)
            }
        raise dbus.exceptions.DBusException('org.freedesktop.DBus.Error.InvalidArgs')


def _update_collection(col, info):
    col.label = info.get("label", "")
    col.locked = info.get("locked", False)
    col.created = info.get("created", 0)
    col.modified = info.get("modified", 0)
    col.item_paths = list(info.get("items", {}).keys())


def sync_secrets():
    global bus
    if not bus:
        return True

    res = call_node_api("/api/keyring/sync", {})
    if not res or not res.get("success"):
        return True

    raw_data = res.get("collections", {})
    data = {}
    for c_path, c_info in raw_data.items():
        sc_path = sanitize_dbus_path(c_path)
        items = {}
        for i_path, i_info in c_info.get("items", {}).items():
            si_path = sanitize_dbus_path(i_path)
            items[si_path] = i_info
        c_info["items"] = items
        data[sc_path] = c_info

    # Remove deleted collections
    for path in list(collections_map.keys()):
        if path not in data:
            collections_map[path].remove_from_connection()
            del collections_map[path]
            secret_log("Unregistered a collection")

    # Add/update collections
    for path, info in data.items():
        if path not in collections_map:
            name = path.split("/")[-1]
            col = SecretsCollection(bus, name, "", False, 0, 0)
            collections_map[path] = col
            secret_log(f"Registered collection: {path}")
        _update_collection(collections_map[path], info)

    # Spec §7.3: export each alias (always `default`) at /aliases/<name> too,
    # the path libsecret stores to when an app names no collection.
    aliases = {}
    for alias, target in (res.get("aliases") or {}).items():
        safe_alias = sanitize_dbus_element(alias)
        target = sanitize_dbus_path(target)
        if safe_alias and target in data:
            aliases[safe_alias] = target
    for alias in list(alias_map.keys()):
        target, obj = alias_map[alias]
        if aliases.get(alias) != target:
            obj.remove_from_connection()
            del alias_map[alias]
    for alias, target in aliases.items():
        if alias not in alias_map:
            obj = SecretsCollection(bus, target.split("/")[-1], "", False, 0, 0, path=f"{SECRETS_ROOT}/aliases/{alias}")
            alias_map[alias] = (target, obj)
            secret_log(f"Registered alias: {alias} -> {target}")
        _update_collection(alias_map[alias][1], data[target])

    # Collect all current items from Node
    all_items = {}
    for col_path, info in data.items():
        for item_path, item_info in info.get("items", {}).items():
            all_items[item_path] = (col_path, item_info)

    # Remove deleted items (paths name accounts, so they are not logged: spec §7.7)
    for path in list(items_map.keys()):
        if path not in all_items:
            items_map[path].remove_from_connection()
            del items_map[path]

    # Add/update items
    for path, (col_path, item_info) in all_items.items():
        if path not in items_map:
            col_name = col_path.split("/")[-1]
            item_id = path.split("/")[-1]
            raw_id = item_info.get("id") or item_id
            item = SecretsItem(bus, col_name, item_id, item_info.get("label", ""), item_info.get("attributes", {}), item_info.get("locked", False), item_info.get("created", 0), item_info.get("modified", 0), raw_id=raw_id, item_path=path)
            items_map[path] = item
        else:
            item = items_map[path]
            item.label = item_info.get("label", "")
            item.attributes = item_info.get("attributes", {})
            item.locked = item_info.get("locked", False)
            item.created = item_info.get("created", 0)
            item.modified = item_info.get("modified", 0)

    return True


if __name__ == '__main__':
    # Force system bus / session bus initialization
    try:
        bus = dbus.SessionBus()
    except Exception as e:
        tray_log(logging.ERROR, "Could not connect to the session bus", "daemon.bus.failed", error=type(e).__name__)
        sys.exit(1)

    # Claim names
    notif_name = dbus.service.BusName('org.freedesktop.Notifications', bus)
    # This daemon is also the tray's StatusNotifierHost (the panel shows what it publishes).
    tray_host_name = f'org.kde.StatusNotifierHost-{os.getpid()}'
    tray_host_bus_name = dbus.service.BusName(tray_host_name, bus)
    watcher_name = dbus.service.BusName('org.kde.StatusNotifierWatcher', bus)
    secrets_name = dbus.service.BusName('org.freedesktop.secrets', bus)

    # Instantiate services
    notif = NotificationService(bus)
    watcher = StatusNotifierWatcher(bus, host_name=tray_host_name)
    tray_watcher = watcher
    watcher.StatusNotifierHostRegistered()
    secrets_service = SecretsService(bus)
    # A client that leaves the bus loses its Secret Service sessions (keyring spec §7.2).
    bus.add_signal_receiver(on_name_owner_changed, signal_name='NameOwnerChanged',
                            dbus_interface='org.freedesktop.DBus', bus_name='org.freedesktop.DBus',
                            path='/org/freedesktop/DBus')

    # Perform the initial synchronization once. Do not register sync_secrets as
    # an idle callback: it returns True so that the periodic GLib timeout stays
    # installed, and an idle source with that return value runs continuously.
    sync_secrets()
    GLib.timeout_add_seconds(3, sync_secrets)

    # Run HTTP interaction controller thread
    http_thread = threading.Thread(target=start_http_server, daemon=True)
    http_thread.start()

    tray_log(logging.INFO, "Session D-Bus services and tray control socket ready", "daemon.ready")
    
    # Run glib main loop
    loop = GLib.MainLoop()
    try:
        loop.run()
    except KeyboardInterrupt:
        sys.exit(0)
