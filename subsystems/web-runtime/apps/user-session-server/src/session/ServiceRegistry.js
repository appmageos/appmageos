import { sessionOwner } from "../../../system-ui-server/src/server/helpers/session-owner.js";
import { getRpcMethods } from "../runtime-kit/ComponentMetadata.js";
import { protocolError } from "../shared/protocol.js";
import { Logger } from "../runtime-kit/Logger.js";
import { execFile } from "node:child_process";

const log = Logger.getLogger("os-core", "ServiceRegistry");

// Journald-backed boot marker (same helper the bash boot-path scripts and
// OSDesktopInitService use). Never fatal.
function bootMark(name) {
  try { execFile("/usr/lib/appmage/appmage-boot-mark", [String(name)], () => {}); } catch { /* ignore */ }
}

// Every service-load failure funnels through this one line, always the same
// shape and always `error` level, so `journalctl ... | grep SERVICE-FAILURE`
// (or a dashboard/alert on the literal string) finds every broken service in
// one place instead of hunting across construct-failed / timed-out / eager-
// failed / deferred-failed / backoff-suppressed messages that each used to
// look different.
function logServiceFailure(name, kind, err, extra = {}) {
  log.error(`SERVICE-FAILURE: ${name} (${kind}): ${err?.message ?? err}`, {
    service: name, kind, error: err?.message, code: err?.code, stack: err?.stack, ...extra,
  });
}

// A start is never thrown away because it is slow: it keeps running, every caller joins that one start,
// and the service is published as soon as it is ready (2026-12-17; before that a start over 4 s was
// disposed and refused for 10 s, which on a slow USB stick broke sign-in and App Center). What has a
// limit is how long a caller waits:
// - DESKTOP: sign-in and the desktop path. Counted from when the start began, so several callers
//   never add up, and later ones get their answer at once. A caller marks itself with
//   `desktopPath: true` in its request context.
// - ACTION: anything else, such as a button. Below the 30 s request limit (shared/protocol.js).
// - DEPENDENCY: a service that needs another one to start. Its own callers have their own limit.
const WAITS = Object.freeze({ desktopMs: 4_000, actionMs: 25_000, dependencyMs: 60_000 });

// What a person reads when the wait runs out; a translation key (system-ui-server/src/client/i18n).
export const STILL_STARTING = "This computer is still starting up. Try again in a minute.";
const stillStarting = name => protocolError("SERVICE_STARTING", STILL_STARTING, { service: name });

// Deferred (non-eager) services still self-start their background work
// (VoIP registration, contact/mail sync loops) even though nothing on the
// render path calls getService() on them directly -- staggered so they
// don't all hit shared subsystems (D-Bus/iwd) in the same instant, matching
// the contention measured when initialize-all went fully concurrent.
const DEFERRED_PREWARM_STAGGER_MS = 150;

// A start that really failed is not repeated at once: callers get the same error for this long, so a
// broken service can't be started over and over (measured 2026-09-02 with VoipService).
const SERVICE_FAILURE_BACKOFF_MS = 10000;

// getService() is the ONLY way to obtain a service, always async, always
// returns a fully-initialized instance -- modeled directly on AppBuilder
// framework's ServiceManager (framework/src/server/core/ServiceManager.js):
// lazy, memoized, single-flight loading, no separate "is it ready yet"
// mechanism for callers to remember to check. Whether a service loads
// eagerly (right after socket bind) or lazily (first real getService()
// call, an RPC or another service's own initialize()) is purely a
// per-service `config.eager` flag set at registerService() time -- not a
// separate hardcoded critical-path list baked into the registry.
export class ServiceRegistry {
  #registrations = new Map();   // name -> { factory, config }
  #services = new Map();        // name -> { instance }
  #starting = new Map();        // name -> { promise, at, late } -- the one running start
  #waiting = new Map();         // name -> Set of services its start is waiting for now
  #loadOrder = [];               // actual resolve order, for destroy()
  #failedUntil = new Map();     // name -> { until: timestampMs, error } -- backoff, see SERVICE_FAILURE_BACKOFF_MS
  #rpcMethods = new Map();
  #initialized = false;
  #deferredStarted = false;
  #appServer = null;
  #context = null;
  #closed = false;
  #rpcLoads = new Map();
  #deferredDone = false;
  #waits = WAITS;

