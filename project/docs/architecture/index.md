---
title: AppMageOS Architecture Guide
description: A guided path through AppMageOS principles, immutable system layers, per-user runtime, desktop, applications, provisioning, hardware, and fleet services.
guide: architecture
version: 0.1.0
last_updated: 2026-12-14
maturity: preview
---

# AppMageOS Architecture Guide

Understand AppMageOS from the disk image upward. This guide separates verified Technical Preview behavior from roadmap architecture and leads readers through dependencies in the order the system starts and operates.

> **How to read status:** `implemented` means validated in its stated environment; `preview` means working with known limits; `planned` means accepted but unavailable; `concept` means research or design intent. A design document is not proof that a feature ships.

## 1. Begin with the system model

Start here before changing a subsystem. These pages define why AppMageOS uses an immutable host, systemd-managed capability layers, Wayland-only rendering, and a web-native shell.

- [Vision and architectural principles](design/architecture/vision.md)
- [Technical Preview stack and implementation choices](design/architecture/tech-stack.md)
- [Subsystem extension identity](design/architecture/subsystem-extension-identity-and-universal-app-architecture.md)

## 2. Boot, images, identity, and persistent state

This layer establishes the trusted base before any graphical session exists.

1. [Boot and init](design/subsystems/core/boot-and-init.md)
2. [Installation and cloud-init](design/subsystems/provisioning/installation-and-cloud-init.md)
3. [User-home persistence](design/subsystems/storage/user-home-persistence.md)
4. [Session identity and execution boundaries](design/subsystems/web-runtime/os-session-identity-and-execution-boundary.md)
5. [Greeter and privilege elevation](design/subsystems/web-runtime/greeter-and-elevation-architecture.md)
6. [Privilege elevation and root execution](specs/privilege-elevation-and-root-execution.md) — the full chain from an elevation token to a privileged D-Bus daemon actually executing as root, and why it can't be bypassed
7. [Platform component catalog](specs/platform-component-catalog.md) — canonical what/why/integration inventory for implemented services, agents, helpers, scripts, and operational processes
8. [File-backed Projects and agent knowledge platform](specs/file-backed-projects-and-agent-knowledge-platform-architecture.md) — planned per-user task/document platform shared by humans, os-cfg, and AI agents, with immutable runtime knowledge and source-assisted discovery
9. [Agent automation actions, routines, and catalog](specs/agent-automation-actions-routines-and-catalog-architecture.md) — typed semantic app control and deterministic reusable compositions exposed through os-cfg for humans and agents
10. [Agent creator experience, packaging, and sharing](specs/agent-creator-experience-packaging-and-sharing-architecture.md) — v0.2 contract for building, validating, documenting, packaging, and sharing apps, games, assets, extensions, and automation
11. [Experience Runtime and Asset Engine](specs/environment-host-asset-engine.md) — frozen v1 spec for an OS-native realtime 2D/3D Experience Runtime (Babylon.js/WebGL2) and content-addressed Asset Engine, hosted by a dedicated zero-resident Experience Host rather than app-mode

## 3. Per-user runtime and transport

The graphical session is coordinated by a per-user gateway/session runtime, not a system-wide desktop backend. Read this group before changing RPCs, event sequencing, authentication, or service lifetime.

- [OS Core per-user runtime migration](design/subsystems/web-runtime/os-core-runtime-migration-specification.md)
- Framework desktop runtime
- AppBuilder integration notes
- [OS UI Controller](design/subsystems/web-runtime/os-ui-controller.md)
- [Per-user runtime optimization study](design/subsystems/web-runtime/per-user-runtime-optimization-study.md)

The older [OS Backend Architecture](design/subsystems/web-runtime/os-backend.md) is retained as a superseded concept note and must not be used as the current runtime contract.

## 4. Compositor, native shell, and desktop surfaces

These documents explain how Wayfire, GTK4, WebKitGTK, Layer Shell, keyboard grabs, window geometry, and global dialogs meet at the user interface boundary.

1. [Shell and compositor](design/subsystems/core/shell-and-compositor.md)
2. [Native OS shell](design/subsystems/web-runtime/os-shell.md)
3. [Desktop-shell integration](design/ui/desktop-shell-integration-architecture.md)
4. [Desktop plugin architecture](design/subsystems/web-runtime/desktop-plugin-architecture.md)
5. [Global dialog bridge](design/subsystems/web-runtime/rust-shell-global-dialog-bridge.md)
6. [Desktop product requirements](design/subsystems/web-runtime/desktop-product-requirements.md)
7. [SurfaceHost embedded window & Wayfire compositor architecture](specs/surface-host-embedded-window-architecture.md) — canonical platform capability enabling web-native apps to embed native Wayland surfaces with zero-flash pre-map interception

