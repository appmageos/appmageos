// The machine agent as the mesh's transport (spec §5.2): portal frames go to appmage-meshd's
// control socket, meshd's replies and queued frames go back to the portal. The agent never reads
// or changes a frame; maps and register results are verified by meshd, agent frames by the portal.
//
//   link up      → agent-hello  → mesh-register (+ mesh-status) to the portal
//   portal frame → the frame    → whatever meshd answers (an ack) to the portal
//   every pollMs → agent-poll   → queued frames (mesh-rotate, mesh-leave) and status changes
//   meshd nudge  → agent-poll   → at once: meshd replaces /run/appmage/mesh/nudge when it queues
//                                 a frame; after a leave notice one more poll follows leaveGapMs
//                                 later for the new identity's register (frames are handled one
//                                 by one at the portal, so the notice is given a head start)
import { watch as fsWatch } from "node:fs";
import path from "node:path";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { MeshControlClient } from "./MeshControlClient.js";

export const PORTAL_TO_AGENT = new Set(["mesh-map", "mesh-revoke", "mesh-edge-token", "mesh-call-me-maybe", "mesh-register-result"]);
const MAX_PENDING = 32;
export const MESH_NUDGE_FILE = "/run/appmage/mesh/nudge";
export const AGENT_TO_PORTAL = new Set(["mesh-register", "mesh-map-ack", "mesh-rotate", "mesh-status", "mesh-leave"]);

export class MeshAgentBridge {
  /**
   * @param {object} opts
   * @param {(frame: object) => boolean} opts.send to the portal; false when the link is down
   * @param {MeshControlClient} [opts.control]
   * @param {number} [opts.pollMs]
   */
  constructor({ send, control = new MeshControlClient(), pollMs = 15_000, nudgePath = MESH_NUDGE_FILE, watch = fsWatch, debounceMs = 100, leaveGapMs = 2_000 }) {
    this.send = send;
    this.control = control;
    this.pollMs = pollMs;
    this.nudgePath = nudgePath;
    this.watchFn = watch;
    this.debounceMs = debounceMs;
    this.leaveGapMs = leaveGapMs;
    this.watcher = null;
    this.parentWatcher = null; // meshd's run directory is removed and made again on every restart
    this.rewatch = null; // the scheduled re-arm while that directory is missing
    this.rewatchMs = 0;
    this.soon = null; // the one scheduled extra poll (a nudge or a leave follow-up)
    this.timer = null;
    this.lastStatus = null;
    this.pending = []; // frames meshd handed over while the link was down (a rotate, a leave)
    this.log = Logger.getLogger("os-core", "MeshAgentBridge");
  }

  static handles(frame) {
    return typeof frame?.type === "string" && frame.type.startsWith("mesh-");
  }

  /** The portal acknowledged this computer: register (meshd decides if there is anything to say). */
  async linkUp() {
    this.lastStatus = null;
    this.linkDown();
    this.timer = setInterval(() => this.poll().catch(() => {}), this.pollMs);
    this.timer.unref?.();
    this._watchNudges();
    const held = this.pending.splice(0);
    for (const frame of held) this._forward(frame);
    return this._exchange({ type: "agent-hello" });
  }

