---
title: OS Core Runtime Migration Specification
status: draft
date: 2026-06-22
description: Technical preview documentation for OS Core Runtime Migration Specification.
guide: architecture
version: 0.1.0
last_updated: 2026-06-22
maturity: planned
---

# OS Core Runtime Migration Specification

## Status Legend

- `[ ]` not started
- `[~]` in progress
- `[x]` implemented and covered by an automated test
- `[!]` blocked or deliberately deferred, with the reason recorded inline

This document is the resumable execution contract for the migration. Agents must
update it in the same change that advances or blocks an item.

## Objective

Replace the root, generic AppBuilder worker with one small boot-time Bun gateway and
one narrow Bun session runtime per authenticated Unix user. Preserve the complete
framework source tree for familiarity and selective reuse, while ensuring production
entrypoints never import the heavyweight generic server barrel.

## Non-Negotiable Invariants

- One `user-session-server` project contains gateway, session runtime, retained framework and OS apps.
- Framework directory structure is copied intact, excluding generated dependencies/runtime data.
- Login remains PAM/greetd-authorized; no web endpoint authenticates passwords independently.
- Gateway and session listeners are local-only; user runtimes use Unix sockets.
- User runtimes execute under the target UID/GID and use only that user's XDG directories.
- Privileged operations remain typed, polkit/root-helper mediated actions.
- Apps retain `this.rpc()` and high-level event ergonomics over a native WebSocket transport.
- Production has no source watchers, dynamic transpilation, generic service scanning or AI/SaaS imports.
- Filesystem APIs are capability- and handle-based; bulk bytes never use JSON/base64 or Socket.IO.
- Existing user changes in the repository are preserved.

## Target Layout

```text
subsystems/web-runtime/apps/user-session-server/
├── framework/                    intact copied framework structure
│   ├── src/client/
│   ├── src/server/
│   ├── src/templates/
│   └── tests/
├── src/
│   ├── gateway/                  boot-time asset server and proxy
│   ├── session/                  per-user runtime
│   ├── framework-compat/         narrow server compatibility exports
│   └── shared/                   validation, errors and constants
├── apps/
│   ├── system-ui-server/         layouts, defaults and roles
│   └── os-desktop-plugin/        components and OS services during migration
├── systemd/
├── scripts/
└── tests/
    ├── unit/
    ├── integration/
    ├── security/
    ├── performance/
    └── fixtures/
```

## Wire Protocol

Native WebSocket messages use a versioned envelope:

```js
{ v: 1, type: "request", id, method, params, context }
{ v: 1, type: "result", id, result }
{ v: 1, type: "error", id, error: { code, message, details } }
{ v: 1, type: "event", topic, sequence, data }
{ v: 1, type: "subscribe", topics }
{ v: 1, type: "cancel", id }
```

The implementation enforces authentication before RPC/subscription, per-method roles,
payload limits, bounded queues, cancellation and WebSocket backpressure. HTTP POST RPC
is retained as a bootstrap/test fallback.

Because Bun's WebSocket client cannot dial a Unix socket, the gateway terminates the
browser WebSocket and relays versioned messages to `transport.sock` using a four-byte
big-endian length followed by UTF-8 JSON. The gateway writes the trusted signed identity
as the first frame; browser frames cannot supply or replace it. HTTP uses the sibling
`runtime.sock` through Bun's streaming Unix-socket `fetch` support.

## Gateway Routing

- `/login`, health and immutable core assets are served directly.
- `/rpc`, `/events`, authenticated pages and user state route to the UID runtime socket.
- `/apps/<app-id>/...` serves registered static assets or proxies only to a registered socket.
- The client never supplies a proxy destination.
- Streaming responses are forwarded without whole-body buffering.

## Filesystem Data Plane

Control operations are typed RPCs returning opaque handles. The Rust WebKit host owns
native file descriptors and exposes `appmage-fs://resource/<handle>` for asynchronous,
ranged streaming. Local, FUSE, rclone and mounted network drives are ordinary POSIX
filesystems to this layer. Rust enforces app/window capability scopes, canonical
descriptor-relative resolution, atomic writes and watch ownership.

## Acceptance Budgets

| Metric | Gateway | Per-user session |
| --- | ---: | ---: |
| Cold readiness | <150 ms | <200 ms |
| Idle PSS | <=30 MiB | <=65 MiB |
| First local health request | <10 ms | <10 ms |

Budgets are release gates after correctness/security tests pass.

## Implementation Checklist

### A. Specification And Source Baseline

- [x] Create resumable migration specification.
- [x] Copy the framework tree while excluding `node_modules` and runtime data.
- [x] Record copied upstream revision and divergence rules.
- [x] Add an automated structure-parity test.

### B. Narrow Server Foundation

