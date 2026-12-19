---
title: os-cfg CLI Tool Overview
description: Command-line control surface for automating AppMageOS.
guide: user
category: ai-and-automation
version: 0.1.0
last_updated: 2026-08-12
maturity: preview
---

# os-cfg CLI Tool Overview

Command-line control surface for automating AppMageOS.


## Overview

`os-cfg` is the primary command-line tool for controlling AppMageOS system settings, inspecting runtime services, triggering background actions, and executing scripts. It is designed for both system administrators and automated AI agents.

## Basic Usage & Syntax

`os-cfg` is installed at `/usr/bin/os-cfg`. Execute commands directly from Terminal:

```bash
# Confirm the per-user runtime responds
os-cfg rpc call SystemRpc.ping --uid 1000

# Get current appearance settings
os-cfg rpc call OSConfigurationRpc.getSettings '{"name":"appearance"}' --uid 1000

# Set theme mode to dark
os-cfg rpc call OSConfigurationRpc.updateSettings '{"name":"appearance","settings":{"mode":"dark"}}' --uid 1000
```

## Core Command Categories

| Command Group | Purpose | Example |
| :--- | :--- | :--- |
| **`os-cfg rpc call`** | Invoke a current RPC method directly | `os-cfg rpc call SystemRpc.ping --uid 1000` |
| **`os-cfg rpc events`** | Inspect sequenced runtime events | `os-cfg rpc events --uid 1000` |
| **`os-cfg rpc shell`** | Open the interactive RPC debugger | `os-cfg rpc shell --uid 1000` |
| **`os-cfg ui`** | Inspect and automate semantic UI surfaces | `os-cfg ui surfaces --uid 1000` |

## Security & Access Control

`os-cfg` operates within the user session boundary. Invoking administrative system configuration requires standard privilege elevation (`sudo` / PAM prompt).
