// Every D-Bus connection of the session server is opened here (tests/system-bus-connections.test.js fails on another
// place). A connection without an "error" listener ends the whole server when the bus goes away, and one that nobody
// opens again stays silent for ever: openBus() always listens, holdBus() also connects again.
//
// The first choice is the one shared connection to the system bus.
//
// Every open connection counts against the account's allowance on the bus (dbus-broker: 4,096 for the whole account,
// shared with the compositor and everything else the person runs). Opening one per call and leaving it open used that
// up in about 17 hours (test laptop, 2026-12-17: 4,077 connections held by this process). The bus then refused new calls and
// cut off the compositor. So a service that asks the system bus something goes through systemInterface() here.
// A signal is watched over the same connection with watchSystemSignal(), which also survives a lost bus.
// A service that exports an object or watches many signals for its whole life holds a connection of its own with
// holdBus(); the session bus is always held or opened that way.
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import dbus from "./dbus.js";

/** The usual D-Bus reply time (libdbus, sd-bus). The library itself waits for ever. */
export const DEFAULT_CALL_TIMEOUT_MS = 25_000;

const log = Logger.getLogger("os-core", "SystemBus");
let shared = null; // { bus, open, lost, waiting: reject functions of the calls in flight, onLost: signal watchers to tell }

const noReply = (what) => new dbus.DBusError("org.freedesktop.DBus.Error.NoReply", `${what} did not answer in time`);
const disconnected = (error) => new dbus.DBusError("org.freedesktop.DBus.Error.Disconnected", `the system bus connection ended${error?.message ? `: ${error.message}` : ""}`);

/** Closes a connection, also one whose socket is still being opened (the library's disconnect() does nothing then). */
export function closeBus(bus) {
  const connection = bus?._connection;
  try { bus?.disconnect?.(); } catch { /* already gone */ }
  if (connection && !connection.stream) connection.once?.("connect", () => connection.end?.());
}

/** Opens the system bus. */
export const systemBus = () => dbus.systemBus();