- [x] Implement shared errors, validation and request context.
- [x] Implement narrow `BaseService`, `BaseRpc` and explicit service registry.
- [x] Implement native HTTP router and static asset server.
- [x] Implement HTTP RPC fallback.
- [x] Prove production entrypoints do not import generic `server/index.js`.

### C. Bidirectional Transport

- [x] Implement native WebSocket server and authentication handshake.
- [x] Implement request/result/error/cancel flow.
- [x] Implement scoped topics, sequence numbers and reconnect behavior.
- [x] Implement bounded queues and backpressure tests.
- [x] Implement temporary Socket.IO-compatible service adapter.
- [x] Update retained client `RpcClient` without changing component ergonomics.

### D. Gateway And User Lifecycle

- [x] Implement boot-time gateway routes.
- [x] Implement Unix-socket reverse proxy with streaming.
- [x] Implement registered third-party app routing.
- [x] Add per-user runtime-owned socket/service systemd units. Bun does not consume systemd `LISTEN_FDS`, so socket activation is deliberately not used.
- [ ] Start on authenticated local/RDP/VNC sessions.
- [~] Bind runtime lifetime to `user@UID.service`; verify final-session behavior with linger/local/RDP/VNC combinations.
- [x] Isolate runtime, state, cache and journal paths by UID. Sockets are `0600` with an ACL for only the gateway user; user runtimes do not share a gateway group.

### E. OS Service Migration

- [ ] Migrate identity/session context.
- [ ] Migrate configuration and native preference propagation.
- [ ] Migrate app registry/window/session services.
- [ ] Migrate notification and wallpaper services.
- [ ] Migrate PTY session service and binary frames.
- [ ] Preserve typed privileged-action boundary.

### F. Client And Window Runtime

- [~] Copied `ApplicationClient` defaults to native transport; switch served core layouts after OS service parity.
- [ ] Retain appearance, translations, RTL and responsive behavior.
- [x] Implement shared/isolated/external/auto window host policy.
- [ ] Collapse permanent desktop overlay WebViews.
- [x] Preserve multiple app/window instances and restoration.

### G. Native Filesystem Access

- [ ] Define signed filesystem capability manifest and chooser grants; the initial built-in policy is launch-app-ID scoped.
- [x] Implement per-WebView Rust handle table.
- [~] Implement open/list/read-range/atomic-write/release; stat, mutations, pagination and provider operations remain.
- [x] Implement custom descriptor-backed `appmage-fs://` stream scheme.
- [~] Implement atomic write and canonical symlink/traversal defenses; complete `openat2` descriptor-relative directory mutation before third-party grants.
- [~] Implement per-window resource cleanup; file watching and cancellation remain.
- [ ] Benchmark local and FUSE-backed sequential/random workloads.

### H. Build, Tests And Migration

- [x] Add deterministic gateway/session production bundles.
- [x] Add unit tests for implemented protocol and authorization branches.
- [x] Add integration tests for proxy, RPC, events and user/app isolation; authenticated OS login wiring remains.
- [~] Add filesystem traversal, cross-view and symlink security tests; performance tests remain.
- [ ] Add cold-start/PSS regression harness.
- [x] Add VM sync/install recipes and rebuild-owned system configuration, including the `acl` image dependency and capability-key provisioning.
- [ ] Run old and new runtimes side-by-side behind a feature flag.
- [ ] Switch default only after parity tests pass.
- [ ] Remove old services only after rollback checkpoint is documented.

## Upstream Baseline

Copied from the AppBuilder framework on 2026-06-22 at AppBuilder
revision `afdbb38bcbf3e6b0ff2b016083f3be8b73b721c9`. The source framework had an
uncommitted `framework/src/server/core/FileServer.js` change, which is intentionally
included in this working baseline. Future upstream intake
is performed as reviewed subtree-style patches; AppMageOS-specific server entrypoints
must never be overwritten wholesale.

## Validation Snapshot (2026-06-22)

- `just test-os-core`: 35 gateway/session tests and 9 client transport tests pass.
- Docker `cargo test`: 12 shell tests pass, including handle ownership, atomic write,
  descriptor streaming policy, traversal and escaped-symlink denial.
- `bun run build`: minified gateway 11.46 KiB and session 18.61 KiB entry bundles.
- Staged install test retains the full framework structure and installs all lifecycle units.
- Bash syntax checks pass for build, sync, installer and key-provisioning scripts.
- A real Bun process bound both Unix sockets; `/healthz`, `/readyz` and an authenticated
  `/rpc` request returned the expected live responses.

The new runtime is installed alongside the current framework service but is not enabled
as the default. OS services, authentication-session hooks and UI parity must complete
before the default switch; this is an intentional rollback boundary, not an omitted step.
