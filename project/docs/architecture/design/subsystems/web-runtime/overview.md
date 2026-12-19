---
title: Web Runtime System Overview
description: Conceptual overview of the AppMageOS compositor, native shell, per-user backend, and application layers.
guide: architecture
version: 0.1.0
last_updated: 2026-08-13
maturity: concept
status: superseded
---

# Web Runtime System Overview

> **Superseded historical proposal:** this page's port 7070, `/run/ai-os/api.sock`, universal package, and process-freezing model was not adopted. For the implemented boundary, read the [Web-Native Runtime Subsystem](index.md) and [OS Core Runtime Migration](os-core-runtime-migration-specification.md). The remainder is retained only to explain early design evolution.
The operating system collapses the traditional, multi-layered Linux desktop architecture into a lean, secure, three-tier ecosystem driven entirely by web-native interfaces and unprivileged container orchestration.

┌────────────────────────────────────────────────────────┐
│               WAYFIRE COMPOSITOR LAYER                 │
│   (Provides Global Focus, Animations, and Windowing)  │
└───────────────────────────┬────────────────────────────┘
                            │
       ┌────────────────────┴────────────────────┐
       ▼                                         ▼
┌──────────────────────────────┐   ┌──────────────────────────────┐
│  TIER 1: THE OS-SHELL UI     │   │     TIER 3: APPLICATIONS     │
│  • Edge-to-Edge Canvas       │   │  • Static Web Views          │
│  • WebKitGTK Web Engine      │   │  • Full-Stack Service Units  │
│  • Logic & Login Process     │   │  • Isolated OCI/Podman Img   │
└──────────────┬───────────────┘   └──────────────┬───────────────┘
               │                                  │
               │      ┌────────────────────┐      │
               └─────►│ TIER 2: OS-BACKEND │◄─────┘
                      │ • Bun Engine Loop  │
                      │ • Systemd Hooks    │
                      │ • Socket.io API    │
                      └────────────────────┘

------------------------------
## Tier 1: The OS-Shell
The OS-Shell is the exclusive graphical coordinator of the operating system. Built as a native WebKitGTK application, it interfaces directly with the Wayfire compositor without requiring a bulky desktop environment.

* Dual-Role Runtime: It serves as both the secure, unauthenticated system login interface (--login-mode) and the authenticated unprivileged user workspace.
* The Single Canvas: The core desktop (wallpaper, docks, widgets) is treated as a single fullscreen web application.
* Window Supervisor: When running utilities or 3rd party apps, the shell reads .desktop layout files and instructs WebKitGTK to spawn distinct native Wayland windows. It tracks focus states and tells the backend when to sleep or wake corresponding processes.

------------------------------
## Tier 2: The OS-Backend (Bun & Systemd)
The OS-Backend acts as the central nervous system of the distro, operating entirely as a unprivileged background manager. It bridges the gap between hardware execution and web applications. [1, 2] 

* The Bun Gateway: A single, high-performance Bun process binds to port 7070 (a reserved, unprivileged OS port) and an isolated Unix domain socket (/run/ai-os/api.sock). It acts as a bidirectional Socket.io router, a secure file sandboxing asset server, and a gated reverse proxy for local OpenAI-compatible AI engines. Both core OS apps and user-installed apps are served through the same proxy path: http://localhost:7070/apps/<app_id>.
* Systemd Orchestration: Instead of using heavy daemon stacks, the Bun backend utilizes native systemd user templates to handle process isolation. Systemd enforces exact CPU quotas, memory ceilings, namespace isolation, and ephemeral lifecycle tracking.

------------------------------
## Tier 3: The Applications
Applications are decoupled components loaded into the stateful writeable Btrfs layer. They are universally managed by the Bun proxy and systemd, divided into three delivery mechanics:

   1. Static-Only UIs: Pure HTML/JS/CSS asset bundles. They consume near-zero overhead, loading layouts directly from the proxy and interacting with system layers solely through the core OS Socket.io API.
   2. Binary Full-Stack Apps: Applications shipping their own localized runtime servers (Node, Bun, Rust, etc.). They run via systemd user templates with strict hardware cgroup caps.
   3. Container Images: Complex multi-dependency or legacy services wrapped inside a minimal OCI/Podman container engine. Systemd treats the container container execution loop as an isolated unit target. [6, 7, 8] 

------------------------------
## The Operational Lifecycle Contract

   1. Authentication: greetd launches os-shell --login-mode -> User passes security rings -> greetd drops privileges -> Systemd execs Wayfire and boots os-shell workspace.
   2. Launch & Gating: User runs an app -> os-shell generates a cryptographic session token based on the app's permission manifest -> WebKitGTK opens a window with injected permission blocks -> Bun spins up the backend binary or container via systemd.
   3. The Resource Shave: When an application window is closed or hidden, os-shell tells Bun to trigger a systemctl --user freeze command. The app's entire process tree hits 0% CPU consumption instantly while retaining its state context in RAM until maximized or destroyed. [9] 

------------------------------
We have established the complete structural framework. Let's advance to the technical requirements for the user interface layout.
Are you ready to move to Step 2: Generating the precise Architecture Specification and Window Management Blueprint for the OS-Shell?

[1] [https://www.alibabacloud.com](https://www.alibabacloud.com/blog/a-custom-container-dedicated-os-running-on-the-cloud-lifseaos_599142)
[2] [https://dev.to](https://dev.to/rajondey/an-in-depth-guide-to-backend-development-key-concepts-skills-and-trends-4okb)
[3] [https://linuxgd.medium.com](https://linuxgd.medium.com/mastering-linux-capabilities-in-production-environments-5a85641a9c7e)
[4] [https://medium.com](https://medium.com/towardsdev/say-goodbye-to-electron-bloat-2fab4de1cf87)
[5] [https://github.com](https://github.com/oven-sh/bun/issues/25928)
[6] [https://depot.dev](https://depot.dev/blog/building-container-layers-from-scratch)
[7] [https://jfrog.com](https://jfrog.com/ja/learn/devops/software-binaries/)
[8] [https://codepyre.com](https://codepyre.com/2019/07/jetson-containers-introduction/)
[9] [https://docs.qualcomm.com](https://docs.qualcomm.com/bundle/publicresource/topics/80-70014-4/bootloader-architecture.html)
