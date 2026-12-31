---
title: Platform Component Catalog
description: Canonical inventory of AppMageOS services, agents, helpers, build tools, and operational processes, with their purpose and integration boundaries.
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Platform Component Catalog

This is the tracking page for implemented AppMageOS platform components. It
answers four questions for each component: **what is it, why does it exist, how
does it integrate, and where is its source of truth?** Detailed designs remain
in their own pages; this catalog links to them and prevents important runtime
machinery from existing only in code or tribal knowledge.

## Maintenance contract

Every change that adds, removes, renames, or materially changes an OS service,
daemon, agent, privileged helper, image-build step, sync path, or operational
script must update this catalog in the same commit. An entry marked implemented
must name executable validation. Design-only components belong in their design
page until code lands. Generated vendor units and ordinary upstream package
services are excluded unless AppMageOS configures or depends on them directly.

## Boot, storage, and provisioning

| Component | What and why | Integration and source |
|---|---|---|
| `appmage-initrd-etc-setup.service` | Selects persistent or ephemeral `/var`, binds writable `/etc`, and materializes factory configuration before switch-root. | Initrd unit and `appmage-initrd-etc-setup`; validated by `just test-etc-materialization` and installer regressions. |
| `appmage-live-storage-prepare.service` | Prepares live persistent storage and backing files before consumers start. | Calls `appmage-live-storage-prepare`; coordinated with persistent storage and installer state. |
| `appmage-persistent-storage.service` | Activates durable AppMage state independently from the immutable OS image. | Calls `prepare-persistent-storage`; see user-home persistence architecture. |
| `appmage-homed-signing-key.service` | Ensures systemd-homed identity records have a stable machine signing key. | Calls `ensure-homed-signing-key` before account creation. |
| `appmage-default-user.service` and `appmage-accounts.service` | Provision baseline/live users and reconcile account prerequisites. | Use `ensure-default-homed-user`, `ensure-accounts-user`, and `migrate-classic-user-to-homed`. |
| `appmage-firstboot.service` | Finishes an installed system on its first boot: checks the home the installer created, sets up its storage and applies the system settings. | Runs `appmage-firstboot`; feeds installed, portable, development, and live markers. |
| `appmage-installerd.service` / `org.appmage.Installer1` | Root-owned typed installer service; disk installation cannot run inside the WebView/backend. | `appmage-installerd.py`, `appmage-installerctl`, and D-Bus activation; see installation architecture. |
| `appmage-live-installer.service` | Starts the per-user installer UI in live mode. | User unit installed in the base image and connected to Installer1. |
| `appmage-print-to-pdf.service` | Provisions the built-in print-to-PDF path. | Calls `setup-print-to-pdf` during system initialization. |

## Identity, elevation, and privileged execution

| Component | What and why | Integration and source |
|---|---|---|
| `appmage-pam-auth` | Minimal Rust PAM verifier used by the native elevation dialog; avoids relaying passwords through sudo. | Source: `subsystems/web-runtime/pam-auth-helper`; invoked only by `OSElevationService`. |
| `OSElevationService` | Verifies the current session identity, issues scoped signed RPC tokens, and transfers grant expiry to the session agent. | Runs inside `user-session-server@<uid>`; fails closed if the agent is absent. |
| `appmage-session-agent.service` | Per-user Rust broker holding short-lived grants in memory and exposing only typed subsystem operations. | Socket: `%t/appmage/session-agent.sock`; source: `subsystems/web-runtime/session-agent`. |
| `appmage-rootctl` | Unprivileged command-line D-Bus client for read-only and diagnostic Root1 calls. | Calls `org.appmage.Root1`; it is not an elevation mechanism and protected direct calls are rejected. |
| `appmage-dbus-server.service` / `org.appmage.Root1` | Root-owned enforcement boundary for typed OS mutations. | Validates caller identity and arguments, invokes polkit, then calls constrained helpers; source: `appmage-dbus-server.py`. |
| `appmage-platform-capabilities.service` | Short-lived, crash-contained early-boot probe for immutable runtime/platform capabilities. | Writes an atomic runtime snapshot consumed by Root1's dynamic operational-state aggregator. |
| `appmage-firewall.service` | Reconciles the persisted typed `inet appmage` firewall and default-off Supernet gateway generation at boot. | Owns no foreign nftables table; validated with `nft --check`, live forwarding restoration and foreign-table coexistence tests. |
| `appmage-job@.service` / `appmage-disk-job@.service` | Finite root-owned storage/security and hardware-visible disk job workers with distinct systemd sandboxes. | Jobs contain typed metadata only; disk workers re-resolve device identity/major-minor before mutation and expose lifecycle through the universal Tasks adapter. |
| `appmage-security-signature-seed.service` / `appmage-security-signatures.timer` | Seeds a validated bundled ClamAV baseline without blocking boot, then performs bounded updates: none scheduled in a live session without a personal area, later and only with free memory on a USB drive (`appmage-security-signatures-scheduled`). | Security jobs remain capability-gated until usable signatures and scanner readiness are proven. |
| `35-appmage-session-agent.rules` | Allows protected subsystem actions only after rootd identifies the trusted session broker. | Consumes a rootd-supplied polkit detail; cannot be asserted directly by clients. |
| `appmage-subsystemctl` | Root-side helper for extension staging, activation, and lifecycle. | Invoked with validated argv by rootd; never directly exposed to the desktop. |
| `appmage-userctl` | Legacy typed account-management helper around homed operations. | Must migrate to Root1 rather than gaining broader sudo access; see privilege architecture. |

