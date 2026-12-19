// How an open preview follows its live document ("push changes to the preview page so that I
// don't have to refresh and hit apply"). The link's server pushes a "plan" event (server-sent events, <link>/events)
// when a new revision compiled or the newest error changed; the page then fetches plan.json and applies it in place,
// playing or not. Where the stream cannot reach the page (a proxy that buffers it, a browser without EventSource),
// plan.json is polled instead; while the stream is up it is still looked at now and then, as a safety net.
//
// One follower per page. It decides; the page applies (PreviewEngine.swapPlan) and shows (toast, error indicator).
// Framework-free; fetch, EventSource and timers are injected so the decisions are tested without a browser.

/** A plan's identity: a different one means the page shows something else. Same as PreviewEngine.planIdentity. */
export const planIdentity = m => (m ? `${m.planKey}|${m.revision}|${m.range?.from}|${m.range?.to}|${m.tier}` : "");

const sceneSpans = plan => (plan?.scenes ?? []).map((s, i, all) => ({ id: s.id, title: s.title ?? s.id, start: s.start, end: all[i + 1]?.start ?? plan.duration }));

/** What one clip plays, independent of where its scene starts: its fields, its file, its time relative to the scene. */
function clipPrint(c, kind, manifest, start) {
  const file = kind === "overlay" ? manifest.overlays?.[c.clipId]?.url : kind === "audio" ? manifest.audio?.sources?.[c.media] : manifest.media?.[c.media];
  return JSON.stringify({ ...c, kind, file: file ?? null, at: Math.round(((c.at ?? 0) - start) * 1000) / 1000 });
}

/** A scene's content, relative to its own start: a scene that only moved (an earlier one grew) prints the same. */
function scenePrints(manifest) {
  const plan = manifest?.plan;
  const out = new Map();
  if (!plan) return out;
  const clips = [...(plan.layers ?? []).map(l => [l, l.type === "overlay" ? "overlay" : "media"]), ...(plan.audio ?? []).map(a => [a, "audio"])];
  for (const s of sceneSpans(plan)) {
    const inside = clips.filter(([c]) => (c.at ?? 0) < s.end && (c.at ?? 0) + (c.duration ?? 0) > s.start);
    out.set(s.id, { title: s.title, print: `${Math.round((s.end - s.start) * 1000)}|${inside.map(([c, k]) => clipPrint(c, k, manifest, s.start)).sort().join("\n")}` });
  }
  return out;
}

/** The scenes whose content changed between two manifests (new scenes included; removed ones are not shown). */
export function changedScenes(before, after) {
  const a = scenePrints(before), b = scenePrints(after);
  return [...b].filter(([id, s]) => a.get(id)?.print !== s.print).map(([id]) => id);
}

/** The toast after an update: "Updated · s04b", "Updated · s04b, s05", "Updated · 5 scenes", or "Updated". */
export function updateNote(before, after) {
  const ids = changedScenes(before, after);
  if (!ids.length) return "Updated";
  return ids.length > 3 ? `Updated · ${ids.length} scenes` : `Updated · ${ids.join(", ")}`;
}