## 5. Applications and resource boundaries

Read the shared contracts before an individual application design.

- [Built-in app development guidelines](design/subsystems/web-runtime/built-in-app-development-guidelines.md)
- [Application registry and launcher](design/subsystems/web-runtime/apps/app-registry-and-launcher.md)
- [File and runtime-data architecture](design/subsystems/web-runtime/app-filesystem-and-runtime-data-architecture.md)
- [Open-with routing and default applications](subsystems/web-runtime/apps/open-with-routing-and-integration.md)
- [Built-in application design index](design/subsystems/web-runtime/apps/desktop-apps-index.md)
- [Unified App Center](design/subsystems/web-runtime/apps/unified-app-center.md)

The [third-party application package specification](design/subsystems/web-runtime/app-spec.md) is a concept proposal, not a supported package format.

## 6. Hardware and optional capability layers

- [Hardware enablement and device management](design/subsystems/hardware/hardware-enablement-and-device-management.md)
- [Development and hardware milestone verification](design/subsystems/hardware/dev-usability-and-hardware-milestone-verification.md)
- [Steam and games](design/subsystems/gaming/steam-and-games.md) (study)
- [Container capability layer](design/subsystems/core/containers.md)
- [Legacy application bridge](design/subsystems/legacy-bridge/index.md)
- [Appearance and third-party integration](design/subsystems/web-runtime/appearance-and-third-party-application-integration.md)

## 7. Fleet, Supernet, and remote access

This group crosses the OS and OSPortal repositories. Its status changes rapidly; validate claims against the active implementation task and runtime evidence.

1. [Remote access and networking overview](design/subsystems/core/remote-access-and-network.md)
2. [Supernet architecture](design/subsystems/core/supernet/index.md)
3. [AppMage mesh network](specs/appmage-mesh-network.md)
4. [Agent connection protocol](design/subsystems/core/supernet/agent-connection-protocol.md)
5. [Remote desktop architecture](design/subsystems/core/supernet/remote-desktop-architecture.md)

## 8. Forward designs and research

The AI abstraction, community platform, package ecosystem, configuration profiles, themes, security center, and enterprise management documents are primarily planned or conceptual. They belong after the current runtime so readers do not confuse product direction with shipped behavior.

- [AI abstraction](design/subsystems/ai-abstraction/index.md)
- [Community and OSPortal designs](design/subsystems/community/osportal-community-platform-architecture.md)
- [Community package system](design/subsystems/community/community-package-system-and-app-center-registry.md)
- [Theme and applet extension system](design/subsystems/community/theme-and-applet-extension-system.md)
- [Security Center architecture](design/subsystems/community/security-center-architecture.md)
- [Community feature idea backlog](research/community-feature-ideas.md)
- [Experience Runtime research](research/appmage-experience-runtime-research.md) — repository trace of Projects/Actions/agent/avatar/audio/shell that grounded the frozen Experience Runtime spec (§11)
- [Experience Host shared-shell hosting model](research/experience-host-shared-shell-hosting-model.md) — DECIDED: production default is a dynamically created WebView inside the existing appmage-desktop-shell process, standalone host retained for fullscreen/dev use
- [Experience Host Phase 0B benchmark results](research/experience-host-shared-shell-hosting-model-benchmark-results.md) — live test-laptop measurements confirming the shared-shell decision (~35-47% incremental RSS reduction vs. standalone)
- Experience Runtime Bridge — Actions interface — the stable request/response/event interface for Actions integration, what's proven working, and the one open transport bug blocking `sendRequest`

## 9. Platform architecture audits and trackers

Empirical source-level audits, gap analyses, and compliance checklists evaluating running code against platform invariants prior to major migrations.

- [Platform architecture audits catalog](audits/index.md)
- [Unified remote streaming architecture audit](audits/remote-streaming-architecture-audit.md)
- [Browser implementation audit and remediation plan](audits/browser-implementation-audit-and-remediation-plan.md)
- Machines V1 audit and implementation tracker

## Architecture change checklist

Before merging a change, confirm that the relevant page identifies its maturity, names the owning processes and privilege boundary, distinguishes development from immutable release behavior, and links to executable validation. Add or update the platform component catalog whenever a service, agent, helper, script, or operational process changes. Update the user and developer manuals whenever the public workflow or contributor workflow changes.