Full contract: [Privilege Elevation and Root Execution](privilege-elevation-and-root-execution.md).

## Per-user runtime and desktop

| Component | What and why | Integration and source |
|---|---|---|
| `user-session-server@.service` | Main per-UID AppBuilder backend for settings, apps, RPCs, and desktop coordination. | Instance UID owns the runtime; source under `apps/system-ui-server`. |
| `user-session-gateway.service` | Narrow gateway for user-session transport and browser-facing connections. | Uses the per-user runtime socket and runtime key. |
| `user-session-runtime-key.service` | Creates protected per-user transport key material before the gateway/server. | Writes only inside the user runtime directory. |
| `appmage-session-services.service` | Groups supporting per-user services under one lifecycle target. | Installed by `scripts/install-user-session-server.sh`. |
| `appmage-desktop-shell.service` | Starts the Wayfire/native web desktop and anchors graphical-session lifetime. | Wants `appmage-session-agent.service`; logs to memory, copied to the user's `shell-desktop.log`. |
| `appmage-log-keeper.service` | Copies the session logs from `$XDG_RUNTIME_DIR/appmage-log` to the disk, so that no session program waits for the disk to log. | Wanted by the desktop shell, the Browser and Wayfire; started by the session scripts. |
| `appmage-app-host@.service` | Runs isolated built-in app hosts without duplicating the whole backend. | Instantiated per hosted application and connected to the user runtime. |
| `os-shell-lock.service` | The lock screen, holding the compositor's session lock. | User unit activated by desktop lock flows; ready once the screen is locked, ends only with the right password. |
| `org.freedesktop.secrets.service` | Provides AppMage's session secrets implementation on demand. | D-Bus user service tied to the user session. |
| `appmage-cliphist.service` / `appmage-clipboard-sync.service` | Maintains local history and policy-controlled remote clipboard synchronization. `appmage-clipboard-sync` also carries copied text between Wayland and X11 programs, and only text: pictures and files are passed on by the compositor with their types. A copy that holds text and a picture is not passed on as text to programs in the background. | User services; remote sync follows shadow/private consent policy. |
| Native Rust shell | GTK4/WebKitGTK Layer Shell surfaces for desktop, panel, launcher, overlays, and dialogs. | Source: `subsystems/web-runtime/shell`; built dynamically by `build-os.sh`. |
| `os-cfg` | Typed runtime configuration, machine-readable command discovery, immutable agent-guide routing/search, and direct session-socket RPC/UI control. | Source: `apps/system-ui-server/src/bin/os-cfg.js`; `commands --json` derives its inventory from the live Commander tree, while `docs list/show/search` is constrained by `/usr/share/doc/appmage/ai-agent/manifest.json`. Validated by `os-cfg-command-discovery.test.js`, `os-cfg-agent-docs.test.js`, and `just check-agent-docs`. |
| Runtime agent knowledge bundle | Token-bounded, goal-routed guidance that introduces an unfamiliar agent to installed AppMageOS capabilities, permissions, UI/RPC automation, source-assisted operation, and creator status without placing the full manual in its prompt. | Tracked source: `project/docs/ai-agent/`; immutable destination: `/usr/share/doc/appmage/ai-agent/`; `manifest.json` supplies topic IDs/routes/budgets/source roots. Image build and live sync both run `check-agent-runtime-docs.mjs` before copying it. |
| `SystemMetricsService` | Demand-driven, per-session Bun sampler that collects kernel resource state once for all local consumers; avoids duplicated commands and polling. | `SystemRpc` subscriptions publish `system-metrics-snapshot` to Task Manager, desktop widgets, panel applets, and future opt-in aggregate analytics. |
| `UserAccountService` / `AccountRpc` | Per-user online accounts management hub and Keyring credential encapsulation engine; automatically handles silent OAuth token refresh and PlatformCapability offline states. | Source in `apps/system-ui-server/src/server/services/UserAccountService.js`; dynamic provider registry in `src/server/accounts/AccountProviderRegistry.js`. |
| `UnifiedMailService` / `MailRpc` | Normalized multi-account email engine supporting virtual inboxes (All Inboxes), offline full-text search, and outbox draft queuing. | Source in `apps/system-ui-server/src/server/services/UnifiedMailService.js`. |
| `UnifiedCalendarService` / `CalendarRpc` | Cross-account schedule aggregation, date window queries, meeting RSVPs, and system desktop alarm scheduler. | Source in `apps/system-ui-server/src/server/services/UnifiedCalendarService.js`. |
| `UnifiedContactsService` / `ContactsRpc` | Smart deduplication and linking engine across address books; powers OS-wide contact autocomplete in Mail, Chat, and Spotlight. | Source in `apps/system-ui-server/src/server/services/UnifiedContactsService.js`. |
| `UnifiedChatService` / `ChatRpc` | Consolidated multi-provider instant messaging stream (WhatsApp, Signal, Telegram, Teams, Google Chat) with inline desktop quick replies. | Source in `apps/system-ui-server/src/server/services/UnifiedChatService.js`. |
| Task Manager / System Status widget / System Monitor applet | Application-first process control plus configurable desktop and panel views; users may enable either surface without adding another sampler. | Client components consume the shared metrics stream; Task Manager is a singleton application and applet Properties control its presentation. |
| Component-app launch policies | Registry-owned standard for fresh, shared, and strict singleton native windows; prevents control-plane apps stacking duplicates. | `DesktopAppRegistryService.launchApp()` derives stable IDs for `singleton` apps and the native shell presents/focuses that window. |

