---
title: Install Windows apps
description: Use verified catalog recipes for EXE and MSI installers.
guide: user
version: 0.3.0
last_updated: 2026-12-15
maturity: preview
---

# Install Windows apps

In **App Center**, open a Windows app and choose **Install**. Follow progress in Tasks. The first installation downloads and verifies a prebuilt Wine runtime of about 760 MiB. App Center shows the runtime and the app download separately. Later installs reuse the runtime while it remains available. App Center checks the installer and confirms the expected program exists before listing it as installed.

Only supported catalog recipes are available. An arbitrary EXE or MSI cannot be installed through this flow.
