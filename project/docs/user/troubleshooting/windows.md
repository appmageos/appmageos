---
title: Windows Box issues
description: Troubleshoot Windows app installation and startup in a Box.
guide: user
version: 0.3.0
last_updated: 2026-12-15
maturity: preview
---

# Windows Box issues

Open **App Center** and check the app's installation task. The first installation prepares Wine in a Box. If the task reports insufficient storage, free space before retrying. Updates need room for a second copy of the app's virtual C drive.

Close the running program before updating. Check **Machines** for the Windows Box and its installed apps. Each installation has a separate C drive.

If a file is missing, stop the Box after saving work. In **Settings → Shared folders** inside the Box, grant access to the folder and choose **Apply access**. Look on drive **F:** when you reopen the app. Every program in that Box has the granted access.