export class PlanFollower {
  /**
   * @param {object} o
   * @param {string} o.planUrl          plan.json
   * @param {string} [o.eventsUrl]      the link's event stream (omit: polling only)
   * @param {(m: object) => Promise<any>} o.apply   apply a newer plan in place (the page's swap)
   * @param {(error: object|null) => void} o.onError the newest error: shown while set, cleared with null
   * @param {Function} [o.fetch]  @param {Function} [o.EventSource]  @param {object} [o.timers] {setTimeout, clearTimeout}
   */
  constructor({ planUrl, eventsUrl = null, apply, onError = () => {}, fetch = globalThis.fetch?.bind(globalThis), EventSource = globalThis.EventSource,
    timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) }, pollMs = 2000, safetyMs = 20000, helloMs = 6000, log = null }) {
    Object.assign(this, { planUrl, eventsUrl, applyPlan: apply, onError, fetchFn: fetch, ES: EventSource, timers, pollMs, safetyMs, helloMs, log });
    this.loaded = "";
    this.mode = "poll";     // "push" while the event stream delivers, else "poll"
    this.error = null;
    this.seq = 0;           // checks started
    this.seen = 0;          // the newest check whose answer was used (an older answer arriving late is ignored)
    this.checking = null;
    this.again = false;
    this.applying = null;
    this.next = null;       // the newest plan not applied yet
    this.applied = 0;
    this.stopped = false;
  }

  /** Begin following, from the plan the page loaded first. */
  start(manifest) {
    this.loaded = planIdentity(manifest);
    this.current = manifest;
    this.setError(manifest?.error ?? null);
    this.connect();
    this.schedule();
    return this;
  }

  stop() {
    this.stopped = true;
    this.timers.clearTimeout(this.timer);
    this.timers.clearTimeout(this.helloTimer);
    this.source?.close?.();
    this.source = null;
  }

  /** Open the event stream; it counts as up once its first message arrives (a buffering proxy never delivers one). */
  connect() {
    if (!this.eventsUrl || !this.ES || this.stopped) return;
    let es;
    try { es = new this.ES(this.eventsUrl); } catch (err) { this.log?.debug?.("no event stream; polling", { error: err.message }); return; }
    this.source = es;
    const alive = () => {
      this.timers.clearTimeout(this.helloTimer);
      this.helloTimer = this.timers.setTimeout(() => this.lost(es), this.helloMs * 3); // heartbeats stopped
      if (this.mode !== "push") { this.mode = "push"; this.schedule(); }
    };
    this.helloTimer = this.timers.setTimeout(() => this.lost(es), this.helloMs);
    es.addEventListener("plan", e => {
      alive();
      let ev = null;
      try { ev = JSON.parse(e.data); } catch { /* not ours */ }
      if (ev) this.onEvent(ev);
    });
    es.addEventListener("ping", alive);
    // EventSource reconnects by itself (a server restart); polling covers the gap meanwhile
    es.addEventListener("error", () => { if (this.mode === "push") { this.mode = "poll"; this.schedule(); } });
  }

  /** The stream said nothing for too long: poll instead (and try the stream again later). */
  lost(es) {
    if (this.source !== es || this.stopped) return;
    es.close?.();
    this.source = null;
    if (this.mode === "push") this.mode = "poll";
    this.schedule();
    this.timers.setTimeout(() => { if (!this.source && !this.stopped) this.connect(); }, this.safetyMs);
  }

  /** A pushed "plan" event: the error now, and a fetch when the plan differs from the one shown. */
  onEvent(ev) {
    const same = `${ev.planKey}|${ev.revision}` === (this.loaded.split("|").slice(0, 2).join("|"));
    if (!same && ev.planKey) return this.check();
    this.setError(ev.error ?? null);
    return null;
  }

  schedule() {
    if (this.stopped) return;
    this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(async () => { await this.check(); this.schedule(); }, this.mode === "push" ? this.safetyMs : this.pollMs);
  }

  setError(error) {
    const key = error ? JSON.stringify(error) : "";
    if (key === (this.error ? JSON.stringify(this.error) : "")) return;
    this.error = error ?? null;
    this.onError(this.error);
  }

  /** Fetch plan.json and act on it. Checks never overlap; one asked for meanwhile runs right after. */
  async check() {
    if (this.checking) { this.again = true; return this.checking; }
    this.checking = (async () => {
      do {
        this.again = false;
        const id = ++this.seq;
        let body = null;
        try {
          const r = await this.fetchFn(this.planUrl, { cache: "no-store" });
          body = await r.json().catch(() => null);
        } catch { /* the server may be restarting: keep what is shown, try again */ }
        // no answer, or not ours (a proxy's error page): keep what is shown and the error as it is
        if (body && id > this.seen) { this.seen = id; await this.take(body); }
      } while (this.again && !this.stopped);
    })();
    try { return await this.checking; } finally { this.checking = null; }
  }

  /** An answer of plan.json: its error, and its plan when it is not the one shown. */
  async take(body) {
    // a 503 carries only an error (nothing compiled since the server started): the page keeps what it plays
    this.setError(body?.error ?? null);
    if (body?.plan && planIdentity(body) !== this.loaded) {
      this.next = body;
      await this.drain();
    }
  }

  /** Apply the newest plan waiting, one at a time; a newer one arriving meanwhile is applied right after. */
  async drain() {
    if (this.applying) return this.applying;
    this.applying = (async () => {
      while (this.next && !this.stopped) {
        const m = this.next;
        this.next = null;
        if (planIdentity(m) === this.loaded) continue;
        const before = this.current;
        try {
          await this.applyPlan(m, before);
          this.loaded = planIdentity(m);
          this.current = m;
          this.applied++;
        } catch (err) {
          this.log?.warn?.("applying a newer plan failed", { error: err.message });
        }
      }
    })();
    try { return await this.applying; } finally { this.applying = null; }
  }

  state() { return { mode: this.mode, loaded: this.loaded, error: this.error, applied: this.applied, waiting: Boolean(this.next) }; }
}
