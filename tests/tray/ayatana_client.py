#!/usr/bin/env python3
"""A real libayatana-appindicator client (the library most Linux tray apps use), for the tray suite
and the live check. Every menu click is appended to $TRAY_LOG as a JSON line."""
import json, os, sys, time
import gi
gi.require_version('Gtk', '3.0')
gi.require_version('AyatanaAppIndicator3', '0.1')
from gi.repository import Gtk, AyatanaAppIndicator3 as AI

LOG = os.environ.get('TRAY_LOG', '/var/tmp/tray-sni/ayatana.log')
def record(**e):
    with open(LOG, 'a') as h: h.write(json.dumps(dict(e, t=time.time())) + '\n')

ind = AI.Indicator.new('appmage-ayatana-probe', 'mail-unread', AI.IndicatorCategory.COMMUNICATIONS)
ind.set_status(AI.IndicatorStatus.ACTIVE)
ind.set_title('Ayatana Probe')
ind.set_attention_icon_full('dialog-warning', 'attention')
menu = Gtk.Menu()
def item(label, cb):
    m = Gtk.MenuItem.new_with_mnemonic(label); m.connect('activate', cb); menu.append(m); return m
hello = item('_Say hello', lambda *_: record(click='hello'))
check = Gtk.CheckMenuItem.new_with_label('Mute'); check.connect('toggled', lambda w: record(click='mute', active=w.get_active())); menu.append(check)
menu.append(Gtk.SeparatorMenuItem())
sub = Gtk.MenuItem.new_with_label('More'); submenu = Gtk.Menu()
deep = Gtk.MenuItem.new_with_label('Deep item'); deep.connect('activate', lambda *_: record(click='deep')); submenu.append(deep)
sub.set_submenu(submenu); menu.append(sub)
off = Gtk.MenuItem.new_with_label('Disabled'); off.set_sensitive(False); menu.append(off)
attn = item('Need attention', lambda *_: (ind.set_status(AI.IndicatorStatus.ATTENTION), record(click='attention')))
item('_Quit', lambda *_: (record(click='quit'), Gtk.main_quit()))
menu.show_all()
ind.set_menu(menu)
ind.set_secondary_activate_target(hello)
record(started=True)
Gtk.main()
record(exited=True)
