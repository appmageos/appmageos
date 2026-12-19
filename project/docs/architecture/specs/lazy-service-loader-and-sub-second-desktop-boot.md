---
title: Lazy Service Loader and Sub-Second Desktop Boot
description: Architecture for user-session-server's service lifecycle -- replacing the eager, manually-tiered ServiceRegistry with an on-demand, memoized, single-flight loader (modeled on AppBuilder framework's ServiceManager) so socket-bind and first paint never depend on how many services exist, and a boot-budget guardrail that keeps it that way.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: preview
document_stage: draft
---

# Lazy Service Loader and Sub-Second Desktop Boot

## 1. Problem

`user-session-server`'s desktop login went from ~2-3s to ~15s+ after several
feature additions (unified comms, omnisearch, VOIP, wakeword/avatar). Live
investigation traced it to the current
`ServiceRegistry` design (`subsystems/web-runtime/apps/user-session-server/src/session/ServiceRegistry.js`):

- Every one of the ~56 registered services gets **constructed and has
  `initialize()` called** before the runtime socket binds, regardless of
  whether the shell's first paint needs it.
- This was originally a *serial* loop. A single slow addition
  (`RemoteSessionService.initialize()`, ~4.7s under boot-time disk
  contention) blocked the socket for everyone behind it -- measured 7.1s
  wall for that phase alone, cascading into the client's `ac-sessionToken`
  RPC stalling ~17s.
- Converting the phase to `Promise.allSettled` concurrency (applied this
  session) cut typical wall time to ~1.2-2.8s, but surfaced a *worse* failure
  mode: services that hit shared subsystems (D-Bus/iwd for `NetworkService`,
  `getent`-adjacent lookups for `UserAccountService`) now contend with ~50
  other services hitting the same bus simultaneously, occasionally spiking
  to 17-19s -- worse than the original serial bug, just less often.
- Separately, `OsDesktopPanel.render()` was found `await`-blocking first
  paint on `OSConfigurationRpc.getSettings` even though
  `OSConfigurationService` is boot-critical, because "boot-critical" only
  ever meant "runs before bind", never "actually fast under load".

**Root cause, structurally:** the registry treats "does this service exist"
and "does the current request need this service initialized right now" as
the same question. They are not. Every fix so far (serial -> parallel ->
batched -> timeout-wrapped) is tuning the wrong axis: how fast can we
initialize N services, when N keeps growing with every feature. The
question that actually bounds boot time to a constant is: **how many
services does first paint genuinely need, before anything else runs?**
Today that number is small (session token issuance, theme, wallpaper, app
registry, window/desktop session state) but the registry doesn't express
that distinction -- it inits everything, then paints.

## 2. Reference design: AppBuilder framework's `ServiceManager`

The AppBuilder framework's `src/server/core/ServiceManager.js`
(the framework AppMageOS's web-runtime is built on top of, per
`project/docs/architecture/design/subsystems/web-runtime/framework-desktop-runtime.md`)
already solves this class of problem for the general app-framework case,
and AppMageOS's own `ServiceRegistry` should have inherited the same shape
instead of diverging into a boot-critical/deferred list. Its model:

- **`getService(name)` is `async`.** It is the *only* way any code obtains a
  service, and it always returns a fully-initialized instance -- there is no
  parallel "sync reference, might not be ready yet" path for callers to get
  wrong.
- **Nothing is initialized eagerly.** `ServiceManager.initialize()` only
  loads services explicitly marked `enabled` in static config (an opt-in
  allowlist, not "everything registered"); in AppMageOS's case the
  equivalent would be loading *nothing* eagerly and letting first use drive
  loading.
- **Lazy, memoized, single-flight loading.** `getService()` checks: already
  loaded -> return the cached proxy. Currently loading (another caller got
  there first) -> `await` that *same* in-flight promise via
  `loadingServices`/`initializationLocks` maps, never starts a second load.
  Not loaded -> `loadService()` constructs the instance and `await`s its
  `initialize()`, then atomically publishes it.
