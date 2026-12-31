---
title: Shadow Mode (Local Display View)
description: Viewing and interacting with the active local display session remotely.
guide: user
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Shadow Mode (Local Display View)

Viewing and interacting with the active local display session remotely.



## Shadow Mode Overview

Shadow Mode connects to the active physical display session (`display:0`), allowing remote administrators to view and control the active user's desktop in real time via an in-browser WebRTC canvas.

## Seeing and ending it at the computer

While a session is open, the panel of the shared desktop shows a sign: an eye while someone is watching, a cast icon
while the session is open. Select it to see since when the session has been open, and choose **End session** to end it.
You need no password. The lock screen says so too.

With several monitors, the person who watches can choose any of them, or all. So each monitor shows the sign: in its
panel, or, when it has no panel, the panel is hidden or a full-screen window covers it, as a small **Remote session**
button at its top edge. The button works the same way.

A session stays open until someone ends it. If nobody watches for ten minutes, the computer ends it by itself. Coming
back before that continues it.
