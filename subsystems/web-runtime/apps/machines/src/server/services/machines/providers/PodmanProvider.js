import http from "node:http";
import { BaseProvider } from "@appmage/app-sdk/compute";
import { Logger } from "@appmage/app-sdk/server";

/**
 * PodmanProvider — High-Performance Libpod REST Client over Unix Domain Socket
 *
 * Connects directly to rootless `/run/user/<uid>/podman/podman.sock`.
 * Supports Port Mappings, Volume Mounts, Environment Variables, Devices, and Resource Constraints.
 */
const finite = value => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/** Normalize one libpod stats entry. Network counters come from the per-interface map; an empty map means none. */
export function podmanCounters(stats) {
  let rx = null;
  let tx = null;
  const interfaces = stats?.Network && typeof stats.Network === "object" ? Object.entries(stats.Network) : [];
  for (const [name, counters] of interfaces) {
    if (name === "lo") continue;
    const r = finite(counters?.RxBytes);
    const t = finite(counters?.TxBytes);
    if (r !== null) rx = (rx ?? 0) + r;
    if (t !== null) tx = (tx ?? 0) + t;
  }
  if (!interfaces.length) {
    // Podman 4 reported totals directly; newer releases only the map above.
    rx = finite(stats?.NetInput);
    tx = finite(stats?.NetOutput);
  }
  const used = finite(stats?.MemUsage);
  return {
    cpuTimeNs: finite(stats?.CPUNano),
    clockNs: finite(stats?.SystemNano),
    memoryUsedBytes: used ? used : null,
    memoryLimitBytes: finite(stats?.MemLimit) || null,
    networkRxBytes: rx,
    networkTxBytes: tx
  };
}

/**
 * Decode a libpod logs body. A container without a TTY answers in the multiplexed stream format: frames of an 8-byte
 * header (stream byte, three zero bytes, big-endian length) and that many bytes. A TTY container answers in plain text.
 */
export function decodePodmanLogStream(buffer) {
  const looksFramed = buffer.length >= 8 && buffer[0] <= 2 && buffer[1] === 0 && buffer[2] === 0 && buffer[3] === 0;
  if (!looksFramed) return buffer.toString("utf8");
  const parts = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset + 4);
    const end = Math.min(buffer.length, offset + 8 + size);
    parts.push(buffer.subarray(offset + 8, end));
    offset = end;
  }
  return Buffer.concat(parts).toString("utf8");
}

export class PodmanProvider extends BaseProvider {
  constructor(options = {}) {
    super("podman");
    this.log = Logger.getLogger("machines-podman-provider");
    const uid = process.getuid?.() ?? 1000;
    this.socketPath = options.socketPath || `/run/user/${uid}/podman/podman.sock`;
  }

