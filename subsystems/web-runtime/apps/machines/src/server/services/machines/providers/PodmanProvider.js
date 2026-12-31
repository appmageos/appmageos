import http from "node:http";
import { BaseProvider } from "@appmage/app-sdk/compute";
import { Logger } from "@appmage/app-sdk/server";
import { writeOut } from "../managers/Replaced.js";

/**
 * PodmanProvider — High-Performance Libpod REST Client over Unix Domain Socket
 *
 * Connects directly to rootless `/run/user/<uid>/podman/podman.sock`.
 * Supports Port Mappings, Volume Mounts, Environment Variables, Devices, and Resource Constraints.
 */
/** A container or image that Podman's record knows while its files are gone: the power went before they were written. */
const DAMAGED = /\/overlay\/[0-9a-f]{64}: no such file or directory/u;
/** The scheduler's period in microseconds: a quota of one whole period is one processor. */
const CPU_PERIOD = 100_000;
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
    const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
    this.socketPath = options.socketPath || `${runtime}/podman/podman.sock`;
    this.portReleaseMs = options.portReleaseMs ?? 15_000;
    this.failedStarts = new Map();   // container -> when its last start failed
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
              if (res.statusCode === 500 && DAMAGED.test(msg)) err.code = "INSTANCE_DAMAGED";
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
        startedAt: c.StartedAt,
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

  /** With `size`, SizeRw says how many bytes were written in it since it was made. That takes longer. */
  async getInstance(nameOrId, { size = false } = {}) {
    try { return await this._request("GET", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/json${size ? "?size=true" : ""}`); } catch (error) {
      // Its deletion was cut off: what the engine then misses first differs, but its list still knows it.
      if (error.statusCode === 500 && !error.code && (await this.listInstancesStrict().catch(() => [])).some(({ name, id, state }) => state === "removing" && [name, id].includes(nameOrId))) error.code = "INSTANCE_DAMAGED";
      throw error;
    }
  }

  /** Where the engine keeps images, and where it puts one together. */
  async imageFolders() {
    const { store = {} } = await this._request("GET", "/v4.0.0/libpod/info");
    return { store: store.graphRoot || null, temporary: store.imageCopyTmpDir || null };
  }

  /** Resolves when all that the engine has made so far is on the disk: containers, images, volumes and its record are on one file system. */
  async writeOut() {
    const { store } = await this.imageFolders();
    if (!store) throw new Error("Podman did not say where it keeps its files");
    await writeOut(store);
  }

  async createInstance(spec, options = {}) {
    // For this computer only, unless opening the port to the network was chosen: without an address the engine takes every one.
    const portmappings = Array.isArray(spec.ports) ? spec.ports.map(p => ({
      host_ip: p.openToNetwork === true ? "0.0.0.0" : "127.0.0.1",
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
      ...(Array.isArray(spec.entrypoint) && spec.entrypoint.length ? { entrypoint: spec.entrypoint } : {}),
      ...(spec.hostname ? { hostname: spec.hostname } : {}),
      terminal: true,
      stdin: true,
      portmappings,
      mounts,
      ...(spec.volumes?.length ? { volumes: spec.volumes } : {}),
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
      payload.resource_limits.cpu = { quota: Math.round(spec.hardware.cpu.cores * CPU_PERIOD), period: CPU_PERIOD };
    }

    this.log.info(`Creating Podman container '${payload.name}' (${payload.image}) with ${portmappings.length} ports, ${mounts.length} mounts`);
    await this.ensureImage(payload.image, options);   // the create call itself never downloads one
    const created = await this._request("POST", "/v4.0.0/libpod/containers/create", payload);
    return created;
  }

  /** A start that fails holds the container's ports a moment longer, so the next one waits for them instead of blaming another program. */
  async startInstance(nameOrId) {
    this.log.info(`Starting Podman container '${nameOrId}'`);
    const failedAt = this.failedStarts.get(nameOrId);
    const patience = failedAt !== undefined && Date.now() - failedAt < 60_000 ? Date.now() + this.portReleaseMs : 0;
    this.failedStarts.delete(nameOrId);
    for (;;) {
      try {
        return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/start`);
      } catch (err) {
        if (err.statusCode === 304) return true;   // it runs already
        if (!/address already in use|port is already allocated/iu.test(err.message)) {
          this.failedStarts.set(nameOrId, Date.now());
          throw err;
        }
        if (Date.now() >= patience) {
          this.log.warn(`'${nameOrId}' was not started, a port is taken`, { error: err.message });
          throw Object.assign(new Error("Another machine or program already uses a port of this machine. Stop that one, then start this machine."), { code: "PORT_IN_USE", statusCode: err.statusCode, cause: err });
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(500, this.portReleaseMs)));
      }
    }
  }

  async stopInstance(nameOrId, force = false) {
    this.log.info(`Stopping Podman container '${nameOrId}'`);
    try {
      // `timeout`, not `t`: Podman's own routes ignore the Docker name and then wait their usual ten seconds.
      return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/stop?timeout=${force ? 1 : 10}`);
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

  /** With its own volumes, unless `keepVolumes`: then another container has them now. This address knows `volumes`; the `v` of Docker's is ignored here. */
  async deleteInstance(nameOrId, { keepVolumes = false } = {}) {
    this.log.info(`Deleting Podman container '${nameOrId}'`);
    return await this._request("DELETE", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}?force=true&volumes=${!keepVolumes}`);
  }

  /** What a container has in it, except its volumes, as an image of that name ("place/name:tag"). Returns the name. Only Docker's format holds a health check. */
  async keepAsImage(nameOrId, image) {
    this.log.info(`Keeping what is in Podman container '${nameOrId}' as an image`);
    const [, repo, tag] = /^(.+):([^:/]+)$/u.exec(image);
    await this._request("POST", `/v4.0.0/libpod/commit?format=docker&container=${encodeURIComponent(nameOrId)}&repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`);
    return image;
  }

  async getVolume(name) { return await this._request("GET", `/v4.0.0/libpod/volumes/${encodeURIComponent(name)}/json`); }

  /** Refused by the engine while a container uses it. */
  async deleteVolume(name) { return await this._request("DELETE", `/v4.0.0/libpod/volumes/${encodeURIComponent(name)}`); }

  /** The names of all containers that use a volume, also stopped ones. */
  async volumeUsers(name) {
    const found = await this._request("GET", `/v4.0.0/libpod/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ volume: [name] }))}`);
    if (!Array.isArray(found)) throw new Error("Podman did not say which containers use the volume");
    return found.map(c => (c.Names?.[0] || "").replace(/^\//, ""));
  }

  /** Bytes in each volume, by name. The engine counts them now, which can take a while. */
  async volumeSizes() {
    const { Volumes } = await this._request("GET", "/v4.0.0/libpod/system/df");
    return new Map((Volumes || []).map(volume => [volume.VolumeName, volume.Size]));
  }

  async renameInstance(nameOrId, newName) {
    this.log.info(`Renaming Podman container '${nameOrId}' to '${newName}'`);
    return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/rename?name=${encodeURIComponent(newName)}`);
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
    const answer = await this._request("POST", `/v4.0.0/libpod/images/pull?reference=${encodeURIComponent(imageRef)}`, null, { signal });
    // The engine answers 200 before it starts and reports a failure as a line of the body.
    const lines = typeof answer === "string" ? answer.split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }) : [answer];
    const failure = lines.find(line => line?.error)?.error;
    if (failure) throw Object.assign(new Error(failure), { code: "IMAGE_PULL_FAILED" });
    // Downloaded means it is on the disk. One image that a power cut left without its files makes the engine's whole list fail.
    await this.writeOut().catch((error) => this.log.warn(`The image '${imageRef}' may not be on the disk yet`, { error: error.message }));
    return lines.at(-1);
  }

  /** Download an image that is not on this computer yet. One that is there is used as it is, also without a network. */
  async ensureImage(imageRef, { signal, onDownload } = {}) {
    try {
      await this._request("GET", `/v4.0.0/libpod/images/${encodeURIComponent(imageRef)}/exists`);
      return;
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }
    onDownload?.();
    try {
      await this.pullImage(imageRef, { signal });
    } catch (error) {
      this.log.warn(`The image '${imageRef}' could not be downloaded`, { error: error.message });
      throw Object.assign(new Error("The image could not be downloaded. Check its name and your internet connection, then try again."), { code: "IMAGE_PULL_FAILED", cause: error });
    }
  }

  /**
   * Delete an image that only Machines made and uses, unless a container was made from it. A copy that was cut off can leave a
   * remnant that is no container any more and still holds the image; only force removes that.
   */
  async deleteOwnImage(name) {
    const { Id: id = null } = await this._request("GET", `/v4.0.0/libpod/images/${encodeURIComponent(name)}/json`).catch((error) => {
      if (error.statusCode === 404 || error.code === "INSTANCE_DAMAGED") return {};
      throw error;
    });
    return await this._deleteUnusedImage(name, (container) => container.Image === name || (id && container.ImageID === id));
  }

  /** By force, which would take containers along: so the engine is asked right before that whether one was made from it. */
  async _deleteUnusedImage(image, uses) {
    const containers = await this._request("GET", "/v4.0.0/libpod/containers/json?all=true");
    if (!Array.isArray(containers)) throw new Error("Podman did not say which containers there are");
    if (containers.some(uses)) return false;
    try { await this._request("DELETE", `/v4.0.0/libpod/images/${encodeURIComponent(image)}?force=true`); } catch (error) { if (error.statusCode !== 404) throw error; }
    return true;
  }

  /**
   * Delete an image with all its names, unless a container was made from it, running or not. Never by force: that takes the
   * containers and what is in them along.
   */
  async deleteImage(id) {
    const inUse = (cause) => Object.assign(new Error("A container was made from this image. Delete the container first."), { code: "IMAGE_IN_USE", cause });
    const { Id: full = id, RepoTags: names } = await this._request("GET", `/v4.0.0/libpod/images/${encodeURIComponent(id)}/json`).catch((error) => {
      if (error.code !== "INSTANCE_DAMAGED") throw error;
      return { Id: id };   // its files are gone since a power cut: the engine can't describe it, but still deletes it
    });
    const containers = await this._request("GET", "/v4.0.0/libpod/containers/json?all=true");
    if ((containers || []).some(container => container.ImageID === full)) throw inUse();
    try {
      for (const name of names?.length ? names : [full]) await this._request("DELETE", `/v4.0.0/libpod/images/${encodeURIComponent(name)}`);
    } catch (error) {
      if (error.statusCode === 409) throw inUse(error);   // one was made in the meantime
      throw error;
    }
  }

  async listImages() {
    const list = () => this._request("GET", "/v4.0.0/libpod/images/json");
    try { return await list(); } catch (error) {
      // One image without its files, from a download or a copy that a power cut ended, and the engine lists none at all.
      if (error.code !== "INSTANCE_DAMAGED" || !await this.dropHalfImages()) throw error;
      return await list();
    }
  }

  /**
   * Deletes the images whose files are not on the disk, and only those that no container was made from. The engine's own repair
   * would remove more than that. Returns how many went. Whoever asks meanwhile waits for the same check: it reads the whole store.
   */
  async dropHalfImages() {
    this._dropping ||= this._dropHalfImages().finally(() => { this._dropping = null; });
    return await this._dropping;
  }

  async _dropHalfImages() {
    const { Images: found } = await this._request("POST", "/v5.0.0/libpod/system/check?quick=true");
    const half = Object.entries(found || {}).filter(([, problems]) => (problems || []).some((problem) => DAMAGED.test(problem))).map(([id]) => id);
    let gone = 0;
    for (const id of half) {   // force also takes a remnant that is no container
      if (!await this._deleteUnusedImage(id, (container) => container.ImageID === id)) continue;
      this.log.warn("An image without its files was deleted", { image: id });
      gone++;
    }
    return gone;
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
    // The engine takes the same shape as at creation. Memory and swap together are twice the memory, as it sets them itself:
    // left alone, the old figure would forbid more memory than it.
    if (memoryBytes) payload.memory = { limit: memoryBytes, swap: memoryBytes * 2 };
    if (cpuCores) payload.cpu = { quota: Math.round(cpuCores * CPU_PERIOD), period: CPU_PERIOD };
    return await this._request("POST", `/v4.0.0/libpod/containers/${encodeURIComponent(nameOrId)}/update`, payload);
  }
}