- **Interservice dependencies resolve for free.** If service A's
  `initialize()` does `await this.appServer.getService("B")`, B loads (or A
  joins B's in-flight load if concurrently requested elsewhere) with no
  separate dependency-declaration mechanism, no `whenReady(name)` the caller
  has to remember to call, and no possibility of touching an
  uninitialized instance -- `getService()` cannot return one.
- **A `Proxy` wrapper** (`_createServiceProxy`) means callers can hold a
  reference obtained *before* a hot-reload and still transparently call
  into the current instance after reload swaps `container.current`.

This directly answers the three objections raised switching from the
critical/deferred-list plan:

| Concern | Critical/deferred-list model (current, and my earlier proposed patch) | Lazy loader model (this spec) |
|---|---|---|
| Config self-theming without a flash | Must special-case "structural" settings as boot-critical + fast; cosmetic ones get optimistic-default + fire-and-forget (two policies, per-setting judgment) | Same distinction still applies for *paint-blocking vs not*, but "boot-critical" is no longer a static list to maintain -- it's just "the render path's own `await getService()`/RPC calls", which is self-documenting from the client code itself |
| Interservice dependencies | Implicit via registration order; broke before (turn-3 crash loop) whenever an RPC landed before a dependency's `initialize()` ran | Explicit via a normal `await getService("X")` inside the dependent's own `initialize()` -- the *only* way to get X, so it can't be gotten wrong |
| `whenReady()` burden on callers | A second, opt-in mechanism (`whenReady`/`whenServiceReady`) nothing actually uses yet -- easy to forget | Doesn't exist as a separate concept. Readiness *is* what `getService()` returns; there is nothing else to remember to call |

## 3. Target architecture for `ServiceRegistry`

Port the AppBuilder `ServiceManager` shape into
`user-session-server/src/session/ServiceRegistry.js`, adapted for
AppMageOS's needs (this is not upstream AppBuilder code, but AppMageOS's own
web-runtime layer that already diverges from it in several ways -- keep the
proxy/lock pattern, not the file-glob module discovery, since AppMageOS
already has a static `services.js` registration list):

```js
class ServiceRegistry {
  #registrations = new Map();   // name -> { factory, config }
  #services = new Map();        // name -> { instance, proxy }
  #loading = new Map();         // name -> in-flight Promise<proxy>

  registerService(name, factory, config) {
    // static registration only -- no construct/init here regardless of
    // `config.eager`. `eager` is read once, by SessionServer.listen(),
    // right after bind (3.2) -- it's a *when to call getService()*
    // instruction, not a second loading mechanism.
    this.#registrations.set(name, { factory, config });
  }

  async getService(name) {
    const done = this.#services.get(name);
    if (done) return done.proxy;

    const inflight = this.#loading.get(name);
    if (inflight) return inflight;                 // single-flight join

    const promise = this.#load(name);
    this.#loading.set(name, promise);
    try { return await promise; }
    finally { this.#loading.delete(name); }
  }

  async #load(name) {
    const reg = this.#registrations.get(name);
    const instance = new reg.factory(this.#appServer, reg.config);
    await withTimeout(instance.initialize?.(), BOOT_SERVICE_TIMEOUT_MS, name); // see 3.3
    const proxy = wrapProxy(instance);               // hot-reload indirection, as AppBuilder does
    this.#services.set(name, { instance, proxy });
    return proxy;
  }
}
```

### 3.1 What runs before socket bind

**Nothing service-specific.** `SessionServer.listen()` binds the socket the
instant RPC method metadata is registered (`registerRpc`, already purely
class-metadata, no I/O) -- no service is constructed, let alone initialized,
before bind. This is the actual mechanism that makes boot time stop
scaling with service count: N growing to N+20 for a new feature costs
nothing at boot unless first paint's own RPCs call into those 20 services.

### 3.2 What runs at/after bind: config-driven eager opt-in

