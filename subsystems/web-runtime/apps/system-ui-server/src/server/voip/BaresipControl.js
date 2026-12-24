import { closeBus, openBus, sessionBus } from "../helpers/system-bus.js";

const SERVICE = "com.github.Baresip";
const OBJECT_PATH = "/baresip";
const INTERFACE = "com.github.Baresip";

export default class BaresipControl {
  constructor({ busFactory = () => sessionBus() } = {}) {
    this.busFactory = busFactory;
    this.bus = null;
    this.iface = null;
    this.eventHandler = null;
  }

  /** `onLost` runs when the bus goes away after this worked; the caller connects again. */
  async connect(eventHandler, onLost = null) {
    if (this.iface) return;
    // Live-confirmed 2026-08-29: after a cold boot, VoipService's first connect
    // attempt can race baresip's own D-Bus name registration and fail with "The
    // name is not activatable". That alone is expected and retried -- but a stale
    // `this.bus` from that failed attempt was never torn down before the retry
    // reused it, and a long-running process kept failing indefinitely afterward
    // (every 30s, forever) even once baresip was confirmed up and the name
    // confirmed present on the bus -- while a brand-new process connecting fresh
    // with the identical bus address succeeded immediately. Whatever dbus-next
    // leaves behind internally on a failed getProxyObject() call, it's enough to
    // keep poisoning every subsequent attempt on that same bus object. Always
    // start each attempt from a genuinely fresh bus connection.
    if (this.bus) {
      closeBus(this.bus);
      this.bus = null;
    }
    let lost;
    const gone = new Promise((_resolve, reject) => { lost = reject; });
    gone.catch(() => {}); // it may go away long after this
    const bus = this.bus = await openBus(this.busFactory, (error) => {
      lost(new Error(`the session bus connection ended: ${error?.message || "closed"}`));
      if (this.bus !== bus) return;
      const worked = Boolean(this.iface);
      this.iface = this.eventHandler = this.bus = null;
      if (worked) onLost?.();
    });
    try {
      const object = await Promise.race([bus.getProxyObject(SERVICE, OBJECT_PATH), gone]);
      this.iface = object.getInterface(INTERFACE);
    } catch (error) {
      closeBus(bus);
      if (this.bus === bus) this.bus = null;
      throw error;
    }
    this.eventHandler = (eventClass, type, rawPayload) => {
      let payload = rawPayload;
      try { payload = JSON.parse(rawPayload); } catch {}
      eventHandler?.({ eventClass, type, payload });
    };
    this.iface.on("event", this.eventHandler);
  }

  async invoke(command) {
    if (!this.iface) throw new Error("baresip D-Bus control is not connected");
    return this.iface.invoke(command);
  }

  disconnect() {
    if (this.iface && this.eventHandler) this.iface.off("event", this.eventHandler);
    this.iface = null;
    this.eventHandler = null;
    const bus = this.bus;
    this.bus = null;
    closeBus(bus);
  }
}