  /** `options.signal` aborts an in-flight request (used to make image-pull cancellation real). */
  async _request(method, path, body = null, options = {}) {
    return new Promise((resolve, reject) => {
      const requestOptions = {
        socketPath: this.socketPath,
        method,
        path,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "AppMageOS-Machines/1.0"
        }
      };

      const req = http.request(requestOptions, (res) => {
        let raw = "";
        res.on("data", chunk => { raw += chunk; });
        res.on("end", () => {
          try {
            const parsed = raw ? JSON.parse(raw) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed);
            } else {
              const msg = parsed.message || `Podman API Error HTTP ${res.statusCode}: ${raw}`;
              const err = new Error(msg);
              err.statusCode = res.statusCode;
              err.data = parsed;
              reject(err);
            }
          } catch {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(raw);
            } else {
              reject(new Error(`Podman response parse error HTTP ${res.statusCode}: ${raw}`));
            }
          }
        });
      });

      req.on("error", (err) => {
        this.log.debug(`Podman socket request error: ${err.message}`);
        reject(err);
      });

      const signal = options?.signal;
      if (signal) {
        const abort = () => req.destroy(Object.assign(new Error("Request aborted"), { aborted: true }));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }

      if (body) {
        req.write(typeof body === "string" ? body : JSON.stringify(body));
      }
      req.end();
    });
  }

  async isAvailable() {
    try {
      const info = await this._request("GET", "/v4.0.0/libpod/info");
      return Boolean(info?.host);
    } catch {
      return false;
    }
  }

  /** Throws when the engine cannot be listed, so callers can tell "unknown" from "no containers". */
  async listInstancesStrict() {
    const containers = await this._request("GET", "/v4.0.0/libpod/containers/json?all=true");
    return (Array.isArray(containers) ? containers : []).map(c => ({
        id: c.Id,
        names: c.Names,
        name: (c.Names?.[0] || "").replace(/^\//, ""),
        image: c.Image,
        state: c.State,
        status: c.Status,
        created: c.Created,
        labels: c.Labels || {},
        origin: c.Labels?.["appmage.origin"] || (c.Labels?.["io.appmage.managed"] ? "machines" : "developer"),
        ports: c.Ports || []
      }));
  }

  async listInstances() {
    try {
      return await this.listInstancesStrict();
    } catch (err) {
      this.log.warn("Failed to list Podman containers", { error: err.message });
      return [];
    }
  }

  async getInstance(nameOrId) {
    return await this._request("GET", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/json`);
  }

  async createInstance(spec) {
    const portmappings = Array.isArray(spec.ports) ? spec.ports.map(p => ({
      host_port: Number(p.host),
      container_port: Number(p.container),
      protocol: p.protocol || "tcp"
    })) : [];

    const mounts = Array.isArray(spec.mounts) ? spec.mounts.map(m => ({
      Source: m.host,
      Destination: m.container,
      Type: "bind",
      ReadOnly: Boolean(m.readOnly)
    })) : [];

    const devices = Array.isArray(spec.devices) ? spec.devices.map(d => ({
      PathOnHost: d.path,
      PathInContainer: d.containerPath || d.path,
      CgroupPermissions: "rwm"
    })) : [];

    const payload = {
      name: spec.name,
      image: spec.source?.reference || spec.image,
      env: spec.environmentVariables || {},
      command: spec.command ? (Array.isArray(spec.command) ? spec.command : spec.command.split(" ")) : undefined,
      terminal: true,
      stdin: true,
      portmappings,
      mounts,
      devices,
      labels: {
        "io.appmage.managed": "true",
        "io.appmage.environment": spec.environmentId || "",
        "io.appmage.workload": spec.workloadId || "",
        "io.appmage.component": spec.id || "",
        ...(spec.labels || {})
      },
      netns: {
        nsmode: spec.networkMode || "bridge"
      }
    };

    if (spec.lifecyclePolicy?.restartPolicy) {
      payload.restart_policy = spec.lifecyclePolicy.restartPolicy;
    }

    if (spec.hardware?.memory?.sizeBytes) {
      payload.resource_limits = payload.resource_limits || {};
      payload.resource_limits.memory = { limit: spec.hardware.memory.sizeBytes };
    }
    if (spec.hardware?.cpu?.cores) {
      payload.resource_limits = payload.resource_limits || {};
      payload.resource_limits.cpu = { quota: spec.hardware.cpu.cores * 100000 };
    }

    this.log.info(`Creating Podman container '${payload.name}' (${payload.image}) with ${portmappings.length} ports, ${mounts.length} mounts`);
    const created = await this._request("POST", "/v4.0.0/libpod/containers/create", payload);
    return created;
  }

  async startInstance(nameOrId) {
    this.log.info(`Starting Podman container '${nameOrId}'`);
    return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/start`);
  }

  async stopInstance(nameOrId, force = false) {
    this.log.info(`Stopping Podman container '${nameOrId}'`);
    try {
      return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/stop?t=${force ? 1 : 10}`);
    } catch (err) {
      if (err.statusCode === 304) {
        this.log.debug(`Container '${nameOrId}' was already stopped (HTTP 304)`);
        return true;
      }
      throw err;
    }
  }

  async restartInstance(nameOrId) {
    this.log.info(`Restarting Podman container '${nameOrId}'`);
    return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/restart`);
  }

  async pauseInstance(nameOrId) {
    return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/pause`);
  }

  async unpauseInstance(nameOrId) {
    return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/unpause`);
  }

  async deleteInstance(nameOrId) {
    this.log.info(`Deleting Podman container '${nameOrId}'`);
    return await this._request("DELETE", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}?force=true&v=true`);
  }

  /**
   * The engine's own cumulative counters for one container (docs/usage.md, "Metrics"). Missing values are null, never 0.
   * Uses the current `libpod/containers/stats` endpoint: the older per-container `/containers/{name}/stats` answers in the
   * Docker-compatible shape (cpu_stats, memory_stats), which has no CPU/MemUsage fields. Engine failures throw.
   */
  async getMetrics(nameOrId) {
    const body = await this._request("GET", `/v4.0.0/libpod/containers/stats?containers=${encodeURIComponent(nameOrId)}&stream=false`);
    if (body?.Error) throw new Error(typeof body.Error === "string" ? body.Error : (body.Error.message || "Podman refused the stats request"));
    const stats = Array.isArray(body?.Stats) ? body.Stats.find(item => item?.Name === nameOrId || item?.ContainerID === nameOrId) || (body.Stats.length === 1 ? body.Stats[0] : null) : null;
    if (!stats) throw new Error(`Podman returned no stats for '${nameOrId}'`);
    return podmanCounters(stats);
  }

  /** The container's own stdout/stderr, newest `tail` lines (docs/usage.md, "Logs"). Engine failures throw. */
  async getLogs(nameOrId, tail = 100) {
    const lines = Math.max(1, Math.min(1000, Number.parseInt(tail, 10) || 100));
    const path = `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/logs?stdout=true&stderr=true&tail=${lines}`;
    return await new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socketPath, method: "GET", path, headers: { "User-Agent": "AppMageOS-Machines/1.0" } }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size <= 4 * 1024 * 1024) chunks.push(chunk);
        });
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(decodePodmanLogStream(body));
          let message = `Podman API Error HTTP ${res.statusCode}`;
          try { message = JSON.parse(body.toString("utf8"))?.message || message; } catch { /* plain-text error body */ }
          const err = new Error(message);
          err.statusCode = res.statusCode;
          reject(err);
        });
      });
      req.setTimeout(15000, () => req.destroy(new Error("Podman logs request timed out")));
      req.on("error", reject);
      req.end();
    });
  }

  async pullImage(imageRef, { signal } = {}) {
    this.log.info(`Pulling OCI image '${imageRef}'`);
    return await this._request("POST", `/v4.0.0/libpod/images/pull?reference=${encodeURIComponent(imageRef)}`, null, { signal });
  }

  async listImages() {
    return await this._request("GET", "/v4.0.0/libpod/images/json");
  }

  async subscribeEvents(onEvent) {
    const options = {
      socketPath: this.socketPath,
      method: "GET",
      path: "/v4.0.0/libpod/events?stream=true",
      headers: { "Accept": "application/json" }
    };

    const req = http.request(options, (res) => {
      let buffer = "";
      res.on("data", chunk => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop();

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);
            onEvent?.(event);
          } catch {
            // Ignore parse errors
          }
        }
      });
    });

    req.on("error", (err) => {
      this.log.debug(`Podman events stream error: ${err.message}`);
    });

    req.end();
    return () => req.destroy();
  }

  async updateInstanceResources(nameOrId, { cpuCores, memoryBytes }) {
    this.log.info(`Updating Podman container resources for '${nameOrId}'`);
    const payload = {};
    if (memoryBytes) payload.memory = memoryBytes;
    if (cpuCores) payload.cpu_quota = cpuCores * 100000;
    return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/update`, payload);
  }
}
