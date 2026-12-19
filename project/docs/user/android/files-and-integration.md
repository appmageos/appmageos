---
title: Android file access
description: Understand the Android storage boundary.
guide: user
version: 0.3.0
last_updated: 2026-12-15
maturity: preview
---

# Android file access

Android starts with private storage and no shared folders. To open a desktop file from Android, share its folder in [Machines](../apps/machines/usage.md). Stop the Android Box before changing folder access. Choose read-only access if the app only needs to view files.

Start the Box and use the Android file picker to browse **Internal storage → AppMage**. Android apps may ask for additional permission to open files. Directly opening a desktop file in an Android app from the host file manager is a separate feature and is unavailable in this build.

Removing a folder from the Box leaves the original files on your computer. Before deleting the Box, save a separate copy of anything you want to keep from Android's private storage.