  linkDown() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.soon) clearTimeout(this.soon);
    this.soon = null;
    this._closeWatches();
  }

  _closeWatches() {
    this.watcher?.close();
    this.watcher = null;
    this.parentWatcher?.close();
    this.parentWatcher = null;
    if (this.rewatch) clearTimeout(this.rewatch);
    this.rewatch = null;
    this.rewatchMs = 0;
  }

  poll() {
    if (this.timer && !this.watcher) this._watchNudges(); // meshd's run directory may exist now
    return this._exchange({ type: "agent-poll" });
  }

  /**
   * Watch meshd's run directory for the nudge file (it is replaced, so the directory is watched).
   * systemd removes that directory when meshd stops and makes a new one when it starts, and a
   * watch on the removed directory never fires again. So its parent is watched too: when the run
   * directory goes or comes back, the watch is armed again (with backoff while it is missing) and
   * the agent polls once, since meshd may have queued a frame before the new watch existed.
   */
  _watchNudges() {
    if (this.watcher || !this.nudgePath) return;
    const dir = path.dirname(this.nudgePath);
    const name = path.basename(this.nudgePath);
    const dirName = path.basename(dir);
    if (!this.parentWatcher) {
      try {
        this.parentWatcher = this.watchFn(path.dirname(dir), { persistent: false }, (_event, file) => {
          if (file == null || String(file) === dirName) this._rearmSoon();
        });
        this.parentWatcher.on?.("error", () => { this.parentWatcher?.close(); this.parentWatcher = null; });
      } catch {
        this.parentWatcher = null; // the next poll tries again
      }
    }
    try {
      this.watcher = this.watchFn(dir, { persistent: false }, (_event, file) => {
        if (String(file) === name) this._pollSoon(this.debounceMs);
        else if (file == null || String(file) === dirName) this._rearmSoon(); // the directory itself went
      });
      this.watcher.on?.("error", () => { this.watcher?.close(); this.watcher = null; this._rearmSoon(); });
      this.rewatchMs = 0;
    } catch {
      this.watcher = null; // meshd is not running: re-armed by the parent watch or the next poll
      this._rearmSoon();
    }
  }

  /** Drop the directory watch and arm it again shortly; back off (50 ms up to 2 s) while it is missing. */
  _rearmSoon() {
    if (!this.timer || this.rewatch) return;
    this.watcher?.close();
    this.watcher = null;
    this.rewatchMs = Math.min(this.rewatchMs ? this.rewatchMs * 2 : 50, 2_000);
    this.rewatch = setTimeout(() => {
      this.rewatch = null;
      if (!this.timer) return;
      this._watchNudges();
      if (this.watcher) this._pollSoon(this.debounceMs);
    }, this.rewatchMs);
    this.rewatch.unref?.();
  }

  _pollSoon(ms) {
    if (!this.timer || this.soon) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      if (this.timer) this.poll().catch(() => {});
    }, ms);
    this.soon.unref?.();
  }

  /** A mesh frame from the portal. Agent-bound types only; anything else is dropped here. */
  async fromPortal(frame) {
    if (!PORTAL_TO_AGENT.has(frame?.type)) {
      this.log.warn("dropped a mesh frame of a type the portal does not send", { type: String(frame?.type).slice(0, 40) });
      return { ok: false, code: "bad-type" };
    }
    return this._exchange(frame);
  }

  async _exchange(request) {
    const reply = await this.control.request(request);
    if (!reply?.ok) {
      if (reply?.code !== "MESH_OFF") this.log.warn("meshd refused a request", { type: request.type, code: reply?.code });
      return reply;
    }
    const frames = Array.isArray(reply.send) ? reply.send : [];
    for (const frame of frames) this._forward(frame);
    if (frames.some((f) => f?.type === "mesh-leave")) this._pollSoon(this.leaveGapMs);
    return reply;
  }

  _forward(frame) {
    if (!AGENT_TO_PORTAL.has(frame?.type)) {
      this.log.warn("meshd queued a frame type the portal does not take", { type: String(frame?.type).slice(0, 40) });
      return;
    }
    if (frame.type === "mesh-status") {
      // Status rides every poll; the portal hears it when it changes, and once per link.
      const key = JSON.stringify(frame);
      if (key === this.lastStatus) return;
      if (this.send(frame)) this.lastStatus = key;
      return;
    }
    if (this.send(frame)) return;
    // meshd has already handed it over; keep it for the next link (bounded, oldest dropped).
    this.pending.push(frame);
    if (this.pending.length > MAX_PENDING) this.pending.shift();
    this.log.warn("mesh frame held: the portal link is down", { type: frame.type });
  }
}
