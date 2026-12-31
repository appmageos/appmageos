---
title: Date & Time Settings
description: Timezone selection, 12h/24h format, and NTP network time synchronization.
guide: user
version: 0.1.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/date-and-time.md by just agent-catalogue. Edit that source, not this publication input. -->


# Date & Time Settings

Timezone selection, 12h/24h format, and NTP network time synchronization.



## Open Date & Time Settings

Open **Settings → Date & Time**.

## Controls

- **Automatic Network Time**: the clock follows the time servers on the internet. It is the clock of
  everyone on this computer, so an administrator has to approve turning it on or off. The switch always
  shows what the computer does.
- **Set the date and time**: shown only while automatic network time is off. Choose the date and time
  in this computer's time zone and press **Set**. It is the clock of everyone on this computer, so an
  administrator has to approve it. All open approvals end with it: the next protected change asks
  again.
- **System Timezone**: one line with the place, its local time and UTC offset ("India — Kolkata ·
  5:32 PM (UTC+5:30)") and **Change**. Change opens one search field: type a city, a country (all
  its time zones), a familiar city that is not a zone name ("Bengaluru", "San Francisco") or an
  offset ("+5:30"). Arrow keys and Enter pick a result, Escape clears or closes the search. With
  nothing typed it lists your choice, recently used zones and the other zones of your country.
  When the computer is online, the zone of where it roughly is comes first under **Suggested**
  (Ubuntu's location service, asked once per start of the computer, as the installer does); it is
  never chosen for you. The list is the system's own time zone database. The installer uses the
  same picker. How dates and numbers are written is under Language & Region › Formats.
- **World Clocks**: the same search adds a clock; each clock shows its place, × removes it.
- **Time Format**: Toggle 12-Hour (AM/PM) or 24-Hour display format.


## What a change does

Each change (a time zone picked from the list, the clock format, a world clock) is
saved at once, with no password (network time and the clock itself need an administrator): the time zone is the computer's, and whoever is at it may set
it (a remote session needs an administrator, set up by the system's rules). Settings saves the format choices and
asks the system time service (systemd-timedated) to set the time zone, then reads
the system's own value back. If the system did not take it, the change fails with a message saying so;
it never reports success for a change the system did not make. The page then shows the system's
real values. If the values can't be read back, the page says that too.
