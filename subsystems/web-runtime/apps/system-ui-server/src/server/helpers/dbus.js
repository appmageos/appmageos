// The one place the session server loads its D-Bus library. Every service imports `dbus` from here, never the
// package itself, so the library can be swapped in one line and tests can put a mocked bus behind every D-Bus path.
//
// The library is @jellybrick/dbus-next, the maintained fork of dbus-next: the same API (systemBus,
// sessionBus, Message, Variant, interface.Interface, DBusError), ESM named exports only, and none of the
// abandoned usocket / node-gyp / request / xml2js chain that dbus-next 0.10.2 shipped in the image.
import * as library from "@jellybrick/dbus-next";

/**
 * The fork's Interface constructor defines own `$properties`/`$methods`/`$signals` fields set to undefined (class
 * field semantics), which hide the prototype members `Interface.configureMembers()` installs: an exported agent
 * then has no methods on the bus, and BlueZ/iwd would get "unknown method" for every pairing or passphrase request
 * (found by tests/dbus-library-contract.test.js against a real dbus-daemon, 0.11.4). Dropping the empty own fields
 * lets the configured prototype members show through; decorator-defined members are untouched.
 */
class Interface extends library.interface.Interface {
  constructor(name) {
    super(name);
    for (const key of ["$properties", "$methods", "$signals"]) {
      if (Object.prototype.hasOwnProperty.call(this, key) && this[key] === undefined) delete this[key];
    }
  }
}

const base = Object.freeze({ ...library, interface: Object.freeze({ ...library.interface, Interface }) });
let active = base;

/** Reads every member from the active library, so `dbus.Variant`, `dbus.systemBus()` etc. follow a test swap. */
const dbus = new Proxy(Object.create(null), {
  get: (_target, key) => active[key],
  has: (_target, key) => key in active,
});

export default dbus;

/** Tests only: route every D-Bus call through `fake` (merged over the real library); `null` restores it. */
export function useDbusLibrary(fake) {
  active = fake ? { ...base, ...fake } : base;
}
