// One-time launch tickets: what an app was opened to do stays here, and the window's address carries
// only a random ticket (client/core/LaunchParameters.js). Held in memory for this session only.
import crypto from "node:crypto";
import { sinceStart } from "../../../../user-session-server/src/runtime-kit/TimeSinceStart.js";

export const LAUNCH_TICKET_TTL_MS = 5 * 60_000;
const MAX_TICKETS = 128;

export class LaunchTickets {
  constructor({ now = sinceStart } = {}) {
    this.now = now;
    this.tickets = new Map();
  }

  issue({ appId, windowInstanceId, intent }) {
    this.#dropExpired();
    if (this.tickets.size >= MAX_TICKETS) this.tickets.delete(this.tickets.keys().next().value);
    const ticket = crypto.randomBytes(32).toString("base64url");
    this.tickets.set(ticket, { appId, windowInstanceId, intent: structuredClone(intent), endsAt: this.now() + LAUNCH_TICKET_TTL_MS });
    return ticket;
  }

  /** The intent, once, for the window it was issued to; null for anything else. */
  redeem({ ticket, windowInstanceId }) {
    this.#dropExpired();
    const entry = this.tickets.get(ticket);
    if (!entry) return null;
    // Spent by the attempt, whoever made it.
    this.tickets.delete(ticket);
    return entry.windowInstanceId === windowInstanceId ? { appId: entry.appId, intent: entry.intent } : null;
  }

  #dropExpired() {
    for (const [ticket, entry] of this.tickets) if (entry.endsAt <= this.now()) this.tickets.delete(ticket);
  }
}