  #owner = sessionOwner;
  constructor({ waits, owner } = {}) { if (waits) this.#waits = { ...WAITS, ...waits }; if (owner) this.#owner = owner; }

  registerService(name, serviceOrFactory, config = {}) {
    if (this.#initialized) throw new Error("Cannot register a service after initialization");
    if (!name || this.#registrations.has(name)) throw new Error(`Service already registered: ${name}`);
    this.#registrations.set(name, { name, factory: serviceOrFactory, config });
    return this;
  }

  registerRpc(RpcClass, explicitMethods) {
    if (this.#initialized) throw new Error("Cannot register RPCs after initialization");
    const component = RpcClass.name;
    const metadataMethods = getRpcMethods(RpcClass);
    const selected = explicitMethods || metadataMethods;
    const entries = selected instanceof Map ? selected : Object.entries(selected || {});
    for (const [name, metadata = {}] of entries) {
      if (typeof RpcClass.prototype[name] !== "function") throw new Error(`RPC method does not exist: ${component}.${name}`);
      const qualifiedName = `${component}.${name}`;
      if (this.#rpcMethods.has(qualifiedName)) throw new Error(`RPC method already registered: ${qualifiedName}`);
      this.#rpcMethods.set(qualifiedName, { RpcClass, name, metadata });
    }
    return this;
  }

  registerLazyService(name, load, config = {}) {
    if (typeof load !== "function") throw new TypeError("Service loader required");
    this.registerService(name, null, config);
    this.#registrations.get(name).load = load;
    return this;
  }

  registerLazyRpc(descriptor, load, appServerFor) {
    if (this.#initialized) throw new Error("Cannot register RPCs after initialization");
    if (typeof load !== "function" || typeof appServerFor !== "function" || !descriptor.methods?.length) throw new TypeError("RPC descriptor and loaders required");
    const entries=descriptor.methods.map(method=>[`${descriptor.className}.${method.name}`,method]);
    if (new Set(entries.map(([id])=>id)).size !== entries.length) throw new Error("Duplicate RPC descriptor method");
    for (const [id] of entries) if (this.#rpcMethods.has(id)) throw new Error(`RPC method already registered: ${id}`);
    for (const [id,method] of entries) this.#rpcMethods.set(id, {
      name:method.name, metadata:{permission:method.permission || null}, descriptor, load, appServerFor,
      ownerAppId:descriptor.ownerAppId
    });
    return this;
  }

  async resolveRpcMethod(name) {
    const definition=this.getRpcMethod(name);
    if (definition.RpcClass) return definition;
    const key=definition.descriptor;
    let record=this.#rpcLoads.get(key);
    if (record?.error) {
      if (Date.now() < record.until) throw record.error;
      this.#rpcLoads.delete(key); record=null;
    }
    if (!record) {
      record={error:null,until:0};
      const load=async () => {
        const RpcClass=await definition.load();
        if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime closed during module loading");
        const methods=getRpcMethods(RpcClass);
        if (RpcClass.name !== key.className || methods.size !== key.methods.length) throw protocolError("RPC_DESCRIPTOR_MISMATCH","Loaded RPC class does not match its generated descriptor");
        const resolved=[];
        for (const expected of key.methods) {
          const metadata=methods.get(expected.name);
          if (!metadata || (metadata.permission || null) !== expected.permission || typeof RpcClass.prototype[expected.name] !== "function") {
            throw protocolError("RPC_DESCRIPTOR_MISMATCH","Loaded RPC permission/method differs from generated metadata");
          }
          resolved.push([`${key.className}.${expected.name}`,{RpcClass,name:expected.name,metadata,
            ownerAppId:definition.ownerAppId,appServerFor:definition.appServerFor}]);
        }
        for (const [id,value] of resolved) this.#rpcMethods.set(id,value);
      };
      record.promise=this.#context ? this.#context.run({boot:true,ownerAppId:definition.ownerAppId},load) : load();
      record.promise.then(()=>{},error=>{record.error=error;record.until=Date.now()+SERVICE_FAILURE_BACKOFF_MS;});
      this.#rpcLoads.set(key,record);
    }
    await withTimeout(record.promise,this.#waits.actionMs,()=>stillStarting(key.className));
    if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime is closed");
    return this.getRpcMethod(name);
  }

  // The only way to obtain a service. Returns the fully-initialized
  // instance -- there is no partial/uninitialized state a caller can
  // observe. Already-loaded: resolves next microtask. Loading elsewhere:
  // joins that exact in-flight promise (single-flight, never double-inits).
  // Not yet requested: loads now, on demand.
  async getService(name) { return this.#get(name); }

  async #get(name, waitMs) {
    if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime is closed");
    const done = this.#services.get(name);
    if (done) return done.instance;

    // Check before joining the running start: an async module load gives the
    // first service time to enter #starting before its dependency recurses.
    const chain = this.#context?.get("serviceLoadChain") ?? [];
    if (chain.includes(name)) {
      throw protocolError("CIRCULAR_SERVICE_DEPENDENCY", `Circular service dependency: ${[...chain, name].join(" -> ")}`);
    }

    let start = this.#starting.get(name);
    if (!start) {
      if (!this.#registrations.has(name)) throw protocolError("SERVICE_NOT_FOUND", `Service is unavailable: ${name}`);
      const failure = this.#failedUntil.get(name);
      if (failure && Date.now() < failure.until) {
        // Logged once per window, so a hammered failing service stays visible without a flood.
        if (!failure.suppressionLogged) {
          failure.suppressionLogged = true;
          log.warn(`SERVICE-FAILURE: ${name} still in backoff (retry suppressed for ${Math.round((failure.until - Date.now()) / 1000)}s) -- last error: ${failure.error?.message}`, { service: name, kind: "backoff-suppressed" });
        }
        throw failure.error;
      }
      start = this.#start(name, chain);
    }

    // The innermost service being started, while it is starting; afterwards its background work is an ordinary caller.
    const parent = this.#starting.has(chain.at(-1)) ? chain.at(-1) : null;
    const limit = waitMs ?? this.#limit(name, start, parent);
    const needs = parent && (this.#waiting.get(parent) || this.#waiting.set(parent, new Set()).get(parent));
    needs?.add(name);
    try {
      return await withTimeout(start.promise, limit, () => {
        if (!start.late) {
          start.late = true;
          log.warn(`SERVICE-SLOW: ${name} is still starting after ${Math.round(performance.now() - start.at)}ms; it is used as soon as it is ready`, { service: name, kind: "slow-start" });
        }
        return stillStarting(name);
      });
    } finally {
      needs?.delete(name);
    }
  }

  #limit(name, start, parent) {
    const desktop = Math.max(0, this.#waits.desktopMs - (performance.now() - start.at));
    if (this.#context?.get("desktopPath")) return desktop;
    if (!parent) return this.#waits.actionMs;
    // Two services may each wait for the other's start: the short limit breaks that.
    return this.#waitsFor(name, parent) ? desktop : this.#waits.dependencyMs;
  }

  #waitsFor(from, target, seen = new Set()) {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return [...(this.#waiting.get(from) || [])].some(next => this.#waitsFor(next, target, seen));
  }

  #start(name, chain) {
    const start = { at: performance.now(), late: false, promise: null };
    this.#starting.set(name, start);
    start.promise = this.#load(name, chain);
    start.promise.then(() => {
      this.#starting.delete(name);
      this.#failedUntil.delete(name);
      if (start.late) this.#announceLate(name);
    }, error => {
      this.#starting.delete(name);
      // Stopped only because a service it needs is still starting: not a failure, the next caller tries again.
      if (error?.code !== "SERVICE_STARTING") this.#failedUntil.set(name, { until: Date.now() + SERVICE_FAILURE_BACKOFF_MS, error });
    });
    return start;
  }

  // Someone was told "still starting": lists that went on without this service read again.
  // While the deferred phase runs, its own ALL_SERVICES_READY at the end does this.
  #announceLate(name) {
    log.info(`SERVICE-SLOW: ${name} is ready now`, { service: name, kind: "slow-ready" });
    if (this.#deferredDone && !this.#closed) this.#appServer?.eventManager?.emit?.("ALL_SERVICES_READY", {});
  }

  async #load(name, chain) {
    const reg = this.#registrations.get(name);
    const t0 = performance.now();
    let instance;
    const runInit = async () => {
      const factory=reg.load ? await reg.load() : reg.factory;
      if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime closed during module loading");
      try {
        const server=reg.config.appServerFor ? reg.config.appServerFor(this.#appServer) : this.#appServer;
        instance = typeof factory === "function" ? new factory(server, reg.config) : factory;
      } catch (err) {
        logServiceFailure(name,"construct",err);
        throw protocolError("SERVICE_INIT_FAILED",`Service ${name} failed to construct: ${err?.message}`);
      }
      await instance.initialize?.();
      await instance.onServerStart?.();
      if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime closed during initialization");
    };
    // Cold-load must not inherit whichever caller's request context happened
    // to trigger it (uid/permission scope) -- run detached, but keep the
    // load chain (for cycle detection) threaded through so a nested
    // getService() call from inside initialize() can see it.
    const nextChain = [...chain, name];
    const neutralPromise = this.#context
      ? this.#context.run({ serviceLoadChain: nextChain, boot: true, ...(reg.config.ownerAppId ? {ownerAppId:reg.config.ownerAppId} : {}) }, runInit)
      : runInit();

    try {
      await neutralPromise;
      if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime closed before service publication");
    } catch (err) {
      const waiting = err?.code === "SERVICE_STARTING";
      if (!waiting) logServiceFailure(name, "initialize", err, { elapsedMs: Math.round(performance.now() - t0) });
      await disposeFailedInstance(instance,name);
      throw waiting || err?.code === "SERVICE_CLOSED" ? err : protocolError("SERVICE_INIT_FAILED", `Service ${name} failed to initialize: ${err?.message}`);
    }

    const ms = Math.round(performance.now() - t0);
    // Every service logs its own load time, not just slow ones -- this is
    // what makes EVENT-LOOP-LAG spikes (SessionServer.js) correlatable
    // against exactly which service was loading at that moment, the
    // technique that traced the VoipService freeze this session. A fast
    // load is `info` (routine); slow gets `warn` (worth a human's eye).
    if (ms >= 200) log.warn(`boot-timing: ${name} load took ${ms}ms`, { service: name, ms });
    else log.info(`boot-timing: ${name} load took ${ms}ms`, { service: name, ms });
    this.#services.set(name, { instance });
    this.#loadOrder.push(name);
    return instance;
  }

  // Phase 1 (pre-socket): eager-load exactly the services registered with
  // `config.eager: true`, through the same getService()/#load() path
  // everything else uses -- concurrently, so one slow eager service doesn't
  // block the others behind it (the RemoteSessionService serial-chain bug
  // measured 2026-09-02). Everything else stays untouched here; it loads
  // lazily on first real use (an RPC, or another service's initialize()).
  async initialize(appServer) {
    if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime is closed");
    this.#appServer = appServer;
    this.#context = appServer?.getContextManager?.() ?? null;
    bootMark("session-services-init-start");
    const wallStart = performance.now();
    const eagerNames = [...this.#registrations.entries()].filter(([, r]) => r.config?.eager).map(([n]) => n);
    const results = await Promise.allSettled(eagerNames.map(n => this.#get(n, this.#waits.desktopMs)));
    results.forEach((r, i) => {
      // #load() already emitted the SERVICE-FAILURE line for the failure
      // itself -- this just tags it as having happened on the eager
      // (pre-first-paint) path specifically, for boot-time triage.
      // One that is only slow goes on starting; calls that need it join that start.
      if (r.status === "rejected" && r.reason?.code !== "SERVICE_STARTING") log.error(`SERVICE-FAILURE: ${eagerNames[i]} failed during eager-start (see prior SERVICE-FAILURE line for cause)`, { service: eagerNames[i], kind: "eager-phase", error: r.reason?.message });
    });
    const wallMs = Math.round(performance.now() - wallStart);
    log.info(`boot-timing: eager-start phase complete in ${wallMs}ms wall (${eagerNames.length} services)`, { phase: "eager-start", wallMs, count: eagerNames.length, services: eagerNames });
    this.#initialized = true;
    bootMark("session-services-critical-ready");
  }

  // Phase 2 (post-socket): everything not eager still needs its background
  // work (VoIP registration, contact/mail sync loops, catalog refresh) to
  // actually start even though nothing on the render path calls
  // getService() on it directly. Staggered through the same lazy loader
  // (single-flight, timeout-guarded) instead of a separate serial-with-
  // breather phase -- if an RPC concurrently requests the same service, it
  // joins this exact in-flight load rather than double-initializing.
  async startDeferred() {
    if (this.#deferredStarted) return;
    this.#deferredStarted = true;
    // The greeter (uid 961, a system account below the real-user 1000+
    // range) runs this exact same session runtime just to show a login
    // form, then tears itself down the moment credentials are accepted --
    // it has no business initializing Bluetooth, WhatsApp, Chat, Media,
    // Calendar, AppCenter catalog sync, etc. Confirmed live 2026-09-02 via
    // a genuinely clean cold-boot login (no lingering old session at all)
    // that ~4.2s of the credential-submit-to-new-session-start gap was this
    // exact greeter instance's own deferred-service pipeline running to
    // completion in the background, which also held its own session scope
    // open (delaying PAM/logind from closing it) the whole time. A
    // person's session and the live one are unaffected -- this only skips it
    // for the other system accounts, matching the existing per-service pattern
    // already used by WakeActivationService for the same distinction
    // ("disabled for non-desktop session"). If some future greeter feature
    // genuinely needs a specific deferred service (e.g. a login-screen
    // network picker), promote just that one to `eager` rather than
    // reverting this -- eager services already run for every session,
    // greeter included, and are the actual boot-critical few.
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    if (!this.#owner()) {
      log.info("boot-timing: skipping deferred-service phase for non-desktop (system-account) session", { uid });
      bootMark("session-services-deferred-ready");
      return;
    }
    const lazyNames = [...this.#registrations.entries()].filter(([n, r]) => (!r.config?.eager || !this.#services.has(n)) && !r.config?.onDemand).map(([n]) => n); // with an eager one that did not start
    if (lazyNames.length === 0) { this.#deferredDone = true; bootMark("session-services-deferred-ready"); return; }
    bootMark("session-services-deferred-start");
    for (const name of lazyNames) {
      // MUST await, not fire-and-forget -- kicking these off concurrently
      // (even a fixed stagger between *starts*, not completions) recreates
      // exactly the shared-subsystem contention (D-Bus, spawn, disk) that
      // caused the NetworkService/UserAccountService spike when the eager
      // phase went fully parallel. Deferred services get NO such protection
      // from the timeout-guarded #load() alone -- serialization here is
      // the only thing standing between "one slow service" and "the whole
      // process, panel included, stalls while several contend at once."
      const t0 = performance.now();
      await this.#get(name, this.#waits.desktopMs).catch(err => err?.code === "SERVICE_STARTING" ? null : log.error(`SERVICE-FAILURE: ${name} failed during deferred-start (see prior SERVICE-FAILURE line for cause)`, { service: name, kind: "deferred-phase", error: err?.message }));
      const tookMs = performance.now() - t0;
      // Give the loop a breather proportional to how long that one just
      // took, so a burst of synchronous work (SQLite, contact ingest)
      // doesn't run back-to-back with the next service's own burst.
      await new Promise(r => setTimeout(r, Math.min(1500, Math.max(DEFERRED_PREWARM_STAGGER_MS, tookMs * 0.2))));
    }
    this.#deferredDone = true;
    bootMark("session-services-deferred-ready");
    // Broadcast (not just fireLocal) -- clients that read a lazily-loaded
    // service's state at construction time (e.g. AgentTriggerOverlay's
    // wakeword/avatar settings) may have raced its initialize() and gotten
    // a stale/default read; they refresh once this reaches them.
    this.#appServer?.eventManager?.emit?.("ALL_SERVICES_READY", {});
  }

  // Cheap, sync existence check -- does NOT trigger a load. For tests/
  // tooling that need to confirm a service is registered without paying
  // its initialize() cost (e.g. verifying auto-discovery found it).
  hasService(name) { return this.#registrations.has(name); }

  getRpcMethod(name) {
    if (this.#closed) throw protocolError("SERVICE_CLOSED","Runtime is closed");
    const method = this.#rpcMethods.get(name);
    if (!method) throw protocolError("METHOD_NOT_FOUND", `RPC method is unavailable: ${name}`);
    return method;
  }

  listRpcMethods() { return [...this.#rpcMethods.keys()].sort(); }

  async destroy() {
    this.#closed = true;
    // Parallel, not sequential-by-reverse-load-order: destroy() has no
    // equivalent to init's shared-subsystem contention problem (most
    // destroy() calls are cheap -- socket.close(), db.close() -- not
    // competing for D-Bus/spawn/disk the way cold-start init does), and by
    // this point the whole process is exiting regardless, so a service
    // whose destroy() throws because a dependency already tore itself down
    // concurrently is just logged and ignored, not a correctness problem.
    // Running all ~40 services' teardown sequentially was real, measured
    // cost (multiple seconds even with nothing hung) for no actual benefit
    // once the ordering-safety argument doesn't hold at shutdown the way it
    // does at startup.
    //
    // Each destroy() is still timeout-guarded, not just try/caught: a
    // service whose destroy() returns a promise that never settles (a
    // socket that never closes, an external process -- confirmed live
    // 2026-09-02 as a baresip/VoipService control process and an orphaned
    // dbus-daemon python3 process -- that never acknowledges disconnect)
    // used to hang the entire teardown forever, since try/catch only
    // catches a synchronous throw or rejection, never a promise that just
    // never resolves. That meant main.js's SIGTERM handler's process.exit(0)
    // never ran, and systemd waited the full stop-sigterm timeout (15s)
    // before SIGKILLing the process on every single logout -- the dominant
    // cost of a ~15s stall blocking the NEXT login from starting (systemd
    // won't start a fresh user-session-server@1000.service instance until
    // the old one fully stops). 2s per service is generous for real cleanup
    // (socket close, flush) while bounding the worst case for a stuck one;
    // in parallel that's now also the bound on the WHOLE teardown's worst
    // case, not sum(N services' worst cases).
    await Promise.all([...this.#loadOrder].map(async name => {
      try {
        await withTimeout(
          Promise.resolve(this.#services.get(name)?.instance?.destroy?.()),
          2000,
          () => protocolError("SERVICE_TIMEOUT", `Service ${name} did not stop within 2000ms`),
        );
      } catch (err) {
        logServiceFailure(name, "destroy", err);
      }
    }));
    this.#initialized = false;
  }
}

async function disposeFailedInstance(instance,name) {
  try { await withTimeout(Promise.resolve(instance?.destroy?.()),2000,()=>protocolError("SERVICE_TIMEOUT",`Service ${name} did not stop within 2000ms`)); }
  catch(error) {logServiceFailure(name,"failed-instance-destroy",error);}
}

function withTimeout(promise, ms, expired) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(expired()), ms);
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}