## Boxes and optional host extensions

| Component | What and why | Integration and source |
|---|---|---|
| Windows Box | Runs Windows applications in per-app prefixes inside the user's Wine container. | Machines owns WineBox and WineRecipe. The host image does not need Wine. |
| Android Box | Starts the on-demand Android container with a verified session owner and shared, pinned guest images. | Machines owns AndroidBox. Root1 controls the display lease, bootstrap and scoped guest operations. See [Boxes](linux-boxes.md). |
| Subsystem manifest and artifact pipeline | Publishes versioned, hashed EROFS extensions independently from the base image. | `scripts/build-sysext.sh`, `publish-subsystems.sh`, `check-subsystems.sh`; portal URL comes only from `OSSupernet.getPortalUrl()`. |

## Supernet and remote desktop

| Component | What and why | Integration and source |
|---|---|---|
| `appmage-meshd.service` | Supplies the AppMage mesh, the private network between an account's machines ([appmage-mesh-network](appmage-mesh-network.md)). | Registers over the machine agent link when the machine joins an account; public control remains available if the mesh is absent. |
| Machine agent | Maintains the authenticated OS-to-OSPortal control channel. | Delivers typed fleet and remote-session commands; state is under `/var/lib/appmage/machine-agent`. |
| `appmage-remote-session@.service` | Supervises one shadow or private desktop control plane. | Rootd creates instances from validated remote-session requests. |
| `appmage-remote-media@.service` | Runs WebRTC capture/audio for one remote session. | Owns `appmage-remote-sessiond`; attaches to the selected Wayland/PipeWire endpoints. |
| `appmage-remote-input@.service` | Isolates remote input injection from media and portal control. | Uses per-session sockets and target-session identity. |
| `appmage-remote-login-session.py` | Root-owned PAM/logind bridge for private remote login. | Passwords stay on the local auth socket; successful login launches the normal user desktop. |
| `appmage-remote-sessionctl` | Narrow operational client for remote-session lifecycle. | Talks to rootd instead of executing arbitrary root commands. |

