---
title: Core Applications
description: Repository-backed inventory of built-in AppMageOS application surfaces and external application support.
status: active
author: architecture-team
date: 2026-08-13
guide: architecture
version: 0.1.0
last_updated: 2026-08-13
maturity: preview
---

# Core Applications

The Technical Preview uses AppBuilder-backed web components rendered in native WebKitGTK windows. Nautilus, GNOME Text Editor, and Mission Center are not the current built-in implementations.

## Registered built-in applications

The current registry exposes Settings, App Center, Installer when applicable, Files, Terminal, Text Editor, Screenshot, Open With, Calculator, Task Manager, Wallet, Office, Draw, Photos, Camera, Scanner, and Print Queue. Most use dedicated kebab-case routes; Screenshot is launched as a shell-managed component or overlay.

Source presence proves that a surface is registered, not that every control described by a product design is complete. Individual manuals must identify partial or planned behavior.

## External applications

Flatpak is included for external desktop applications. App Center also has provider-specific integrations for immutable system applications, OCI/Podman, Waydroid, and Wine, with availability determined at runtime. These providers do not imply universal application compatibility.
