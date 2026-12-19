// The preview's master clock (Studio UI spec §6.3). Playing, time is anchored, not accumulated: t = t0 + rate ·
// (now − anchor), and when a master element (the render's mix <audio>) is playing, the clock follows it, re-anchoring
// whenever the two differ by more than `follow` seconds, so sound is never corrected to the picture. Paused, time is
// a number set only by seeks. Framework-free; `now` is injectable for tests.

export class PreviewClock {
  constructor({ now = () => performance.now() / 1000, follow = 0.04 } = {}) {
    this.now = now;
    this.follow = follow;
    this.t0 = 0;
    this.anchor = 0;
    this.rate = 1;
    this.playing = false;
    this.master = null; // { time(): seconds on the timeline, or null when it cannot say }
  }

  /** Current timeline time in seconds. */
  time() {
    if (!this.playing) return this.t0;
    const t = this.t0 + this.rate * (this.now() - this.anchor);
    const m = this.master?.time?.();
    if (typeof m === "number" && Number.isFinite(m) && Math.abs(m - t) > this.follow) { this.set(m); return m; }
    return t;
  }

  set(t) {
    this.t0 = t;
    this.anchor = this.now();
  }

  play() { if (!this.playing) { this.t0 = this.time(); this.anchor = this.now(); this.playing = true; } }

  pause() { if (this.playing) { this.t0 = this.time(); this.playing = false; } }

  setRate(rate) { this.t0 = this.time(); this.anchor = this.now(); this.rate = rate; }
}
