---
title: Notification Center
description: Notification popups and history, focus modes, app priority, replying from a notification and summaries.
guide: user
category: desktop
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Notification Center

Notification popups and history, focus modes, app priority, replying from a notification and summaries.

![Notification Center Screenshot](../../assets/user-guide/desktop/notifications-main.png)

## Overview

The Notification Center stores system notifications, application alerts, and background task progress updates.

## Notification Controls

- **Notification History**: Review past alerts sent by applications and background services.
- **Read a popup**: It stays for 6 seconds, a missed call for 8 seconds, one with buttons for
  10 seconds and a reminder of an event for a minute. While the pointer is on it, it stays.
- **Programs that ask for longer**: A popup stays as long as its program asks, up to two
  minutes, or until you close it when the program asks for no end. A popup that stays longer
  than 10 seconds has a close button.
- **Critical popups**: A critical one, such as an almost empty battery, stays until you close it
  or act on it, and goes by itself when it is over (the charger is plugged in). Closing it keeps
  it in the centre. Popups stand below each other and never fill the screen: more than fit
  scroll, and **Close all** closes them together.
- **Open a notification**: Click a popup or a card in the centre. It does what the app asked
  for a click (its default action), or opens the app at the right place: a mail notification
  opens that mail, a Settings one the page it is about. The notification is then cleared, unless
  the app asked to keep it. Buttons on a notification run their own action. The Assistant can do
  the same: "open my latest notification".
- **Do Not Disturb**: The bell button in the centre turns Do Not Disturb on or off.
- **On an ultrawide display**: Popups come up at its edge, or near the middle: **Settings > Notifications > On ultrawide displays**.
- **Clear All**: Dismiss all active notification items.
- **When something doesn't work**, such as dismissing a notification, the centre says so and the card stays.
- **How many are kept**: the newest 50; the centre says so when it is full. A critical one goes last.
- **Reply**: A chat or mail notification has a reply box. On a popup, **Reply** opens the
  centre with the cursor in that box.
- **Summaries**: When four or more notifications are waiting, the centre shows one line about
  them at the top, such as "5 messages from Priya about Saturday's plan; Mail: 2 invoices due".
  An app with four or more also has **Summarize** for a line about that app alone. The line is
  written by the Assistant's background model (**Settings > Assistant > Background model**),
  only when you open the centre or press **Summarize**, never as notifications arrive. It is
  kept until the notifications change, so reopening the centre costs nothing. If the model takes
  too long you see the number of notifications per app instead. The line waits while the pointer is on
  the list, so nothing moves under a click.
- **What goes to the model**: only the titles and previews, and never notifications an app
  marks private (such as sign-in codes) or apps you leave out. Turn summaries off, or leave
  apps out, in **Settings > Notifications > Summaries**. You can also ask the Assistant "what
  did I miss?"; it reads the same line.

## Focus modes

A focus mode decides which notifications pop up and make a sound. The rest still wait in the
notification centre; nothing is lost.

- **Do Not Disturb**, **Work** and **Gaming** come built in, and you can make your own in
  **Settings > Notifications**.
- Each mode chooses the **apps** and the **people** (names, emails or numbers from Contacts)
  that get through. Calls from people it lets through still ring.
- **Let urgent apps through** lets apps you marked urgent through as well. Critical system
  alerts always get through.
- A mode can turn on **by schedule** (days and a time range, overnight is fine), **when a game
  or app is full screen**, or **while the screen is shared or recorded**.
- Turn a mode on or off from the **Focus** tile in Quick Settings (the arrow lists every mode),
  in Settings, or ask the Assistant ("work mode on for an hour", "turn off focus").

## App priority

In **Settings > Notifications > App priority**, each app is **Urgent**, **Normal** or **Quiet**.
Urgent apps get through focus modes that allow them. Quiet apps never pop up or sound; their
notifications wait in the centre.
