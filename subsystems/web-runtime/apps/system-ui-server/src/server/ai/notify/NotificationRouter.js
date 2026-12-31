// NotificationRouter -- one router for everything the Assistant needs the person to see
//: approval requests, questions, results and its own messages ("your video is ready").
//
// - Not sent while the person is looking: if the Assistant is open, visible and focused on that
//   conversation (and the screen is not locked), the conversation itself shows it and nothing
//   goes out. When they leave it before answering, delivery starts then (event-driven).
// - Presence picks the first channel: at the desk -> the desktop; away (idle or locked) -> the
//   next channel in the person's order (a phone when one exists), the desktop kept for their
//   return. While the screen is locked, desktop delivery is held (holdWhileLocked) and happens
//   when they unlock, with one "what waited" summary (onReturn). Presence comes from the
//   Assistant windows' reports and the session's lock/idle state (SessionPresenceSource).
// - Started from a phone or browser (`deviceId`): that device comes first, also while the person's
//   session is in use, and the desktop is the next channel. The computer's window being open on the
//   conversation doesn't count as seen for it; coming to that window afterwards does. A device that
//   shows the conversation counts as looking at it, whatever the computer's screen does.
// - Leaving the desk (idle or locked) sends on at once what only the desktop has.
// - Escalation: still open after the urgency's delay -> the next channel, and so on.
// - Focus modes and quiet hours: only local channels (the desktop, which holds the toast itself)
//   and no escalation, unless the item is urgent and urgent items may break through.
// - Trust: a sensitive approval goes only to trusted channels (authenticated devices).
// - Sent somewhere on request ("send this to my phone"): an item that names its `channels` goes
//   to those, in that order, even while the person looks at the conversation, and is not
//   withdrawn when they look at it (ConnectedDevicesRpc.send). Trust and focus rules still apply.
// - One item, many channels: the first answer wins (`close` returns true once) and the item is
//   withdrawn from every channel it reached.
//
// Channels implement { id, trusted, local, available?(presence), deliver(item), withdraw(item,
// outcome) }. A deliver that answers false reached nobody: the next channel gets the item at once. The desktop and device (MageLink phone/browser) channels exist; WhatsApp and calls plug in later.
// Nothing here polls: presence changes and timers drive it, and routing an item is a few map
// operations, so a turn that routes nothing pays nothing.

export const NOTIFY_KINDS = Object.freeze(["approval", "question", "result", "message"]);

export const DEFAULT_NOTIFY_SETTINGS = Object.freeze({
  skipWhileViewing: true,
  // After the desktop, the person's phone or browser (MageLink push hints, DeviceChannel).
  channels: Object.freeze({ approval: ["desktop", "device"], question: ["desktop", "device"], result: ["desktop", "device"], message: ["desktop", "device"] }),
  escalateAfterSec: Object.freeze({ normal: 900, urgent: 120 }),
  urgentBreaksThrough: true,
  holdWhileLocked: true,
});

const MAX_OPEN = 200;
const CHANNEL_ID = /^[a-z][a-z0-9-]{0,31}$/u;

/** Settings as stored (any shape) -> a complete, valid settings object. */
export function normalizeNotifySettings(input = {}) {
  const raw = input && typeof input === "object" ? input : {};
  const channels = {};
  for (const kind of NOTIFY_KINDS) {
    const list = Array.isArray(raw.channels?.[kind]) ? raw.channels[kind] : DEFAULT_NOTIFY_SETTINGS.channels[kind];
    channels[kind] = [...new Set(list.map(String).filter((id) => CHANNEL_ID.test(id)))].slice(0, 8);
  }
  const seconds = (value, fallback) => (Number.isFinite(Number(value)) ? Math.max(30, Math.min(24 * 3600, Math.round(Number(value)))) : fallback);
  return {
    skipWhileViewing: raw.skipWhileViewing !== false,
    channels,
    escalateAfterSec: {
      normal: seconds(raw.escalateAfterSec?.normal, DEFAULT_NOTIFY_SETTINGS.escalateAfterSec.normal),
      urgent: seconds(raw.escalateAfterSec?.urgent, DEFAULT_NOTIFY_SETTINGS.escalateAfterSec.urgent),
    },
    urgentBreaksThrough: raw.urgentBreaksThrough !== false,
    holdWhileLocked: raw.holdWhileLocked !== false,
  };
}

