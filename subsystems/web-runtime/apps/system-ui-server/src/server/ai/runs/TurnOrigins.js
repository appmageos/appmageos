// TurnOrigins -- which device channel started which Assistant turn.
//
// A turn started from a device channel keeps the channel's id as its origin while it waits in the
// queue, runs, waits on an approval, and for the sub-agents it starts. When that channel's access
// is taken away, exactly those turns end (AIAgentService.stopTurnsFrom). A turn with no origin was
// started at the computer, or by the computer itself, and is never one of them.

const MAX_ENDED = 1000;

export const TURN_ENDED = Object.freeze({ type: "cancelled", reason: "access-ended" });

export class TurnOrigins {
  constructor() {
    this.ended = new Set();
    this.devices = new Map(); // origin -> device id
    this.running = new Map(); // threadId -> { origin, controller }
    this.children = new Map(); // parent threadId -> origin its sub-agents last worked for
  }

  /** The device a channel belongs to: a later answer goes to the device, on whatever channel it has then. */
  belongsTo(origin, deviceId) {
    this.devices.delete(origin);
    this.devices.set(origin, String(deviceId));
    while (this.devices.size > MAX_ENDED) this.devices.delete(this.devices.keys().next().value);
  }

  deviceOf(origin) { return (origin && this.devices.get(origin)) || null; }

  isEnded(origin) { return Boolean(origin) && this.ended.has(origin); }

  /** Nothing starts for these any more, also what is still on its way. */
  end(origins) {
    for (const origin of origins) this.ended.add(origin);
    while (this.ended.size > MAX_ENDED) this.ended.delete(this.ended.values().next().value);
  }

  of(threadId) { return this.running.get(threadId)?.origin || null; }

  /** A turn starts; returns what ends it. */
  enter(threadId, origin, controller) {
    const entry = { origin, controller };
    this.running.set(threadId, entry);
    return () => { if (this.running.get(threadId) === entry) this.running.delete(threadId); };
  }

  /** A sub-agent starts working for whoever started its parent's turn; returns that origin. */
  startChild(parentThreadId) {
    const origin = this.of(parentThreadId);
    if (origin) this.children.set(parentThreadId, origin);
    else this.children.delete(parentThreadId);
    return origin;
  }
}