/** Opens the person's session bus, at `address` or where the session has it. */
export function sessionBus(address = null) {
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
  return dbus.sessionBus({ busAddress: address || process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus` });
}

/**
 * Before every open. The library listens to its socket only two promise steps after it made it, and an absent bus is
 * reported before that when the open comes straight from a timer or an event: an uncaught error, which ends the
 * server. After an `await` the promise steps come first (measured with Bun 1.4.5, 2026-12-23).
 */
const beforeOpening = () => Promise.resolve();

/**
 * Opens a connection with `open` (systemBus, sessionBus, a test's) and listens for its end: `onLost(error)` runs once,
 * after the connection is closed. For a caller that opens again at its next use; others take holdBus().
 */
export async function openBus(open, onLost = null) {
  await beforeOpening();
  return listen(open(), onLost);
}

function listen(bus, onLost) {
  let lost = false;
  const end = (error) => {
    if (lost) return;
    lost = true;
    closeBus(bus);
    onLost?.(error);
  };
  bus.on?.("error", (error) => {
    // An error reply to a match rule also arrives here; the connection itself is fine then.
    if (error instanceof dbus.DBusError || (bus._connection && usable(bus))) return;
    end(error);
  });
  bus._connection?.on?.("end", () => end(new Error("closed by the bus")));
  return bus;
}

/**
 * Holds a connection for a service's whole life. `setup(bus)` runs on every new connection (export objects, add match
 * rules, read the current state: signals sent in between are gone). When the bus is lost or `setup` fails, `onLost()`
 * runs and it connects again after `retryMs`, doubling up to `maxRetryMs`.
 * `ready` settles after the first attempt, true when it worked. `close()` ends it for good.
 */
export function holdBus(open, setup, { name = "bus", onLost = null, retryMs = 1_000, maxRetryMs = 60_000 } = {}) {
  let closed = false, timer = null, delay = retryMs, current = null;
  async function connect() {
    let failed = false, ended;
    const end = new Promise((_resolve, reject) => { ended = reject; });
    end.catch(() => {}); // it may be lost long after setup
    const fail = (error) => {
      if (failed || closed) return;
      failed = true;
      closeBus(current);
      current = null;
      log.warn("bus.lost", { name, error: error?.message });
      try { onLost?.(); } catch (problem) { log.warn("bus.lost-handler-failed", { name, error: problem?.message }); }
      timer = setTimeout(() => { timer = null; void connect(); }, delay);
      timer.unref?.();
      delay = Math.min(delay * 2, maxRetryMs);
    };
    try {
      const bus = await openBus(open, (error) => { fail(error); ended(disconnected(error)); });
      if (closed) { closeBus(bus); return false; }
      current = bus;
      // The library never settles a call whose connection ended.
      await Promise.race([setup(current), end]);
      if (!failed) delay = retryMs;
    } catch (error) {
      fail(error);
    }
    return !failed && !closed;
  }
  return {
    ready: connect(),
    close() {
      closed = true;
      clearTimeout(timer);
      closeBus(current);
      current = null;
    },
  };
}

function drop(entry, error) {
  if (entry.lost) return;
  entry.lost = true;
  if (shared === entry) shared = null;
  closeBus(entry.bus);
  for (const reject of entry.waiting) reject(disconnected(error));
  entry.waiting.clear();
  for (const tell of entry.onLost) tell();
  entry.onLost.clear();
}

/** The connection can still carry calls. A bus without the library's internals (a test double) counts as usable. */
function usable(bus) {
  const connection = bus._connection;
  return !connection || (connection.state === "connected" && Boolean(connection.stream?.writable));
}

async function connection() {
  if (shared && shared.open === dbus.systemBus) return shared;
  await beforeOpening(); // another caller may have opened it meanwhile
  // A swapped library (tests) must not answer from the previous one's connection.
  const open = dbus.systemBus;
  if (shared && shared.open === open) return shared;
  if (shared) drop(shared);
  const entry = { bus: null, open, lost: false, waiting: new Set(), onLost: new Set() };
  entry.bus = listen(open(), (error) => {
    if (!entry.lost) log.warn("system-bus.lost", { error: error?.message });
    drop(entry, error);
  });
  // Waiting for nothing, the open connection must not keep a command-line tool running; a call's timer does.
  entry.bus._connection?.once?.("connect", () => entry.bus._connection.stream?.unref?.());
  shared = entry;
  return entry;
}

/** `promise`, or an error when the bus goes away or does not answer in time (the library would never settle it). */
async function settled(entry, promise, what, timeoutMs) {
  let timer;
  let stop;
  try {
    return await new Promise((resolve, reject) => {
      stop = reject;
      promise.then(resolve, reject); // first, so that the library's own rejection always has a handler
      if (entry.lost) { reject(disconnected()); return; }
      entry.waiting.add(stop);
      timer = setTimeout(() => reject(noReply(what)), timeoutMs);
    });
  } catch (error) {
    // Never greeted by the bus: the connection was not made, so the next call must open a new one.
    if (!usable(entry.bus)) drop(entry, error);
    throw error;
  } finally {
    clearTimeout(timer);
    entry.waiting.delete(stop);
  }
}

/**
 * One interface of a system bus object, over the shared connection. Its methods reject when the bus goes away or
 * `timeoutMs` passes; the next systemInterface() call connects again. Ask for the interface per use instead of
 * keeping it: a kept one stays tied to the connection it came from.
 */
export async function systemInterface(service, objectPath, interfaceName, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS } = {}) {
  const entry = await connection();
  const object = await settled(entry, entry.bus.getProxyObject(service, objectPath), service, timeoutMs);
  const iface = object.getInterface(interfaceName);
  return new Proxy(iface, {
    get(target, key) {
      const member = target[key];
      if (typeof member !== "function") return member;
      return (...args) => {
        const result = member.apply(target, args);
        return typeof result?.then === "function" ? settled(entry, result, `${interfaceName}.${String(key)}`, timeoutMs) : result;
      };
    },
  });
}

/**
 * Calls `listener(...args)` for every `signal` of a system bus object, over the shared connection, until the returned
 * function is called. A lost bus or an absent service is tried again after `retryMs`, doubling up to `maxRetryMs`.
 * Signals sent in between are gone: `onWatching` runs each time the watch is in place, to read the current state.
 */
export function watchSystemSignal(service, objectPath, interfaceName, signal, listener, { onWatching = null, retryMs = 1_000, maxRetryMs = 60_000 } = {}) {
  let stopped = false, timer = null, delay = retryMs, release = null;
  const again = () => {
    release = null;
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = null; void watch(); }, delay);
    timer.unref?.();
    delay = Math.min(delay * 2, maxRetryMs);
  };
  async function watch() {
    let entry;
    try {
      entry = await connection();
      const object = await settled(entry, entry.bus.getProxyObject(service, objectPath), service, DEFAULT_CALL_TIMEOUT_MS);
      if (stopped) return;
      if (entry.lost) throw disconnected();
      const iface = object.getInterface(interfaceName);
      iface.on(signal, listener);
      entry.onLost.add(again);
      release = () => { entry.onLost.delete(again); iface.removeListener(signal, listener); };
      delay = retryMs;
    } catch (error) {
      log.debug("system-bus.watch-failed", { service, signal, error: error?.message });
      again();
      return;
    }
    onWatching?.();
  }
  void watch();
  return () => { stopped = true; clearTimeout(timer); release?.(); release = null; };
}

/** The session server's Root1 interface, the privileged D-Bus service. */
export const root1Interface = (options) => systemInterface("org.appmage.Root1", "/org/appmage/Root1", "org.appmage.Root1", options);

/** Watches one of Root1's signals (watchSystemSignal). */
export const watchRoot1Signal = (signal, listener, options) => watchSystemSignal("org.appmage.Root1", "/org/appmage/Root1", "org.appmage.Root1", signal, listener, options);
