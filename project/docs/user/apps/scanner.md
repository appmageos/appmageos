---
title: Scanner
description: Discover document scanners and capture verified PNG artifacts.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/scanner/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Scanner

Discover SANE document scanners, choose a device and supported resolution/color
mode, then scan a page into Pictures/Scans. Webcam/V4L devices are excluded from
document scanner discovery.

- [Usage and agent safety](scanner/usage.md)
- [Development and tests](scanner/development.md)

Discover `org.appmage.Scanner` through generated contracts, launch it normally,
resolve the exact ready target and read current device/settings state. Use
structured shared RPCs where suitable; component commands operate the visible
selection/settings. Missing hardware is a blocked scan, not a successful scan.