/** Where the person is: which conversation each Assistant window or connected device shows, and the lock state. */
export class Presence {
  constructor() {
    this.viewers = new Map(); // viewerId -> { threadId, visible, focused, deviceId } (deviceId: a phone or browser, null: a window here)
    this.locked = false;
    this.idle = false;
    this.listeners = new Set();
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  _changed() { for (const fn of this.listeners) { try { fn(); } catch { /* a listener never breaks presence */ } } }

  report(viewerId, { threadId = null, visible = false, focused = false, deviceId = null } = {}) {
    const id = String(viewerId);
    const next = { threadId: threadId ? String(threadId) : null, visible: Boolean(visible), focused: Boolean(focused), deviceId: deviceId ? String(deviceId) : null };
    const prev = this.viewers.get(id);
    if (prev && prev.threadId === next.threadId && prev.visible === next.visible && prev.focused === next.focused) return false;
    if (!next.threadId || !next.visible) this.viewers.delete(id); else this.viewers.set(id, next);
    if (this.viewers.size > 64) this.viewers.delete(this.viewers.keys().next().value);
    this._changed();
    return true;
  }

  remove(viewerId) { if (this.viewers.delete(String(viewerId))) this._changed(); }

  setLocked(locked) {
    if (this.locked === Boolean(locked)) return;
    this.locked = Boolean(locked);
    this._changed();
  }

  setIdle(idle) {
    if (this.idle === Boolean(idle)) return;
    this.idle = Boolean(idle);
    this._changed();
  }

  /** "locked", "idle" or "active" (at the desk). */
  state() { return this.locked ? "locked" : this.idle ? "idle" : "active"; }

  /** Not at the desk: idle or locked. */
  away() { return this.locked || this.idle; }

  /** An Assistant window of this computer shows it, and the person is at the desk. */
  isViewing(threadId) { return !this.away() && this._shownTo(threadId, (viewer) => !viewer.deviceId); }

  /** A phone or browser shows it: any, or only `deviceId`. */
  isViewingOnDevice(threadId, deviceId = null) { return this._shownTo(threadId, (viewer) => (deviceId ? viewer.deviceId === deviceId : Boolean(viewer.deviceId))); }

  _shownTo(threadId, whose) {
    if (!threadId) return false;
    for (const viewer of this.viewers.values()) if (viewer.threadId === threadId && viewer.visible && viewer.focused && whose(viewer)) return true;
    return false;
  }
}

export class NotificationRouter {
  /**
   * @param {{ channels?: object[], presence?: Presence, settings?: () => (object|Promise<object>),
   *           focusActive?: () => boolean, log?: object, setTimer?: Function, clearTimer?: Function }} options
   */
  constructor({ channels = [], presence = new Presence(), settings = () => DEFAULT_NOTIFY_SETTINGS, focusActive = () => false, onReturn = null, log = null, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.channels = new Map();
    for (const channel of channels) this.addChannel(channel);
    this.presence = presence;
    this.settings = settings;
    this.focusActive = focusActive;
    this.log = log;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onReturn = onReturn;
    this.wasLocked = presence.locked;
    this.wasAway = presence.away();
    this.open = new Map(); // id -> { item, settings, order, delivered: string[], state, timer }
    this.presence.onChange(() => this._presenceChanged());
  }

  addChannel(channel) {
    if (!channel?.id || !CHANNEL_ID.test(channel.id) || typeof channel.deliver !== "function") throw new Error("A notification channel needs an id and deliver(item).");
    this.channels.set(channel.id, channel);
  }

  /**
   * Routes one item: { id, kind, threadId, title, text, urgency: "normal"|"urgent", sensitive, data,
   * deviceId?: the device whose turn it belongs to }.
   * @returns {Promise<{ routed: boolean, state: string, delivered: string[] }>}
   */
  async route(input) {
    const item = this._item(input);
    const existing = this.open.get(item.id);
    if (existing) return this._view(existing);
    const settings = normalizeNotifySettings(await this.settings());
    const viewing = !item.channels && settings.skipWhileViewing && this._looking({ item, settings });
    // A result or message shown in the conversation they are looking at is seen: done.
    if (viewing && (item.kind === "result" || item.kind === "message")) {
      return { id: item.id, kind: item.kind, threadId: item.threadId, routed: false, state: "seen", delivered: [] };
    }
    const entry = { item, settings, delivered: [], state: "pending", timer: null };
    this.open.set(item.id, entry);
    while (this.open.size > MAX_OPEN) this._drop(this.open.keys().next().value);
    if (viewing) {
      entry.state = "in-app"; // the card is on screen; delivery starts if they leave first
      return this._view(entry);
    }
    await this._deliverNext(entry);
    return this._view(entry);
  }

  /** The item was answered or is no longer needed. True only for the first close (first answer
   * wins); the item is withdrawn from every channel it reached. */
  async close(id, outcome = {}) {
    const entry = this.open.get(String(id));
    if (!entry) return false;
    this._drop(entry.item.id);
    await Promise.all(entry.delivered.map(async (channelId) => {
      const channel = this.channels.get(channelId);
      if (typeof channel?.withdraw !== "function") return;
      try { await channel.withdraw(structuredClone(entry.item), outcome); } catch (error) {
        this.log?.warn?.("NotificationRouter: withdraw failed", { channel: channelId, id: entry.item.id, error: error?.message });
      }
    }));
    return true;
  }

  /** The person opened this conversation: its results and messages are seen (withdrawn);
   * approvals and questions stay until answered but stop escalating. */
  async seen(threadId) {
    for (const entry of [...this.open.values()]) {
      if (entry.item.threadId !== threadId) continue;
      if (entry.item.channels && (entry.item.kind === "result" || entry.item.kind === "message")) continue; // sent there on purpose
      if (entry.item.kind === "result" || entry.item.kind === "message") await this.close(entry.item.id, { seen: true });
      else if (entry.timer) { this.clearTimer(entry.timer); entry.timer = null; }
    }
  }

  /** What this conversation still has waiting is withdrawn: its results and messages, or everything (`all`). */
  async forget(threadId, { all = false } = {}) {
    for (const { item } of [...this.open.values()]) {
      if (item.threadId === threadId && (all || item.kind === "result" || item.kind === "message")) await this.close(item.id, { status: "interrupted" });
    }
  }

  list() { return [...this.open.values()].map((entry) => this._view(entry)); }

  _item(input) {
    if (!input?.id || !NOTIFY_KINDS.includes(input.kind)) throw new Error(`A notification needs an id and a kind (${NOTIFY_KINDS.join(", ")}).`);
    return {
      ...input,
      id: String(input.id),
      threadId: input.threadId ? String(input.threadId) : null,
      urgency: input.urgency === "urgent" ? "urgent" : "normal",
      sensitive: Boolean(input.sensitive),
      deviceId: input.deviceId ? String(input.deviceId) : null,
      channels: Array.isArray(input.channels) && input.channels.length
        ? [...new Set(input.channels.map(String).filter((id) => CHANNEL_ID.test(id)))].slice(0, 8) : null,
    };
  }

  _view(entry) {
    return { id: entry.item.id, kind: entry.item.kind, threadId: entry.item.threadId, routed: entry.delivered.length > 0, state: entry.state, delivered: [...entry.delivered] };
  }

  _drop(id) {
    const entry = this.open.get(id);
    if (!entry) return;
    if (entry.timer) this.clearTimer(entry.timer);
    this.open.delete(id);
  }

  /** The device in the person's hand shows this item. An approval it may not answer there still needs the computer. */
  _onDevice({ item }) {
    if (item.kind === "approval" && (item.request?.windowOnly || (item.sensitive && !this.channels.get("device")?.trusted))) return false;
    return this.presence.isViewingOnDevice(item.threadId, item.deviceId);
  }

  /** The person looks at the conversation of this item: on a device, or here when it isn't on its way to a device. */
  _looking(entry) {
    if (this._onDevice(entry)) return true;
    return this.presence.isViewing(entry.item.threadId) && !(entry.item.deviceId && this._order(entry).channels.some((channel) => !channel.local));
  }

  /** The channels this item may use now, in the order presence and the settings give. */
  _order(entry) {
    const { item, settings } = entry;
    const quiet = this.focusActive() && !(item.urgency === "urgent" && settings.urgentBreaksThrough);
    const usable = (item.channels || settings.channels[item.kind])
      .map((id) => this.channels.get(id))
      .filter((channel) => channel
        && !(item.kind === "approval" && item.sensitive && !channel.trusted)
        && !(quiet && !channel.local)
        // A device that already shows it needs no push, also when only the computer may answer it.
        && !(channel.id === "device" && !item.channels && settings.skipWhileViewing && this.presence.isViewingOnDevice(item.threadId, item.deviceId))
        // Asked for by name, or the device that asked: tried even when the last delivery found nobody (a phone may have joined since).
        && (item.channels || (item.deviceId && channel.id === "device") || channel.available?.(this.presence) !== false));
    // Away from the desk, or asked from a device: the first channel that reaches them elsewhere; the desktop keeps it
    // for their return.
    if ((this.presence.away() || item.deviceId) && !item.channels) usable.sort((a, b) => Number(Boolean(a.local)) - Number(Boolean(b.local)));
    return { channels: usable, quiet };
  }

  async _deliverNext(entry) {
    if (!this.open.has(entry.item.id)) return;
    const { channels, quiet } = this._order(entry);
    // Locked: a desktop banner would show on nobody's screen. Hold it for the unlock (it is
    // delivered then); a channel that reaches them elsewhere still goes now.
    const hold = this.presence.locked && entry.settings.holdWhileLocked;
    const next = channels.find((channel) => !entry.delivered.includes(channel.id) && !(hold && channel.local));
    if (hold && channels.some((channel) => channel.local && !entry.delivered.includes(channel.id))) entry.held = true;
    if (!next) {
      if (entry.held) entry.state = entry.delivered.length ? entry.state : "held";
      else if (!entry.delivered.length) entry.state = "no-channel";
      return;
    }
    entry.delivered.push(next.id);
    entry.state = "delivered";
    let reached;
    try { reached = await next.deliver(structuredClone(entry.item)); } catch (error) {
      this.log?.warn?.("NotificationRouter: deliver failed", { channel: next.id, id: entry.item.id, error: error?.message });
    }
    if (reached === false && !entry.timer) return this._deliverNext(entry); // nobody there: no reason to wait
    const more = channels.some((channel) => !entry.delivered.includes(channel.id));
    if (more && !quiet && !entry.timer && this.open.has(entry.item.id)) {
      const delayMs = entry.settings.escalateAfterSec[entry.item.urgency] * 1000;
      entry.timer = this.setTimer(() => {
        entry.timer = null;
        this._deliverNext(entry).catch((error) => this.log?.warn?.("NotificationRouter: escalation failed", { id: entry.item.id, error: error?.message }));
      }, delayMs);
      entry.timer?.unref?.();
    }
  }

  /** Back at the desk: what was held is delivered now, and onReturn gets what waited. */
  async _deliverHeld() {
    const waited = [];
    for (const entry of [...this.open.values()]) {
      if (!entry.held) continue;
      entry.held = false;
      if (entry.state === "held") entry.state = "pending";
      if (entry.timer) { this.clearTimer(entry.timer); entry.timer = null; }
      await this._deliverNext(entry);
      waited.push(this._view(entry));
    }
    if (waited.length && typeof this.onReturn === "function") {
      try { await this.onReturn(waited); } catch (error) { this.log?.warn?.("NotificationRouter: return summary failed", { error: error?.message }); }
    }
    return waited;
  }

  /** The person left the desk: what only the desktop has goes to where they are now, not after the old delay. */
  _sendOn() {
    for (const entry of [...this.open.values()]) {
      if (entry.state !== "delivered" || entry.item.channels || entry.delivered.some((id) => !this.channels.get(id)?.local)) continue;
      if (this._onDevice(entry) || !this._order(entry).channels.some((channel) => !channel.local)) continue;
      if (entry.timer) { this.clearTimer(entry.timer); entry.timer = null; }
      this._deliverNext(entry).catch((error) => this.log?.warn?.("NotificationRouter: sending on failed", { id: entry.item.id, error: error?.message }));
    }
  }

  _presenceChanged() {
    const unlocked = this.wasLocked && !this.presence.locked;
    this.wasLocked = this.presence.locked;
    if (unlocked) this._deliverHeld().catch((error) => this.log?.warn?.("NotificationRouter: delivery after unlock failed", { error: error?.message }));
    const left = !this.wasAway && this.presence.away();
    this.wasAway = this.presence.away();
    if (left) this._sendOn();
    for (const entry of this.open.values()) {
      if (entry.state !== "in-app" || this._looking(entry)) continue;
      entry.state = "pending";
      this._deliverNext(entry).catch((error) => this.log?.warn?.("NotificationRouter: delivery after leaving failed", { id: entry.item.id, error: error?.message }));
    }
  }
}