Full contract: [Remote Desktop Architecture](../design/subsystems/core/supernet/remote-desktop-architecture.md).

## Build, development, validation, and release tooling

| Process | What and why | Commands and scripts |
|---|---|---|
| Image construction | Reproducibly assembles immutable/live/dev images and compiles changing native binaries instead of storing stale prebuilts. | `just build-os`; `build-os.sh`, `dist.sh`, `build-installer-media.sh`, `fetch-bun.sh`, `fix-arch-keyring.sh`. |
| Extension construction/publication | Builds and publishes independently installable subsystem artifacts. | `just build-subsystem`; `build-sysext.sh`, `publish-subsystems.sh`. |
| Dev VM lifecycle | Starts registered QEMU instances and communicates through QGA/persistent SSH without per-command host-key churn. | `run-vm.sh`, `qga-client.py`, `scripts/lib/instance-store.sh`, `scripts/lib/ssh-control.sh`, `setup-dev.sh`. |
| Live synchronization | Compiles and deploys the shell, session services, RPC output, configs, and privileged components in a defined restart order. | `just sync`; `sync-all.sh`, `install-user-session-server.sh`, `auto-sync.mjs`, `transpile-rpcs.mjs`. |
| Configuration materialization | Keeps `/etc` writable, preserves machine-owned state, and converges AppMage-owned paths from the immutable factory tree. | `appmage-etc-sync`; `just test-etc-materialization`; `just sync`. |
| Validation gates | Catch host incompatibility, missing build wiring, subsystem drift, branding errors, remote-session mode loss, and release inconsistency. | `check-os.sh`, `check-subsystems.sh`, `check-package-profiles.sh`, `check-boot-branding.sh`, `check-remote-session-build.sh`, `hardware-report.sh`, `verify-release-consistency.sh`. |
| Screenshot/documentation pipeline | Captures deterministic live-VM UI evidence, normalizes docs, verifies links/frontmatter, and publishes generated HTML. | `automate-app-screenshots.py`, `capture-*-screenshots.*`, `screenshot_fast.sh`, `generate-all-native-snapshots.py`, `audit-and-map-all-doc-screenshots.py`, `check-docs.mjs`, `normalize-doc-metadata.mjs`, `docs.sh`. |
| Release workflow | Enforces exact release/changelog sequencing. | Maintainer release tooling; the changelog workflow (`project/workflows/changelog.md`). |
| Maintenance/migration utilities | One-purpose, reviewable cleanup rather than hidden mutations in image builds. | `cleanup-office-legacy.sh`, `clean-unnecessary-image-placeholders.py`, `fix-broken-images-and-source-refs.py`, `purge-all-source-refs.py`. |
| Boot diagnostics | Captures boot logs, splash frames, and failure context without changing the image. | `boot_debug.sh`, `boot_diagnostics.sh`, `capture_boot.sh`. |
| Remote capture/input development | Builds and validates the narrow Wayfire/PipeWire remote prototypes. | `build-remote-capture-poc.sh`, `build-remote-input.sh`, `check-remote-session-build.sh`. |

### Component-specific utilities

These smaller tools are still part of the tracked platform surface:

| Utility | What, why, and integration |
|---|---|
| `appmage-mark-installed` | Commits provisioning state after a successful installed-system transition. |
| `appmage-runtime-home` | Resolves the active user's runtime/home boundary for launchers and services without hardcoded accounts. |
| `start-login-shell` | Starts the greeter shell with the required environment and login logging (in memory, copied by `appmage-log-keeper`). |
| `launch_files.sh` and `launch-app-guest.js` | Narrow developer launch helpers for Files and registered guest apps. |
| `mirror-waydroid-ota.py` | Stages verified Android Box archives for the artifact portal using the provider's release pins. |
| `test-native-snapshot.py` | Verifies native screenshot/snapshot outputs used by documentation QA. |
| `screenshot_fix.py` | Repairs known screenshot-output issues before documented assets are accepted. |

## Validation evidence

[Boxes qualification](linux-boxes.md) records provider and lifecycle checks on a test VM.
Generic extension validation uses declared payloads, rejects the retired Android and
Windows IDs and accepts an empty extension set. Live publication and clean image
verification remain separate release checks.
