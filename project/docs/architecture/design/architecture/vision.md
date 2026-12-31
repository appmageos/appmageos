---
title: AppMageOS Vision & Architecture
description: The complete functional and philosophical blueprint for AppMageOS.
status: active
author: architecture-team
date: 2026-06-14
guide: architecture
version: 0.1.0
last_updated: 2026-12-18
maturity: concept
---

# AppMageOS: The Vision

> **Long-term vision, not a current feature list.** The Technical Preview does not yet provide every target below. Current implementation truth lives in the [Technical Preview Stack](tech-stack.md) and [Current State vs Roadmap](/docs/user/technical-preview/roadmap-vs-current).

AppMageOS is an opinionated, ultra-lean, AI-first, web-native Linux distribution. It reimagines the operating system not as a sprawling collection of packages, but as a heavily sandboxed, immutable hypervisor that connects hardware, cloud storage, containerized legacy apps, and web-native frontends into a single cohesive experience.

## 1. Core Philosophy & Runtime
*   **Target Surfaces:** Designed to run seamlessly on direct hardware (with dual-boot support), inside Docker containers, as a virtualized VM, via LXD, and within WSL.
*   **Architecture Agnostic:** Fully compatible with both x86_64 (Intel/AMD) and ARM64 (AArch64) architectures, ensuring identical workflows on modern ARM laptops and edge devices.
*   **Systemd Absolutism:** `systemd` is used for *everything*. Init, networking, boot, home directories, and container management. There is no support for legacy alternatives (e.g., init.d, NetworkManager, PulseAudio).
*   **The Subsystem Paradigm:** Every major feature is an isolated "subsystem." System administrators can easily enable, disable, or hot-swap subsystems without affecting the base OS. 

## 2. Boot & Immutability
*   **Disk-Backed Immutable Execution:** Production and live images execute directly from a read-only EROFS root on disk; the root is never copied into tmpfs. Development images use a normal writable ext4 root. Live mode may make `/var` ephemeral without changing the root mount.
*   **Zero-Package Installation:** Installing AppMageOS on bare metal involves *no package managers*. The installer simply asks for basic config (name, passwords, timezone, requested subsystems), overlays the correct subsystem images (`systemd-sysext`) onto the target disk, sets up the bootloader, and finishes instantly. 
*   **Policy-Driven Automated Installs:** Installations can be fully automated via policy files. Docker deployments are preconfigured via environment variables or init scripts.

## 3. Display & UI (The "Anti-DE")
*   **Wayland Exclusivity:** 100% Wayland. No X11, no XWayland bloat.
*   **Minimalist Core:** No GTK, Qt, KDE, or GNOME desktop environments. The OS uses a lightweight, Wayland-native compositor (Wayfire, wlroots-based) that supports standard windowing, fractional scaling, multi-monitor setups, and configurable eye-candy.
*   **Universal Responsiveness:** The UI must be fundamentally fluid. Both the OS shell (panels, launchers) and the web-native apps are mandated to be fully responsive, scaling flawlessly across ultra-wide monitors, standard laptops, tablets, and mobile screens.
*   **Web-Native Shell:** The UI and panels are a fully web-native desktop shell (WebKitGTK) built on a preloaded, shared web runtime. The OS leverages highly optimized WebKit engines to deliver stunning, memory-efficient UI without the bloat of standalone Electron apps.

## 4. The Application Ecosystem
*   **Native OS Web Apps:** All native OS utilities (settings, file managers, system monitors) are delivered as local web apps. A local gateway server (listening on a custom port) mounts apps, serves assets, and securely proxies OS-level APIs to these sandboxed frontends. App shortcuts launch these URLs as borderless native windows.
*   **The Unified App Manager (Custom-Built):** A flagship feature of AppMageOS. We will build a single, unified interface that aggregates application catalogs across all ecosystems (Web Apps, Flatpak, Snap, AppImage, Docker, Android, and Windows).
    *   **Intelligent Windows Routing:** The manager automatically determines the best runtime for Windows applications. It intelligently switches between a lightweight **Wine** translation layer (for known compatible apps) and a fully isolated **WinPodX** container (for complex software requiring a real Windows kernel).
    *   **Universal Sideloading:** Fully supports drag-and-drop sideloading of `.exe`, `.apk`, `.appimage`, or `.flatpak` bundles, automatically scaffolding the correct sandbox, environment, and Wayland launcher shortcuts.
*   **First-Class Android Support:** Deep OS-level integration with Waydroid allows Android apps to run alongside Linux and web apps natively.
*   **Boxes, not subsystems, for app runtimes:** Linux, Android (Waydroid) and Windows (Wine) apps run in per-user **Boxes** owned by the Machines app. App Center creates a user's default Box on the first compatible install; Machines starts, stops and deletes it and controls which folders it can see. System extensions are reserved for host capabilities. See [Boxes and application runtimes](../../specs/linux-boxes.md).

## 5. Remote Access & Fleet Management
*   **Zero-Trust Target:** The implemented direction uses OSPortal enrollment and the AppMage mesh (Supernet), isolated per account by construction; complete production remote access remains under hardening.
*   **Multi-User Simultaneous Remote Desktop:** The OS supports headless, simultaneous multi-user sessions. Users access local shadow or independent Wayland desktops through custom WebRTC streaming (PipeWire + GStreamer + webrtcbin + custom Wayfire plugin), with PipeWire media capture and isolated per-session workers.
*   **Fleet Management:** Built from the ground up for enterprise management. A fleet of instances (local laptops or cloud VMs) can be managed, updated, and configured remotely via declarative policies.

## 6. First-Class Cloud Storage
*   **Object Storage as Local Disk:** S3 and other cloud storage are treated as native, first-class file systems.
*   **High-Performance FUSE:** Utilizing technologies like rclone, cloud storage is mounted with local-disk integration into user home profiles, complete with built-in encryption and caching.

## 7. AI Abstraction Layer
*   **Universal API:** A single, centralized AI abstraction layer is exposed to all locally running apps via an OpenAI-compatible API.
*   **Local vs. Remote:** Users and admins can seamlessly toggle the backend between local models (Ollama/vLLM) and remote cloud models without breaking app functionality.
*   **Central Knowledge Base (KB):** The OS maintains a background vector database (KB) that ingests system information, file contents, and application data over time. Local apps can query this gated, secure KB to perform intelligent, context-aware tasks.
*   **Built-in Assistant:** An extensible, CLI-and-UI accessible AI assistant is baked directly into the shell to execute complex system tasks via natural language.

## 8. Security
*   **Aggressive Sandboxing:** Web apps are sandboxed via systemd constraints. Linux, Android and Windows apps run in per-user Boxes with per-Box folder and device permissions.
*   **Strong Defaults:** The OS ships with a restrictive firewall, malware scans on request, and immutable core protections out-of-the-box.
