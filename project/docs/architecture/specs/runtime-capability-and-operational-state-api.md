---
title: Runtime Capability and Operational State API
description: Versioned static and dynamic capability contracts used to gate AppMageOS features safely without delaying boot.
guide: architecture
version: 0.2.0
last_updated: 2026-08-23
maturity: preview
---

# Runtime Capability and Operational State API

## Decision

Capabilities have two planes. `appmage-platform-capabilities.service` is a
baseline-ISA, offline, bounded, one-shot producer for facts that are stable for
a boot. The Root1 `platform` module maintains dynamic operational state after
boot. Network, Internet, account, mount, home and disk health never delay boot
and never get folded into the static producer.

Static facts include CPU/runtime compatibility, virtualization/container
identity, FUSE, KVM, binder, namespaces, cgroups, nftables, TPM, block-device
visibility and graphics. Dynamic facts include link/default-route/DNS state,
Internet and provider reachability, metering, power, active homed volumes,
account health, mounts, free-space pressure and job ownership.

## Contract

Every leaf contains `id`, `state`, `reason`, `observedAt`, `validUntil`,
`generation`, `dependencies` and safe evidence. States are `available`,
`degraded`, `unavailable`, `unknown`, `checking`, `blocked` and `suspended`.
Consumers act on stable reason codes, never error text. Root1 publishes a
monotonically increasing generation over D-Bus; Bun adapters cache the last
valid generation and subscribe instead of polling.

Derived readiness is a dependency graph. A feature is available only when all
hard dependencies are available; degraded optional dependencies produce a
degraded feature with an explanation. Failed remote listings are never mapped
to empty storage. Stale observations become `unknown`, not `available`.

Network state distinguishes link, address, route, DNS, general Internet,
provider endpoint, OSPortal and Supernet reachability. Cheap OS events trigger
bounded probes only when work is pending or connectivity changes. Probes use
jittered backoff and never use a single public endpoint as universal truth.

The current Root1 implementation exposes `network.link`, `network.route`,
`network.dns`, `network.internet`, `network.providers`, `network.metering`,
`power.backgroundWork`, `homed.configuredHomes`, `storage.accounts`,
`storage.mounts`, `disk.varSpace`, `storage.objectAccounts` and
`storage.sync`. On networkd-only systems it does not pretend that a missing
NetworkManager connectivity property means offline: a daemon thread performs
TLS-verified, three-second-bounded probes against configured provider origins.
Only aggregate counts and stable reason codes enter the public snapshot.
Failed observations expire and become unknown; no probe delays Root1 startup
or a D-Bus request.

`appmage-rootctl platform-watch` is the typed streaming adapter. The Bun
`PlatformCapabilityService` keeps the last valid monotonically newer
generation and publishes `platform-state-changed`; malformed, duplicate and
out-of-order snapshots are discarded.

## Authority and exposure

The static snapshot is root-written, atomic and world-readable with redacted
evidence. Dynamic administrator evidence is available only through typed
Root1 methods. It never exposes secrets, container IDs, arbitrary host paths
or unrestricted `/proc` data. Unsafe executables retain systemd-level guards
even if a consumer ignores the API.

## Test boundaries

- Unit: schema validation, dependency reduction, expiry, generations, reason
  mapping and malformed evidence.
- Fault injection: missing files/devices, denied syscalls, probe timeouts,
  malformed kernel input and producer crash must yield a fail-closed snapshot.
- Contract: Python producer, Root1 and Bun consumers use identical fixtures.
- Integration: D-Bus change events are ordered/deduplicated and stale state
  cannot start storage, firewall or subsystem work.
- Live VM/container: hardware VM, Docker/OCI and LXC/Incus fixtures confirm
  capability-based gating rather than platform-name assumptions.
- Resource: bounded wall time, CPU, process count and zero network I/O for the
  boot producer; idle dynamic monitoring must remain event-driven.
