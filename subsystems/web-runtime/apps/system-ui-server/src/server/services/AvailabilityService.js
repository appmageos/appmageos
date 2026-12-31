// The one availability resolver's session side (First-Run spec §5a). The resolver itself
// is helpers/availability.js; this service feeds it the live operational state (Root1 leaves and
// the connectivity signal, through PlatformCapabilityService) and tells clients when the answer
// changes: one "availability-changed" event, on the session socket and the in-process bus, with
// { generation, media, unavailable: [{ id, reason, words, action }] }.
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { available, availabilitySummary, setAvailabilitySource, AVAILABILITY_EVENT } from "../helpers/availability.js";
import { CONNECTIVITY_EVENT, LEAVES_CHANGED_EVENT } from "./PlatformCapabilityService.js";

const fingerprint = (summary) => JSON.stringify([summary.media, summary.unavailable.map((a) => [a.id, a.reason, a.words, a.action?.kind || null, a.action?.panel || null])]);

export default class AvailabilityService extends BaseService {
  async initialize() {
    this.generation = 0;
    this.lastFingerprint = null;
    this.summary = null;
    setAvailabilitySource({
      connectivity: async () => (await this.platform())?.getConnectivity?.() || null,
      state: async () => (await this.platform())?.getState?.() || null,
    });
    const local = this.appServer?.getEventManager?.()?.local;
    if (local?.on) {
      this._onChange = () => { this.recompute().catch((error) => this.log.warn("availability.recompute.failed", { error: error?.message })); };
      for (const event of [CONNECTIVITY_EVENT, LEAVES_CHANGED_EVENT]) local.on(event, this._onChange);
    }
  }

  async platform() {
    try { return await this.appServer?.getService?.("PlatformCapabilityService"); } catch { return null; }
  }

  /** One id or a list: { id, available, reason, words, action } (a list answers its first refusal). */
  check(id) { return available(id); }

  /** Several ids at once: { answers: { [id]: answer } } (Settings asks for what one page shows). */
  async checkMany(ids = []) {
    const answers = {};
    for (const id of [...new Set(ids)].slice(0, 200)) answers[id] = await available(id);
    return { answers };
  }

  /** What is off here now, with a generation that changes when the answer does. */
  async list() {
    if (!this.summary) await this.recompute({ emit: false });
    return this.summary;
  }

  /** Recompute; emit "availability-changed" when the answer differs from the last one. */
  async recompute({ emit = true } = {}) {
    const next = await availabilitySummary();
    const print = fingerprint(next);
    if (print === this.lastFingerprint && this.summary) return this.summary;
    this.lastFingerprint = print;
    this.generation += 1;
    this.summary = { generation: this.generation, ...next };
    if (emit) {
      const events = this.appServer?.eventManager;
      // events: availability-changed
      if (typeof events?.emit === "function") events.emit(AVAILABILITY_EVENT, this.summary);
      // events: availability-changed
      else this.appServer?.io?.emit?.(AVAILABILITY_EVENT, this.summary);
    }
    return this.summary;
  }

  async destroy() {
    const local = this.appServer?.getEventManager?.()?.local;
    if (this._onChange) for (const event of [CONNECTIVITY_EVENT, LEAVES_CHANGED_EVENT]) local?.off?.(event, this._onChange);
    this._onChange = null;
    setAvailabilitySource(null);
  }
}
