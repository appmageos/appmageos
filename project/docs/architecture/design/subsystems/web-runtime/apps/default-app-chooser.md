---
title: Default App Chooser
description: File type and protocol default app chooser backed by XDG MIME associations.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Default App Chooser

## Purpose

Manage default applications for file types and URL/protocol handlers using standard XDG MIME association files.

## Framework Starting Point

- Component: `DefaultAppChooser`
- Service: `DefaultAppService`
- RPC: `DefaultAppRpc`
- Depends on: `DesktopAppRegistryService`

## MVP

- Show common file types and current default app.
- Set default app for a MIME type by updating user-level `mimeapps.list`.

## Later

- Protocol handlers.
- Per-file open-with menu.
- Reset to system defaults.
- App install/uninstall association updates.
