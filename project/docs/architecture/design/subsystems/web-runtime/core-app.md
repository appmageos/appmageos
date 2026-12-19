---
title: Web-Native Core Applications Specification
description: Design specifications for built-in OS utilities running on the web-runtime (Settings, App Manager).
status: superseded
author: architecture-team
date: 2026-06-16
guide: architecture
version: 0.1.0
last_updated: 2026-06-16
maturity: concept
---

# Web-Native Core Applications

> **Superseded historical proposal:** the `/usr/share/appmage/apps`, `window.aios`, monolithic `os-backend`, and `/run/ai-os/api.sock` model below is not the current implementation. Use [Core Applications](../core/core-apps.md), [Web-Native Runtime](index.md), and [Built-In App Development Guidelines](built-in-app-development-guidelines.md) for current boundaries.

To transition from legacy desktop utilities to a fully web-native environment, AppMageOS pre-bundles core system management utilities built as native web applications. These applications run directly on top of the `os-shell` WebKitGTK wrapper and interact with the host system via `os-backend` socket connections.

## 1. Pre-Bundled Core Apps
Web-native core apps are located in the read-only system directory `/usr/share/appmage/apps/` and are served by the `os-backend` Bun proxy through the same `http://localhost:7070/apps/<app_id>/` path as all other apps — no special routing needed. The proxy mounts the system path first as a higher-priority source:
*   **System Settings (`com.appmage.settings`):** The central control panel.
*   **Unified App Manager (`com.appmage.appmanager`):** Handles sideloading, container status tracking, and app installation.

## 2. Manifest and Security Permissions
Core applications are granted special high-privilege system permissions.
Example manifest for `com.appmage.settings`:
```json
{
  "id": "com.appmage.settings",
  "name": "System Settings",
  "version": "1.0.0",
  "type": "static",
  "entry": "/apps/com.appmage.settings/index.html",
  "permissions": [
    "system_control",
    "network_config",
    "theme_generation"
  ]
}
```

## 3. Communication Bridge
Core apps utilize the secure `window.aios` bridge injected by `os-shell` to talk to the Unix socket (`/run/ai-os/api.sock`):
*   **IPC Payload:** Commands are serialized as Socket.io frames containing the action type, parameters, and the session's authorization UUID.
*   **Actions:**
    *   `system_control`: Triggers system power states or systemd target switches.
    *   `network_config`: Modifies WireGuard/Tailscale connectivity parameters via backend dbus integration.
    *   `theme_generation`: Triggers wallpaper changes and initiates the Matugen palette generation process.