AppBuilder's `ServiceManager.initialize()` already has the right mechanism
for this -- it eager-loads only services with `this.config[serviceName]
?.enabled === true` in static config, everything else stays lazy. Port that
directly instead of inventing a separate hardcoded prewarm array:
`registerService(name, factory, { eager: true, ... })` (or an
`EAGER_SERVICES` block in `services.js` next to the registration calls, so
it's visible at the same call site). Right after bind,
`SessionServer.listen()` does `Promise.all(eagerNames.map(n =>
registry.getService(n)))` -- same lazy `getService()` path everything else
uses, just triggered immediately instead of on first demand, so there is
still exactly one loading mechanism (3's `#load`/single-flight/timeout),
never a second parallel code path to keep in sync.

Only the handful of services first paint is known to need synchronously
(session token issuance, theme, wallpaper, app registry, desktop/window
session state) should carry `eager: true`. This set should be small by
construction and reviewable at a glance in `services.js` -- if it grows past
~8-10 entries, that's a signal a render path regressed back to blocking on
something it shouldn't (enforced by 5.1's budget check either way, since
eager services are exactly the ones that can push critical-phase wall time
over budget).

Everything else loads **the first time an RPC or another service's
`initialize()` actually calls `getService()`/dispatches to it** -- driven
by real demand, not registration order.

### 3.3 A slow start is kept; only the wait has a limit (2026-12-17)

The first version gave each service 4 s to start, then disposed it and refused
it for 10 s. On a slow USB stick that turned "slow" into "broken": an app
update was refused, and an essential service over 4 s was lost at sign-in. Now:

- **One start, kept.** A start runs until it is ready or really fails. Every
  caller joins that one start, and the service is published when it is ready.
- **The wait has a limit**, and then the caller gets `SERVICE_STARTING`. The
  client shows its message in the person's language.

| Who waits | How long |
| --- | --- |
| Sign-in and the desktop path (`desktopPath: true` in the request context) | 4 s from when the start began, so several callers never add up |
| Any other action | 25 s, below the 30 s request limit |
| A service that needs another to start | 60 s; 4 s if the two wait for each other |

- **The session opens without a slow essential service** after those 4 s. The
  service joins when it is ready.
- **Late services announce themselves** with `ALL_SERVICES_READY`, so a list
  that went on without one reads again.
- **A start that really failed** gives callers the same error for 10 s, so a
  broken service is not started over and over.
- **The sign-in screen** asks again for the account list for up to 60 s while
  services start. It must not offer an account that does not exist.

### 3.4 RPC dispatch and `getService`

RPC method dispatch (`SessionServer`'s RPC router) becomes:
`const service = await registry.getService(rpcMethod.serviceName)`, then
invoke. This is the only place `getService`'s async cost is paid per-call
after the first (subsequent calls hit the already-loaded branch, which is
synchronous-fast -- a `Map.get` plus proxy dispatch).

### 3.5 No shared compile cache (measured 2026-12-17)

One root-owned copy of Bun's compile cache for all accounts was built and taken out again: on the test VM the
signed-in person's server read 61 MB instead of 74 MB, but the desktop did not appear measurably sooner.

### 3.6 Root has no session server (2026-12-17)

Every login starts the account's session server. For root that only cost time: nothing uses it, root has no
desktop, and `os-cfg` run as root talks to the desktop account's server. `user-session-server@0.service` is
linked to `/dev/null`; the login itself is not affected.

### 3.7 What does *not* map cleanly from AppBuilder, and stays custom

- **`onServerStart()`-style deferred background work** (VOIP baresip
  registration, contact/mail sync loops, catalog refresh) has no AppBuilder
  equivalent -- `ServiceManager` only has `initialize()`/`destroy()`. Keep
  this as a service's own responsibility: a service that has background
  work schedules it itself at the end of its `initialize()` via
  `queueMicrotask`/`setTimeout(...).unref()`, non-blocking, rather than the
  registry running a second global phase. This removes the
  `startDeferred()`/`BOOT_CRITICAL_SERVICES` machinery entirely.
- **Hot-reload** (`_handleFileModified`) is an AppBuilder dev-mode feature
  built on file-glob discovery; AppMageOS's static `services.js` imports
  don't need it. Keep the `Proxy` indirection (useful for tests/isolation
  per `profile-session-services.py`'s bisection mode) but skip the
  file-watcher wiring.

## 4. Migration plan (staged)

1. **Land the loader mechanics behind the existing surface.** Implement
   `#load`/single-flight/timeout in `ServiceRegistry`, keep
   `registerService` synchronous as today. Do **not** yet remove
   `BOOT_CRITICAL_SERVICES` -- run both models side by side: eager phase-1
   for the current critical list (already fast, ~5ms once parallelized) and
   the new lazy `getService()` for everything else, so this stage is a
   no-behavior-change refactor of only the deferred services.
2. **Flip RPC dispatch to `await getService()`.** Every RPC's service
   resolution goes through the lazy path. Verify via the existing turn-3
   regression (`CalendarRpc.getMonthMarkers` before init, `VoipRpc.getUiState`
   before init) that the async `getService()` now makes these *impossible*
   by construction, and delete the `EventTransport.send` try/catch and
   `uncaughtException`/`unhandledRejection` handlers' reliance on that class
   of crash (keep the handlers regardless -- they're good defense-in-depth,
   just no longer load-bearing for this specific bug).
3. **Replace `BOOT_CRITICAL_SERVICES` with per-service `eager: true` in
   `services.js` (3.2).** Start by marking exactly today's critical list
   eager (behavior-preserving), then remove entries one at a time, each
   time re-measuring against the boot-budget test (5.1), until only the
   services first paint actually needs synchronously remain -- expected to
   land well under today's 22-entry list per Section 6's note.
4. **Delete `startDeferred()`/`ALL_SERVICES_READY`/the deferred-phase
   breather logic.** Move each deferred service's background work
   (VOIP, contacts sync, catalog refresh) into a self-scheduled
   post-`initialize()` kickoff per 3.5. `AgentTriggerOverlay`'s
   `ALL_SERVICES_READY` listener (added as a stopgap for the
   wakeword/avatar stale-read bug) becomes unnecessary once
   `WakeActivationService`/`AIAgentService` are only ever read through
   `getService()` -- the read is correct by construction, not by lucky
   timing plus a refresh-on-event patch. Remove the stopgap once verified.
5. **Full regression + boot-budget sign-off (Section 5).**

## 5. Guardrail: keep it under budget permanently

The recurring pattern here -- boot was fine, a feature landed, boot
regressed, nobody noticed until a live user complaint -- is the actual
problem to solve, not just this specific regression. Two changes make that
structurally hard to repeat:

### 5.0 Static check: `scripts/check-getservice-await.mjs`

Landed 2026-09-02 alongside Stage 1/2. `getService()` becoming async means
every existing call site that wasn't already `await`-ed, `return`-ed, or
`.then()`-chained silently starts receiving a `Promise` instead of the
service instance -- and because so much of this codebase accesses services
via optional chaining (`service?.method?.()`), the failure is **silent**
(`undefined`, not a throw). This exact mistake broke wakeword/avatar state
(`WakeWordRpc.js`) and a Cloud Sync failure notification
(`RootJobService.js`/`TaskRunnerService.js`) -- neither
crashed, they just quietly stopped working. `scripts/check-getservice-await.mjs`
scans `.getService(` call sites and flags anything not in a safe shape
(verified against both the 15 real call sites the migration
touched, and a synthetic re-injection of the exact broken pattern, to
confirm it neither over- nor under-flags). Run it after any change to a
service/RPC file; wire into `just check-syntax` or CI once Stage 1 lands.

### 5.1 Boot-budget test in the dev loop

`scripts/profile-session-services.py` and `scripts/boot-timing-report.sh`
already exist and already parse `boot-timing:` log lines
(`ServiceRegistry`'s own instrumentation) and client `boot-timing (client):`
marks. Add a `just check-boot-budget` (or extend `profile-session-services`
with a `budget` subcommand) that:
- Triggers a session restart against the active Dev VM instance,
- Parses `critical-start phase complete` wall time and the panel/desktop
  `first-paint` client marks,
- Fails non-zero if critical phase > 300ms or first-paint > 800ms (numbers
  to calibrate against a clean lazy-loader baseline once Section 4 lands;
  today's pre-regression baseline was ~2-3s end-to-end, so 800ms first-paint
  is an intentionally tighter target consistent with the <1s ask).

This is the check that would have caught `RemoteSessionService`/
`OmniSearchService`/`WakeActivationService`/`AudioFocusService` landing in
the eager path before it shipped, instead of surfacing as a live "boot
takes 15s" report after the fact.

### 5.2 Contribution rule

Documented here so it's discoverable, not just tribal knowledge: a new
service defaults to lazy-only (no code path touches it at boot). Adding it
to the prewarm list (3.2), or awaiting it from any client render-path RPC,
requires the boot-budget check (5.1) to still pass -- if it doesn't, the
service's own `initialize()` needs to shrink (split cheap wiring from slow
I/O, same as `VoipService`'s existing `initialize()`/`onServerStart()`
split), not the budget.

## 5.3 Correctness requirements surfaced during review (must land in Stage 1)

- **Cold-load context neutrality.** AppMageOS has a real per-request
  `AsyncLocalStorage` (`user-session-server/src/session/RequestContext.js`,
  wired into every `BaseService` via `appServer.getContextManager()`) that
  AppBuilder's reference `ServiceManager` does not have to account for. If a
  service's *first* `getService()` call happens mid-RPC, Node propagates the
  calling request's `AsyncLocalStorage` context through the `await` chain
  transparently -- that service's one-time `initialize()` would run inside
  *that specific caller's* uid/permission-scoped context, not a neutral
  boot context, if it reads context at all. `#load()` must explicitly run
  `initialize()` via `this.context.run(NEUTRAL_CONTEXT, () => instance.initialize())`,
  detached from whichever caller triggered the cold load.
- **Cycle detection, not just a caveat.** Track an in-flight load chain (a
  `Set` of names currently loading, threaded through nested `getService()`
  calls). If A's load transitively re-enters A, throw
  `CIRCULAR_SERVICE_DEPENDENCY: A -> B -> A` immediately -- a loud, fixable
  Stage-2-testing failure instead of a silent hang.
- **`destroy()` must walk actual load order, not registration order.**
  Track a simple load-sequence array as services first resolve; shutdown
  reverses *that*, not `services.js`'s static registration order, or
  teardown can destroy a dependency before its dependents.
- **Observability parity.** Every cold `#load()` logs the same shape as
  today's `boot-timing: X initialize-all took Nms`, plus outcome
  (`ok`/`timeout`/`error`) and cache-hit vs cold-load on every call --
  without this, Section 5.1's budget test has nothing to parse.
- **A named protocol error for degraded services**, distinct from
  `SERVICE_NOT_FOUND` -- e.g. `SERVICE_STARTING` / `SERVICE_INIT_FAILED` --
  so the client can render "will retry" instead of "doesn't exist".
- **A rollback lever for Stage 2.** Async `getService()` touches every RPC
  dispatch path; land it behind a flippable flag (env var or
  `services.js`-level config) for at least the first field cycle, not a
  one-way door.

## 6. Open questions

- Exact prewarm list membership (3.2) needs a pass against actual first-paint
  RPC traffic once lazy loading is live -- likely a subset of today's
  `BOOT_CRITICAL_SERVICES` (Section 1's list has 22 entries; several, e.g.
  `PtySessionService`, `MediaService`-adjacent ones, are probably not truly
  needed synchronously for first paint and were only "critical" because the
  old model made everything-or-nothing the only choice).
- Whether `getService()`'s per-call `Map.get` + proxy dispatch overhead is
  worth avoiding for extremely hot paths once services are loaded (AppBuilder
  accepts this cost; likely fine here too, but worth a quick check under
  `profile-session-services measure` once migrated).
- Structural-vs-cosmetic config classification (Section 2's table, first
  row) needs an actual audit of `OSConfigurationRpc` keys consumed by
  render-path code before any more settings get the optimistic-default
  treatment applied to `workspaces.localizePanels`.
