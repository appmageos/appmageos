---
title: Core Subsystem Overview
description: Entry point for the Core OS subsystem documentation.
status: active
author: architecture-team
date: 2026-07-13
guide: architecture
version: 0.1.0
last_updated: 2026-07-13
maturity: preview
---

# Core Subsystem: Overview

The Core Subsystem forms the foundation of AppMageOS. It is responsible for booting the machine, rendering the graphical environment, connecting to the mesh network, and managing local containers and applications. 

Rather than relying on a conventional desktop stack, the Core is built around a **systemd-managed lifecycle**, **Wayland-first rendering**, and **disk-backed immutability**.

## Documentation Index

Please review the following documents for detailed specifications of each component:

1. [Boot & Initialization](boot-and-init.md): Arch Linux, mkosi profiles, disk-backed roots, and greetd.
2. [Shell & Compositor](shell-and-compositor.md): Wayfire and the native/web shell boundary.
3. [Remote Access & Network](remote-access-and-network.md): Supernet enrollment and remote-session architecture.
4. [Core Applications](core-apps.md): Current framework-backed built-in applications.
5. [Container Runtime](containers.md): Current Podman integration and future subsystem boundaries.
