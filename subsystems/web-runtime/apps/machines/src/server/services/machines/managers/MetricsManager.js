import { Logger } from "@appmage/app-sdk/server";

const NS_PER_SECOND = 1e9;

/**
 * Turn two samples of an engine's cumulative counters into the per-component metrics the app shows
 * (docs/usage.md, "Metrics"). Every field the engine did not give, or that needs a previous sample, is null:
 * never an estimate, a host figure or a default.
 */
export function deriveComponentMetrics(current, previous) {
  const elapsedNs = previous && current.clockNs !== null && previous.clockNs !== null ? current.clockNs - previous.clockNs : null;
  const rate = (now, before, scale) => {
    if (elapsedNs === null || elapsedNs <= 0 || now === null || before === null || before === undefined || now < before) return null;
    return ((now - before) / elapsedNs) * scale;
  };
  const cpu = rate(current.cpuTimeNs, previous?.cpuTimeNs, 100);
  const rx = rate(current.networkRxBytes, previous?.networkRxBytes, NS_PER_SECOND);
  const tx = rate(current.networkTxBytes, previous?.networkTxBytes, NS_PER_SECOND);
  return {
    cpuPercent: cpu === null ? null : Math.round(cpu * 10) / 10,
    memoryUsedBytes: current.memoryUsedBytes ?? null,
    memoryLimitBytes: current.memoryLimitBytes ?? null,
    networkRxBytesPerSecond: rx === null ? null : Math.round(rx),
    networkTxBytesPerSecond: tx === null ? null : Math.round(tx),
    measuring: !previous
  };
}

/**
 * MetricsManager — samples real per-component metrics from the owning engine.
 *
 * `sampleComponent` is what MachinesMetricsRpc.getSnapshot calls each time the Metrics surface asks. The optional
 * subscriber-gated loop reuses it and publishes environment totals of the values that are known.
 */
export class MetricsManager {
  constructor({ stateStore, eventBus, componentManager, clock } = {}) {
    this.stateStore = stateStore;
    this.eventBus = eventBus;
    this.componentManager = componentManager;
    this.log = Logger.getLogger("machines-metrics-manager");
    // Wall clock in nanoseconds, for engines whose counters carry no clock of their own (Incus).
    this.clock = clock || (() => Number(process.hrtime.bigint()));

    this._previous = new Map();
    this._subscriberCount = 0;
    this._timer = null;
    this._sampleIntervalMs = 1000;
  }

  /** Sample one user-scope component the state store knows. Throws for an unknown component. */
  async sampleComponent(componentId) {
    const comp = this.stateStore.getComponent(componentId);
    if (!comp?.intent) {
      const error = new Error(`Component ${componentId} not found`);
      error.code = "NOT_FOUND";
      throw error;
    }
    const sampledAt = new Date().toISOString();
    const health = comp.live?.health || "unknown";
    if (health !== "running") {
      this._previous.delete(componentId);
      return { componentId, health, available: false, reason: "not-running", sampledAt, metrics: null };
    }
    let counters;
    try {
      const provider = this.componentManager._getProvider(comp.intent.runtimeType);
      counters = await provider.getMetrics(comp.intent.runtimeName);
      if (!counters || typeof counters !== "object") throw new Error("The engine returned no metrics");
      if (counters.error) throw new Error(String(counters.error));
    } catch (error) {
      this._previous.delete(componentId);
      return { componentId, health, available: false, reason: "engine-error", error: String(error?.message || error).slice(0, 300), sampledAt, metrics: null };
    }
    const current = { ...counters, clockNs: counters.clockNs ?? this.clock() };
    const metrics = deriveComponentMetrics(current, this._previous.get(componentId));
    this._previous.set(componentId, current);
    // The engine's answer also has the address now; Podman gives none here, so what is known stays.
    const ipv4 = counters.ipv4 === undefined ? comp.live?.ipv4 ?? null : counters.ipv4;
    this.stateStore.updateComponentLive(componentId, { metrics, ipv4 }, "metrics");
    return { componentId, health, available: true, sampledAt, metrics, ipv4 };
  }

  addSubscriber() {
    this._subscriberCount += 1;
    if (this._subscriberCount === 1) {
      this._startSampling();
    }
    return () => {
      this._subscriberCount = Math.max(0, this._subscriberCount - 1);
      if (this._subscriberCount === 0) {
        this._stopSampling();
      }
    };
  }

  _startSampling() {
    if (this._timer) return;
    this.log.debug("Starting telemetry sampling loop (subscribers active)");
    this._timer = setInterval(() => this._sampleTick(), this._sampleIntervalMs);
  }

  _stopSampling() {
    if (!this._timer) return;
    this.log.debug("Stopping telemetry sampling loop (no subscribers)");
    clearInterval(this._timer);
    this._timer = null;
  }

  async _sampleTick() {
    try {
      const running = Array.from(this.stateStore.components.values()).filter(c => c.live.health === "running");
      for (const comp of running) await this.sampleComponent(comp.intent.id);

      // Environment totals add up only values the engines gave; null when none is known.
      for (const env of this.stateStore.environments.values()) {
        let totalMem = null;
        let totalCpu = null;
        for (const w of this.stateStore.listWorkloads(env.intent.id)) {
          for (const c of this.stateStore.listComponents(w.intent.id)) {
            const m = c.live?.metrics;
            if (typeof m?.memoryUsedBytes === "number") totalMem = (totalMem ?? 0) + m.memoryUsedBytes;
            if (typeof m?.cpuPercent === "number") totalCpu = (totalCpu ?? 0) + m.cpuPercent;
          }
        }
        env.live.metrics = {
          memoryUsedBytes: totalMem,
          cpuPercent: totalCpu === null ? null : Math.round(totalCpu * 10) / 10
        };
        this.eventBus.publish("metrics.updated", {
          environmentId: env.intent.id,
          source: "metrics",
          payload: { metrics: env.live.metrics }
        });
      }
    } catch (err) {
      this.log.debug(`Metrics sample tick error: ${err.message}`);
    }
  }

  forget(componentId) {
    this._previous.delete(componentId);
  }

  destroy() {
    this._stopSampling();
    this._previous.clear();
  }
}
