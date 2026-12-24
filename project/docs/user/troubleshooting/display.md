---
title: Display & Monitor Issues
description: Fixing resolution, multi-monitor, and Wayland display bugs.
guide: user
version: 0.1.0
last_updated: 2026-12-22
maturity: preview
---

# Display & Monitor Issues

Fixing resolution, multi-monitor, and Wayland display bugs.



## Wayland Display Fixes

If the scale, resolution or arrangement is wrong, change it in **Settings > Display**. If you do not choose **Keep**, the old values come back after 15 seconds.

## A Second Monitor Is Black

1. Open **Settings > Display**. If the monitor is listed and on, the system is using it: move the pointer across to check, and install the latest update. Versions up to 0.3.0 showed no wallpaper on a second monitor.
2. If it is listed as **Off**, select it and turn it on.
3. If it is not listed, check the cable and the monitor's input. This command shows what the graphics hardware sees:

```bash
for c in /sys/class/drm/card*-*; do echo "$c $(cat $c/status) $(cat $c/enabled)"; done
```

