import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { BaseProvider } from "./BaseProvider.js";
import { IncusGraphicsConfigurator } from "./IncusGraphicsConfigurator.js";
import { assertAdmission, hostAddressesFrom, ISOLATION_KEYS } from "../network-isolation.js";
import { isOwnContainerImage } from "../own-images.js";
import { Logger } from "../../../../../../user-session-server/src/runtime-kit/index.js";

/**
 * IncusProvider — High-Performance Incus REST Client over Unix Domain Socket
 *
 * Communicates natively with `/var/lib/incus/unix.socket.user` (restricted user project)
 * or `/var/lib/incus/unix.socket` (device/admin scope).
 * Supports Ephemeral CoW Overlays, Sysext Addon attachments, USB passthrough, and ISO boot.
 */
/**
 * Minimal reader for the `remotes:` block of an Incus client config.yml (name -> { addr, protocol }). Remotes are only ever
 * taken from configuration that already exists; this never invents a server URL.
 */
export function parseIncusRemotes(text) {
  const remotes = {};
  let inRemotes = false;
  let current = null;
  for (const line of String(text).split(/\r?\n/u)) {
    if (/^remotes:\s*$/u.test(line)) { inRemotes = true; continue; }
    if (inRemotes && /^\S/u.test(line)) break;
    if (!inRemotes) continue;
    const name = /^ {2}([A-Za-z0-9][A-Za-z0-9._-]*):\s*$/u.exec(line);
    if (name) { current = remotes[name[1]] = {}; continue; }
    const field = /^ {4}(addr|protocol|public):\s*(.*?)\s*$/u.exec(line);
    if (field && current) current[field[1]] = field[2].replace(/^["']|["']$/gu, "");
  }
  return remotes;
}

/**
 * Parse `incus remote list --format csv` (name,url,protocol,auth,public,static,global). Lines that are not remote rows (the
 * client prints a first-run hint) are ignored; only http(s) addresses are accepted, so the local socket is never a pull source.
 */
export function parseIncusRemoteCsv(text) {
  const remotes = {};
  for (const line of String(text).split(/\r?\n/u)) {
    const fields = line.split(",");
    if (fields.length < 3) continue;
    const name = fields[0].replace(/\s*\(current\)\s*$/u, "").trim();
    const addr = fields[1].trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name) || !/^https?:\/\//u.test(addr)) continue;
    remotes[name] = { addr, protocol: fields[2].trim() || "simplestreams" };
  }
  return remotes;
}

/**
 * On every AppMage-made throwaway instance. Incus deletes an ephemeral instance, disk included, whenever it stops: Stop,
 * a shutdown from inside, or a restart of the computer. Only an instance somebody asked to be thrown away carries this key;
 * an ephemeral one without it was made by an old default, and its disk is kept (keepDisk).
 */
export const THROWAWAY_KEY = "user.appmage.throwaway";

/** True when stopping this Incus instance would erase it although nobody asked for that. */
export const wouldLoseDisk = (instance) => instance?.ephemeral === true && instance?.config?.[THROWAWAY_KEY] !== "true";

// What makes a container of our own image AppMageOS: its first program, which does what the start system does on a computer,
// and containers inside it (Boxes). Each one has user IDs of its own, shared with no other container of this kind: somebody who
// got out of one would be nobody in the others. A million of them, because people's Boxes use IDs from 100000 on. An ordinary container
// (not isolated) uses the start of root's whole range and so shares IDs with these: a host for trials has none. Written here and nowhere else.
const OWN_CONTAINER = Object.freeze({ "raw.lxc": "lxc.init.cmd = /usr/lib/appmage/appmage-container-init", "security.nesting": "true", "security.idmap.isolated": "true", "security.idmap.size": "1000000" });

/**
 * The engine's own words for a full disk or a full storage pool, wherever it says them (an answer or the end of an operation),
 * become one sentence a person can act on. Everything else keeps the engine's words.
 */
function engineError(message) {
  if (!/no space left on device|disk quota exceeded/iu.test(message)) return new Error(message);
  return Object.assign(new Error("There is no space left for this. Make the storage for virtual machines larger under Images, or delete something you don't need."), { code: "NO_SPACE", engineMessage: message });
}

/** How the image servers name this computer's processor. */
const IMAGE_ARCHITECTURE = { x64: "x86_64", arm64: "aarch64" }[os.arch()] || os.arch();

const finiteCounter = value => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * The IPv4 address of a running instance, or null. Interfaces have the names the guest gives them (eth0 in a container, enp5s0
 * or "Ethernet" in a VM). One with a host side is the machine's own network; others are made inside it, by Docker for example.
 */
export function incusAddress(state) {
  const found = Object.entries(state?.network || {})
    .filter(([name, iface]) => name !== "lo" && iface?.type !== "loopback")
    .map(([, iface]) => ({ own: Boolean(iface?.host_name), address: iface?.addresses?.find(item => item.family === "inet" && (!item.scope || item.scope === "global"))?.address }))
    .filter(item => item.address);
  return (found.find(item => item.own) || found[0])?.address || null;
}

/** Normalize an Incus instance state document: CPU time, memory and the non-loopback interface byte counters. */
export function incusCounters(state) {
  let rx = null;
  let tx = null;
  for (const [ifname, iface] of Object.entries(state?.network || {})) {
    if (ifname === "lo" || iface?.type === "loopback") continue;
    const r = finiteCounter(iface?.counters?.bytes_received);
    const t = finiteCounter(iface?.counters?.bytes_sent);
    if (r !== null) rx = (rx ?? 0) + r;
    if (t !== null) tx = (tx ?? 0) + t;
  }
  const used = finiteCounter(state?.memory?.usage);
  return {
    cpuTimeNs: finiteCounter(state?.cpu?.usage),
    clockNs: null,
    memoryUsedBytes: used ? used : null,
    memoryLimitBytes: finiteCounter(state?.memory?.total) || null,
    networkRxBytes: rx,
    networkTxBytes: tx,
    ipv4: incusAddress(state)
  };
}

export class IncusProvider extends BaseProvider {
  constructor(options = {}) {
    super("incus");
    this.log = Logger.getLogger("machines-incus-provider");
    this.userSocket = options.userSocket || "/var/lib/incus/unix.socket.user";
    this.adminSocket = options.adminSocket || "/var/lib/incus/unix.socket";
    this.defaultSocket = options.socketPath || this.adminSocket || this.userSocket;
    this.graphicsConfigurator = new IncusGraphicsConfigurator();
    const home = process.env.HOME || os.homedir();
    this.discoverDefaultRemotes = options.discoverDefaultRemotes || (() => this.queryClientDefaultRemotes());
    this._defaultRemotes = null;
    this.runClient = options.runClient || ((args, directory) => execFileAsync("incus", args, {
      env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: directory, INCUS_CONF: directory, LANG: "C" },
      timeout: 8000, maxBuffer: 32 * 1024 * 1024, windowsHide: true
    }));
    this.remoteConfigPaths = options.remoteConfigPaths || [
      ...(process.env.INCUS_CONF ? [path.join(process.env.INCUS_CONF, "config.yml")] : []),
      path.join(home, ".config", "incus", "config.yml")
    ];
  }

  /** Configured remotes from existing client configuration, first definition wins. Never throws for a missing file. */
  async configuredRemotes() {
    const found = {};
    for (const file of this.remoteConfigPaths) {
      try {
        for (const [name, definition] of Object.entries(parseIncusRemotes(await fs.promises.readFile(file, "utf8")))) {
          if (!Object.hasOwn(found, name)) found[name] = definition;
        }
      } catch { /* an absent or unreadable config simply contributes nothing */ }
    }
    return found;
  }

  /**
   * The Incus client ships built-in default remotes that exist in no config file. They are discovered read-only from the
   * installed client with a private, throwaway INCUS_CONF (so the user's configuration is never created or changed), no shell,
   * a short timeout and a small output bound. This reads client metadata only; every runtime effect still uses the daemon API.
   */
  async queryClientDefaultRemotes() {
    if (this._defaultRemotes) return this._defaultRemotes;
    let directory;
    try {
      directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-incus-remotes-"));
      await fs.promises.chmod(directory, 0o700);
      const { stdout } = await execFileAsync("incus", ["remote", "list", "--format", "csv"], {
        env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: directory, INCUS_CONF: directory, LANG: "C" },
        timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true
      });
      this._defaultRemotes = parseIncusRemoteCsv(stdout);
    } catch (error) {
      this.log.debug(`Incus client default remotes unavailable: ${error.message}`);
      this._defaultRemotes = {};
    } finally {
      if (directory) await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
    return this._defaultRemotes;
  }

  /**
   * The download size in bytes of an image that resolveImageSource says must be pulled, or null when it isn't known. Asked with the
   * installed client, like the default remotes above: read-only, throwaway configuration, no shell, a deadline, a bounded answer.
   */
  async remoteImageSize({ server, alias }, { vm }) {
    const [remote] = Object.entries(await this.discoverDefaultRemotes()).find(([, item]) => item.addr === server) || [];
    if (!remote) return null;   // a server from the person's own configuration: its size stays unknown
    let directory;
    try {
      directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "appmage-incus-images-"));
      const { stdout } = await this.runClient(["image", "list", "--format", "json", "--", `${remote}:`, alias], directory);
      const image = JSON.parse(stdout).find(item => item.type === (vm ? "virtual-machine" : "container")
        && item.architecture === IMAGE_ARCHITECTURE && item.aliases?.some(entry => entry.name === alias));
      return Number(image?.size) > 0 ? Number(image.size) : null;
    } catch (error) {
      this.log.debug("The size of an image could not be read", { alias, error: error.message });
      return null;
    } finally {
      if (directory) await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  async getStoragePool(name, socket = this.defaultSocket) {
    return await this._request("GET", `/1.0/storage-pools/${encodeURIComponent(name)}`, null, socket);
  }

  /** { space: { used, total }, inodes } of a pool, in bytes. */
  async getStoragePoolResources(name, socket = this.defaultSocket) {
    return await this._request("GET", `/1.0/storage-pools/${encodeURIComponent(name)}/resources`, null, socket);
  }

  /** Make a pool that lives in a file larger; Incus enlarges the file and the file system in it, while machines run. */
  async growStoragePool(name, size, socket = this.defaultSocket) {
    await this._request("PATCH", `/1.0/storage-pools/${encodeURIComponent(name)}`, { config: { size } }, socket);
  }

  async hasLocalAlias(alias, socket = this.defaultSocket) {
    try {
      await this._request("GET", `/1.0/images/aliases/${encodeURIComponent(alias)}`, null, socket);
      return true;
    } catch (error) {
      if (error?.statusCode === 404 || error?.notFound === true) return false;
      throw error;   // an ambiguous answer is not "absent": never pull on a guess
    }
  }

  /**
   * Decide where an image comes from: a fingerprint or an alias already present locally stays local; otherwise the alias is
   * pulled from the named configured remote (an explicit "remote:" prefix, or source.remote). An unknown remote is refused.
   */
  async resolveImageSource(source, socket = this.defaultSocket) {
    const rawAlias = source.alias || source.reference || "appmageos-dev";
    if (source.fingerprint) return { type: "image", fingerprint: source.fingerprint };
    const prefixed = /^([A-Za-z0-9][A-Za-z0-9._-]*):(.+)$/u.exec(rawAlias);
    const remoteName = prefixed ? prefixed[1] : (source.type === "incus-remote" ? (source.remote || null) : null);
    const alias = prefixed ? prefixed[2] : rawAlias;
    if (remoteName === "local" || !remoteName) return { type: "image", alias };
    if (await this.hasLocalAlias(alias, socket)) return { type: "image", alias };
    let remotes = await this.configuredRemotes();   // explicit user configuration always wins
    if (!Object.hasOwn(remotes, remoteName)) remotes = { ...(await this.discoverDefaultRemotes()), ...remotes };
    const remote = remotes[remoteName];
    if (!remote?.addr || /^unix:/u.test(remote.addr)) {
      throw Object.assign(new Error(`Unknown image remote '${remoteName}' (configured: ${Object.keys(remotes).join(", ") || "none"})`), { code: "UNKNOWN_REMOTE" });
    }
    return { type: "image", mode: "pull", server: remote.addr, protocol: remote.protocol || "simplestreams", alias };
  }

  /** The full fingerprint when SOURCE is a checked container image of AppMageOS on this computer (own-images.js), else null. */
  async ownContainerImage(source, socket = this.defaultSocket) {
    if (source.type !== "image" || source.mode === "pull") return null;
    try {
      const name = source.fingerprint || (await this._request("GET", `/1.0/images/aliases/${encodeURIComponent(source.alias)}`, null, socket))?.target;
      if (!name) return null;
      const image = await this._request("GET", `/1.0/images/${encodeURIComponent(name)}`, null, socket);
      return await isOwnContainerImage(image, this.ownImages) ? image.fingerprint : null;
    } catch (error) {
      if (error?.statusCode === 404) return null;   // creating it says so
      throw error;
    }
  }

  async _request(method, path, body = null, socket = this.defaultSocket) {
    return new Promise((resolve, reject) => {
      const options = {
        socketPath: socket,
        method,
        path,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "AppMageOS-Machines/1.0"
        }
      };

      const req = http.request(options, (res) => {
        let raw = "";
        res.on("data", chunk => { raw += chunk; });
        res.on("end", () => {
          try {
            const parsed = raw ? JSON.parse(raw) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed.metadata !== undefined ? parsed.metadata : parsed);
            } else {
              const errMsg = parsed.error || parsed.message || (typeof parsed === "string" ? parsed : `HTTP ${res.statusCode}`);
              const failure = engineError(`Incus ${method} ${path} error: ${errMsg}`);
              failure.statusCode = res.statusCode;
              failure.notFound = res.statusCode === 404;
              reject(failure);
            }
          } catch (e) {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(raw);
            } else {
              reject(new Error(`Incus response parse error: ${e.message} (Raw: ${raw})`));
            }
          }
        });
      });

      req.on("error", (err) => {
        this.log.debug(`Incus socket request error on ${socket}: ${err.message}`);
        reject(err);
      });

      if (body) {
        req.write(typeof body === "string" ? body : JSON.stringify(body));
      }
      req.end();
    });
  }

  async waitOperation(operationId, timeoutSeconds = 60, socket = this.defaultSocket) {
    const cleanId = operationId.replace(/^\/1\.0\/operations\//, "");
    const res = await this._request("GET", `/1.0/operations/${cleanId}/wait?timeout=${timeoutSeconds}`, null, socket);
    if (res && (res.status === "Failure" || res.err)) {
      throw engineError(res.err || `Incus operation failed with status ${res.status}`);
    }
    if (res?.status === "Cancelled") throw new Error("Incus operation was cancelled");
    // A wait that timed out returns the operation still Running/Pending: that is not success, so a start/stop/delete must
    // not be reported done. The daemon may still finish it; the caller reports it as pending, never as complete.
    if (res?.status && res.status !== "Success") {
      throw Object.assign(new Error(`The Incus operation has not finished after ${timeoutSeconds} seconds (status ${res.status}); the daemon may still be completing it`), { code: "OPERATION_PENDING" });
    }
    return res;
  }

  /**
   * Wait until an Incus operation has authoritatively settled. A wait slice that merely times out while the operation is still
   * Running is NOT settlement: it keeps waiting, up to maxSeconds, then throws OPERATION_PENDING (the daemon may still finish it).
   */
  async waitOperationSettled(operationId, { maxSeconds = 1800, sliceSeconds = 30 } = {}, socket = this.defaultSocket) {
    const cleanId = operationId.replace(/^\/1\.0\/operations\//, "");
    const deadline = Date.now() + maxSeconds * 1000;
    for (;;) {
      const res = await this._request("GET", `/1.0/operations/${cleanId}/wait?timeout=${sliceSeconds}`, null, socket);
      if (res?.status === "Failure" || res?.err) throw engineError(res.err || `Incus operation failed with status ${res.status}`);
      if (res?.status === "Cancelled") throw new Error("Incus operation was cancelled");
      if (res?.status === "Success") return res;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error("The Incus operation has not settled; the daemon may still be completing it"), { code: "OPERATION_PENDING" });
      }
    }
  }

  /** True when the daemon still has a running operation touching this instance. */
  async hasRunningOperation(name, socket = this.defaultSocket) {
    const grouped = await this._request("GET", "/1.0/operations?recursion=1", null, socket);
    const running = Array.isArray(grouped?.running) ? grouped.running : [];
    return running.some(op => (op?.resources?.instances || []).some(ref => ref === `/1.0/instances/${name}`));
  }

  async isDaemonRunning() {
    try {
      await fs.promises.access("/run/incus/seccomp.socket", fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  async isAvailable(socket = this.defaultSocket) {
    try {
      const info = await this._request("GET", "/1.0", null, socket);
      return Boolean(info?.environment?.server);
    } catch {
      return false;
    }
  }

  /** Throws when the daemon cannot be listed, so callers can tell "unknown" from "no instances". */
  async listInstancesStrict(socket = this.defaultSocket) {
    const list = await this._request("GET", "/1.0/instances?recursion=2", null, socket);
    return Array.isArray(list) ? list : [];
  }

  async listInstances(socket = this.defaultSocket) {
    try {
      return await this.listInstancesStrict(socket);
    } catch (err) {
      this.log.warn("Failed to list Incus instances", { error: err.message });
      return [];
    }
  }

  async getInstance(name, socket = this.defaultSocket) {
    return await this._request("GET", `/1.0/instances/${encodeURIComponent(name)}`, null, socket);
  }

  async getInstanceState(name, socket = this.defaultSocket) {
    return await this._request("GET", `/1.0/instances/${encodeURIComponent(name)}/state`, null, socket);
  }

  async createInstance(spec, { socket = this.defaultSocket } = {}) {
    const isVm = spec.runtimeType === "incus-vm" || spec.type === "virtual-machine";
    let config = { ...(spec.config || {}) };
    // What goes past Incus's own checks can give a container the whole computer: it never comes with a request, a record or an image.
    delete config["raw.lxc"];
    if (!isVm) for (const key of Object.keys(config)) if (key.startsWith("raw.") || key === "security.privileged") delete config[key];
    let devices = { ...(spec.devices || {}) };

    // Standard memory and CPU limits
    if (spec.hardware?.memory?.sizeString) {
      config["limits.memory"] = spec.hardware.memory.sizeString;
    }
    if (spec.hardware?.cpu?.cores) {
      config["limits.cpu"] = String(spec.hardware.cpu.cores);
    }

    // Lifecycle Governance
    if (spec.lifecyclePolicy?.autoStart) {
      config["boot.autostart"] = "true";
    }
    if (spec.lifecyclePolicy?.bootDelaySeconds) {
      config["boot.autostart.delay"] = String(spec.lifecyclePolicy.bootDelaySeconds);
    }
    if (spec.lifecyclePolicy?.bootPriority) {
      config["boot.autostart.priority"] = String(spec.lifecyclePolicy.bootPriority);
    }
    if (spec.lifecyclePolicy?.shutdownTimeoutSeconds) {
      config["boot.host_shutdown_timeout"] = String(spec.lifecyclePolicy.shutdownTimeoutSeconds);
    }

    // Disk Size & Pool
    if (spec.hardware?.disk?.sizeString) {
      devices.root = {
        type: "disk",
        pool: spec.hardware.disk.pool || "default",
        path: "/",
        size: spec.hardware.disk.sizeString,
        "boot.priority": "1"
      };
    }

    // ISO Installer Boot Media & Boot Priority
    if (spec.source?.isoPath) {
      devices.install_media = {
        type: "disk",
        source: spec.source.isoPath,
        "boot.priority": String(spec.source.bootPriority || 10)
      };
    }

    // USB Passthrough Devices
    if (Array.isArray(spec.usbDevices)) {
      for (let i = 0; i < spec.usbDevices.length; i++) {
        const u = spec.usbDevices[i];
        if (u.vendorId && u.productId) {
          devices[`usb_${i}`] = {
            type: "usb",
            vendorid: u.vendorId,
            productid: u.productId
          };
        }
      }
    }

    // Shared Host Mounts (virtiofs)
    if (Array.isArray(spec.mounts)) {
      for (let i = 0; i < spec.mounts.length; i++) {
        const m = spec.mounts[i];
        if (m.host && m.container) {
          let hostExists = false;
          try {
            await fs.promises.access(m.host);
            hostExists = true;
          } catch {
            try {
              await fs.promises.mkdir(m.host, { recursive: true });
              hostExists = true;
            } catch (err) {
              this.log.warn(`Mount source path '${m.host}' does not exist on host: ${err.message}. Skipping device.`);
            }
          }
          if (hostExists) {
            devices[`mount_${i}`] = {
              type: "disk",
              source: m.host,
              path: m.container,
              readonly: m.readOnly ? "true" : "false"
            };
          }
        }
      }
    }

    // Ports of this computer that lead to a system container: for this computer only, unless opening them was chosen. The engine
    // can't pass one on to a VM from this computer alone, so a VM has none (ComponentManager refuses it).
    if (!isVm && Array.isArray(spec.ports)) {
      for (let i = 0; i < spec.ports.length; i++) {
        const p = spec.ports[i];
        if (p.host && p.container) {
          const protocol = p.protocol === "udp" ? "udp" : "tcp";
          devices[`proxy_${protocol === "udp" ? "udp_" : ""}${p.host}`] = {
            type: "proxy",
            listen: `${protocol}:${p.openToNetwork === true ? "0.0.0.0" : "127.0.0.1"}:${p.host}`,
            connect: `${protocol}:127.0.0.1:${p.container}`
          };
        }
      }
    }

    // Security & Nested Virtualization
    if (!isVm && spec.security?.nesting === true) config["security.nesting"] = "true";
    // Firmware settings exist for virtual machines only; Incus refuses a container that has them.
    if (isVm && spec.security?.secureboot !== undefined) {
      config["security.secureboot"] = spec.security.secureboot ? "true" : "false";
    }
    if (isVm && spec.security?.tpm) {
      devices.vtpm = { type: "tpm" };
    }

    // Apply graphics configuration if VM
    if (isVm) {
      const isAppMageOS = ["appmageos", "appmageos-dev"].includes(spec.source?.alias) || spec.name?.includes("appmageos");
      const configured = await this.graphicsConfigurator.configureVmGraphics(
        config,
        devices,
        spec.hardware?.gpu || {},
        isAppMageOS
      );
      config = configured.config;
      devices = configured.devices;
      // Incus supplies one SPICE-backed virtio-sound device. Do not append a
      // second raw QEMU audiodev: duplicate SPICE playback/record channels are
      // rejected by QEMU and leave streamd connected without audio packets.
      config["security.secureboot"] = config["security.secureboot"] || "false";
    }

    // Resolve proper Incus source payload
    let sourcePayload;
    if (spec.source?.isoPath || spec.source?.type === "none") {
      sourcePayload = { type: "none" };
    } else if (spec.source?.type === "incus-remote" || spec.source?.type === "image" || spec.source?.type === "local") {
      sourcePayload = await this.resolveImageSource(spec.source, socket);
    } else if (spec.source?.type === "appmage-artifact") {
      const alias = spec.source.alias || spec.source.reference || "appmageos-dev";
      if (!await this.hasLocalAlias(alias, socket)) throw Object.assign(new Error("The AppMageOS image is not on this computer. Choose another system."), { code: "IMAGE_NOT_FOUND" });
      sourcePayload = { type: "image", alias };
    } else if (spec.source?.type === "iso") {
      throw Object.assign(new Error("Choose the installer file (ISO) first."), { code: "ISO_REQUIRED" });
    } else {
      // Never another system than the one that was asked for.
      throw Object.assign(new Error("No image was chosen for this machine."), { code: "IMAGE_REQUIRED" });
    }

    if (spec.ephemeral) config[THROWAWAY_KEY] = "true";
    if (!isVm) {
      const own = await this.ownContainerImage(sourcePayload, socket);
      // By its fingerprint: the name could point to another image a moment later.
      if (own) { sourcePayload = { type: "image", fingerprint: own }; Object.assign(config, OWN_CONTAINER); }
      // It was on the record a moment ago: an ordinary container of it is not what was asked for.
      else if (spec.requireOwnImage) throw Object.assign(new Error("This image of AppMageOS is no longer accepted on this computer."), { code: "IMAGE_REFUSED" });
    }

    const payload = {
      name: spec.name,
      type: isVm ? "virtual-machine" : "container",
      ephemeral: Boolean(spec.ephemeral),
      source: sourcePayload,
      config,
      devices
    };

    this.log.info(`Creating Incus ${payload.type} '${payload.name}' (ephemeral=${payload.ephemeral})`);
    const op = await this._request("POST", "/1.0/instances", payload, socket);
    if (op?.id) {
      await this.waitOperationSettled(op.id, { maxSeconds: 1800 }, socket);
    }
    return await this.getInstance(spec.name, socket);
  }

  /**
   * The last gate before an instance runs (§9.4, G8): an instance bound to an isolated network
   * starts only when the network, its ACL and the instance's effective NICs, read from Incus now,
   * hold the recorded policy exactly. Every start path (the machine agent's job, a Machines
   * component start, a restart) comes through here.
   */
  async _admitIsolated(name, socket) {
    const instance = await this._request("GET", `/1.0/instances/${encodeURIComponent(name)}`, null, socket);
    if (!instance?.config?.[ISOLATION_KEYS.network]) return;
    const incus = {
      getInstance: async () => instance,
      getNetwork: (n) => this.getNetwork(n, socket),
      getNetworkAcl: (n) => this.getNetworkAcl(n, socket),
    };
    await assertAdmission(incus, { instance: name, hostAddresses: hostAddressesFrom(os.networkInterfaces()), current: instance });
  }

  async startInstance(name, socket = this.defaultSocket) {
    await this._admitIsolated(name, socket);
    this.log.info(`Starting Incus instance '${name}'`);
    const op = await this._request("PUT", `/1.0/instances/${encodeURIComponent(name)}/state`, {
      action: "start",
      timeout: 30
    }, socket);
    if (op?.id) {
      await this.waitOperation(op.id, 60, socket);
    }
    return true;
  }

  /**
   * Make an instance that an old default marked ephemeral keep its disk when it stops. Works on a running instance; read
   * back, so true means Incus now keeps it. False: nothing to do (it already keeps its disk, or is a chosen throwaway).
   */
  async keepDisk(name, socket = this.defaultSocket) {
    const failed = (reason) => Object.assign(new Error(`'${name}' could not be set to keep its disk: ${reason}`), { code: "KEEP_DISK_FAILED" });
    if (!wouldLoseDisk(await this.getInstance(name, socket))) return false;
    try {
      const op = await this._request("PATCH", `/1.0/instances/${encodeURIComponent(name)}`, { ephemeral: false }, socket);
      if (op?.id) await this.waitOperation(op.id, 30, socket);
    } catch (error) { throw failed(error.message); }
    if (wouldLoseDisk(await this.getInstance(name, socket))) throw failed("Incus still reports it as ephemeral");
    this.log.info(`Incus instance '${name}' was set to be erased at its next stop; it now keeps its disk`);
    return true;
  }

  /** Stop an instance. One that would be erased without anybody having asked for it is made to keep its disk first, or not stopped. */
  async stopInstance(name, force = false, socket = this.defaultSocket) {
    await this.keepDisk(name, socket);
    await this._stop(name, force, socket);
    return true;
  }

  async _stop(name, force, socket) {
    this.log.info(`Stopping Incus instance '${name}' (force=${force})`);
    const op = await this._request("PUT", `/1.0/instances/${encodeURIComponent(name)}/state`, {
      action: "stop",
      force,
      timeout: force ? 5 : 30
    }, socket);
    if (op?.id) {
      await this.waitOperation(op.id, 60, socket);
    }
  }

  async restartInstance(name, socket = this.defaultSocket) {
    await this._admitIsolated(name, socket);
    await this.keepDisk(name, socket);   // a restart that stops halfway must not erase it
    this.log.info(`Restarting Incus instance '${name}'`);
    const op = await this._request("PUT", `/1.0/instances/${encodeURIComponent(name)}/state`, {
      action: "restart",
      timeout: 30
    }, socket);
    if (op?.id) {
      await this.waitOperation(op.id, 60, socket);
    }
    return true;
  }

  async pauseInstance(name, socket = this.defaultSocket) {
    this.log.info(`Freezing Incus instance '${name}'`);
    const op = await this._request("PUT", `/1.0/instances/${encodeURIComponent(name)}/state`, {
      action: "freeze",
      timeout: 10
    }, socket);
    if (op?.id) {
      await this.waitOperation(op.id, 30, socket);
    }
    return true;
  }

  async unpauseInstance(name, socket = this.defaultSocket) {
    this.log.info(`Unfreezing Incus instance '${name}'`);
    const op = await this._request("PUT", `/1.0/instances/${encodeURIComponent(name)}/state`, {
      action: "unfreeze",
      timeout: 10
    }, socket);
    if (op?.id) {
      await this.waitOperation(op.id, 30, socket);
    }
    return true;
  }

  /** Delete an instance and its disk. Incus refuses to delete a running one, so it is stopped by force first. */
  async deleteInstance(name, socket = this.defaultSocket) {
    this.log.info(`Deleting Incus instance '${name}'`);
    const instance = await this.getInstance(name, socket);
    if (["Running", "Frozen"].includes(instance?.status)) await this._stop(name, true, socket);
    try {
      const op = await this._request("DELETE", `/1.0/instances/${encodeURIComponent(name)}`, null, socket);
      if (op?.id) await this.waitOperation(op.id, 60, socket);
    } catch (error) {
      if (!(instance?.ephemeral && error?.notFound)) throw error;   // an ephemeral one is already gone once it stopped
    }
    return true;
  }

  /** Give a stopped instance another name (Incus refuses it for a running one). */
  async renameInstance(name, newName, socket = this.defaultSocket) {
    this.log.info(`Renaming Incus instance '${name}' to '${newName}'`);
    const op = await this._request("POST", `/1.0/instances/${encodeURIComponent(name)}`, { name: newName }, socket);
    if (op?.id) await this.waitOperation(op.id, 60, socket);
    return true;
  }

  async createSnapshot(name, snapshotName, socket = this.defaultSocket) {
    this.log.info(`Creating snapshot '${snapshotName}' for '${name}'`);
    const op = await this._request("POST", `/1.0/instances/${encodeURIComponent(name)}/snapshots`, {
      name: snapshotName
    }, socket);
    if (op?.id) {
      await this.waitOperation(op.id, 60, socket);
    }
    return true;
  }

  async restoreSnapshot(name, snapshotName, socket = this.defaultSocket) {
    this.log.info(`Restoring snapshot '${snapshotName}' for '${name}'`);
    const op = await this._request("PUT", `/1.0/instances/${encodeURIComponent(name)}`, {
      restore: snapshotName
    }, socket);
    if (op?.id) {
      await this.waitOperation(op.id, 60, socket);
    }
    return true;
  }

  /** Add a device, or change the one of that name. PATCH merges, so every other device stays as it is. */
  async attachDevice(name, devName, devConfig, socket = this.defaultSocket) {
    this.log.info(`Attaching device '${devName}' to '${name}'`);
    const op = await this._request("PATCH", `/1.0/instances/${encodeURIComponent(name)}`, { devices: { [devName]: devConfig } }, socket);
    if (op?.id) await this.waitOperation(op.id, 60, socket);
    return true;
  }

  /** Take a device away. A PATCH without it would keep it, so the whole instance is written back. */
  async detachDevice(name, devName, socket = this.defaultSocket) {
    this.log.info(`Detaching device '${devName}' from '${name}'`);
    const current = await this.getInstance(name, socket);
    if (!Object.hasOwn(current?.devices || {}, devName)) return false;
    const { [devName]: _gone, ...devices } = current.devices;
    await this._writeInstance(name, current, { devices }, socket);
    return true;
  }

  /** Replace an instance's writable fields (PUT). What is left out of a map here is gone afterwards. */
  async _writeInstance(name, current, changed, socket) {
    const op = await this._request("PUT", `/1.0/instances/${encodeURIComponent(name)}`, {
      architecture: current.architecture, config: current.config || {}, devices: current.devices || {}, ephemeral: Boolean(current.ephemeral),
      profiles: current.profiles || [], stateful: Boolean(current.stateful), description: current.description || "", ...changed
    }, socket);
    if (op?.id) await this.waitOperation(op.id, 60, socket);
  }

  /**
   * The engine's own cumulative counters for one instance (machines docs/usage.md, "Metrics"). Missing values are null,
   * never 0; engine failures throw. Incus has no clock in the state document, so clockNs is null and the caller times it.
   */
  async getMetrics(name, socket = this.defaultSocket) {
    return incusCounters(await this.getInstanceState(name, socket));
  }

  /**
   * Remove config keys. PATCH merges (a key left out stays), so this PUTs the instance's writable
   * fields back without the keys.
   */
  // ─── Managed networks and network ACLs (network-isolation.js) ────────────────

  async getNetwork(name, socket = this.defaultSocket) {
    return await this._request("GET", `/1.0/networks/${encodeURIComponent(name)}`, null, socket);
  }

  async createNetwork({ name, type = "bridge", description = "", config = {} }, socket = this.defaultSocket) {
    this.log.info(`Creating Incus network '${name}'`);
    return await this._request("POST", "/1.0/networks", { name, type, description, config }, socket);
  }

  /** Merge `patch` into the network's config (PATCH keeps every other key). */
  async updateNetworkConfig(name, patch = {}, socket = this.defaultSocket) {
    this.log.info(`Updating Incus network '${name}' (${Object.keys(patch).join(", ")})`);
    return await this._request("PATCH", `/1.0/networks/${encodeURIComponent(name)}`, { config: patch }, socket);
  }

  async getNetworkAcl(name, socket = this.defaultSocket) {
    return await this._request("GET", `/1.0/network-acls/${encodeURIComponent(name)}`, null, socket);
  }

  async createNetworkAcl({ name, description = "", egress = [], ingress = [], config = {} }, socket = this.defaultSocket) {
    this.log.info(`Creating Incus network ACL '${name}'`);
    return await this._request("POST", "/1.0/network-acls", { name, description, egress, ingress, config }, socket);
  }

  /** Replace the ACL's rules (PUT: the whole rule set). */
  async updateNetworkAcl(name, { description = "", egress = [], ingress = [], config = {} }, socket = this.defaultSocket) {
    this.log.info(`Replacing Incus network ACL '${name}'`);
    return await this._request("PUT", `/1.0/network-acls/${encodeURIComponent(name)}`, { description, egress, ingress, config }, socket);
  }

  async unsetInstanceConfig(name, keys = [], socket = this.defaultSocket) {
    const current = await this.getInstance(name, socket);
    if (!current) throw new Error(`Instance '${name}' not found`);
    const config = { ...(current.config || {}) };
    let changed = false;
    for (const k of keys) if (k in config) { delete config[k]; changed = true; }
    if (!changed) return current;
    this.log.info(`Removing ${keys.length} config key(s) from Incus instance '${name}'`);
    await this._writeInstance(name, current, { config }, socket);
    return this.getInstance(name, socket);
  }

  async updateInstanceConfig(name, patchConfig = {}, patchDevices = {}, socket = this.defaultSocket) {
    this.log.info(`Updating Incus instance config for '${name}'`);
    const current = await this.getInstance(name, socket);
    const updatedConfig = { ...(current?.config || {}), ...patchConfig };
    const updatedDevices = { ...(current?.devices || {}), ...patchDevices };

    const op = await this._request("PATCH", `/1.0/instances/${encodeURIComponent(name)}`, {
      config: updatedConfig,
      devices: updatedDevices
    }, socket);

    if (op?.id) {
      await this.waitOperation(op.id, 60, socket);
    }
    return await this.getInstance(name, socket);
  }
}
