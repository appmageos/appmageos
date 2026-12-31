import { writeJsonAtomic, childEnvironment } from "@appmage/app-sdk/server";
import { deleteReplaced, writeOut } from "../managers/Replaced.js";
import { accessBindings, accessMounts } from "./BoxProject.js";
import { execFile, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { lstat, mkdir, readFile, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { boxNetworkEnvironment, checkRunning, startGuarded } from "./BoxNetwork.js";
import { checkBoxCapacity, containerPlan } from "./BoxAdmission.js";

// Only measure the isolated worker while a fetch is active. One outstanding
// measurement at most, and no late progress events after a phase change.
export async function workerDownload(total, report, measure, transfer) {
  let last = 0;
  let finished = false;
  let timer;
  const sample = async () => {
    try {
      const bytes = await measure();
      if (!finished && Number.isSafeInteger(bytes) && bytes > last && (!total || bytes < total)) {
        last = bytes;
        report("download", bytes, total);
      }
    } catch { /* Missing progress data never invalidates a native transaction. */ }
    if (!finished) timer = setTimeout(sample, 2000);
  };
  report?.("download", 0, total);
  if (report) timer = setTimeout(sample, 2000);
  try {
    const bytes = await transfer();
    if (bytes) report?.("download", bytes, total);
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}

export async function sessionSocket(server) {
  const processService = await server.getService("OSProcessService");
  const display = processService.buildUserEnvironment().WAYLAND_DISPLAY;
  if (!/^wayland-[0-9]+$/.test(display)) throw new Error("No Wayland display");
  const socket = "/run/user/" + process.getuid() + "/" + display;
  const info = await lstat(socket);
  if (!info.isSocket() || info.uid !== process.getuid()) throw new Error("Unverified Wayland socket");
  return socket;
}

function displayMount(box) {
  if (!box.display) return [];
  if (!box.socket) throw new Error("No verified Wayland socket");
  return ["--volume", box.socket + ":/tmp/appmage-wayland:ro",
    "--env", "XDG_RUNTIME_DIR=/tmp/appmage-runtime", "--env", "WAYLAND_DISPLAY=/tmp/appmage-wayland",
    "--env", "GDK_BACKEND=wayland", "--env", "QT_QPA_PLATFORM=wayland"];
}

const exec = promisify(execFile);
const MiB = 1024 ** 2;
const ubuntu = "docker.io/library/ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486";
const arch = "docker.io/library/archlinux@sha256:0324bd70c1c4b19f8fbaf4e3e288445ca85fda2b511567e8696e6c395e6c6917";
// Compressed OCI layer totals from the pinned manifests. Excludes config and transfer overhead.
export const linuxProfiles = Object.freeze({
  ubuntu: { icon: "ubuntu", image: ubuntu, layerBytes: 29_793_821, title: "Ubuntu 24.04", user: "1000:1000", home: "/home/ubuntu", disk: 512 * MiB },
  arch: { icon: "triangle", image: arch, layerBytes: 134_422_487, title: "Arch Linux", user: "1000:1000", home: "/var/tmp/appmage-box", disk: 1024 * MiB }
});

export function linuxProfile(id) {
  if (!Object.hasOwn(linuxProfiles, id)) throw new Error("Unsupported Box profile");
  return linuxProfiles[id];
}

export function runtimeName(id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error("Invalid Box id");
  return "am-box-" + id;
}

const busDestination = "/tmp/appmage-session";

function desktopBus(box) {
  return box.profile === "wine" || Boolean(box.display);
}

function busDirectory(box) {
  runtimeName(box.id);
  return "/run/user/" + process.getuid() + "/appmage-box-" + box.id;
}

// Bind the directory so a restarted service can replace its own socket.
// The user session bus and XDG_RUNTIME_DIR are never mounted in the guest.
export async function busMount(box) {
  if (!desktopBus(box)) return [];
  const directory = path.join(busDirectory(box), "desktop");
  for (const dir of [busDirectory(box), directory]) {
    await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
      throw new Error("Unverified Box desktop directory");
    }
  }
  return ["--volume", directory + ":" + busDestination + ":ro,nodev,nosuid,noexec",
    "--env", "DBUS_SESSION_BUS_ADDRESS=unix:path=" + busDestination + "/bus"];
}

// Sound reaches the Box only through its own audio server on the private
// desktop directory (box_audio.py), never the person's PulseAudio socket.
export function soundEnv(box) {
  return desktopBus(box) && box.sound !== false ? ["--env", "PULSE_SERVER=unix:" + busDestination + "/pulse"] : [];
}

export function boxPolicy(box) {
  return { online: box.network !== false, folders: accessBindings(box),
    media: { sound: box.sound !== false, microphone: box.sound !== false && box.microphone === true, camera: box.camera === true } };
}

// Longer than TimeoutStartSec of appmage-box-session@.service, so that systemd says what went wrong.
const SESSION_START_MS = 50_000;

async function busService(box, action) {
  const directory = busDirectory(box);
  const runtime = path.dirname(directory);
  const socket = path.join(directory, "desktop", "bus");
  const ready = async () => {
    const info = await lstat(socket).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (info && (!info.isSocket() || info.uid !== process.getuid())) throw new Error("Unverified Box desktop socket");
    return Boolean(info);
  };
  if (action === "ensure" && await ready()) return;
  if (action === "reload") {
    // Sound or Microphone changed while the Box runs: restart only its audio server.
    await exec("/usr/bin/systemctl", ["--user", "reload", "appmage-box-session@" + box.id + ".service"],
      { timeout: 15000, env: { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus" } });
    return;
  }
  await exec("/usr/bin/systemctl", ["--user", action === "ensure" ? "start" : action,
    "appmage-box-session@" + box.id + ".service"], { timeout: action === "stop" ? 15000 : SESSION_START_MS,
    env: { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus" } });
  if (action !== "stop" && !await ready()) throw new Error("Box desktop services did not start");
  if (action === "stop") await clearBusDirectory(box);
}

async function clearBusDirectory(box) {
  const directory = busDirectory(box);
  const missing = error => { if (error.code !== "ENOENT") throw error; };
  await unlink(path.join(directory, "policy.json")).catch(missing);
  await rmdir(path.join(directory, "desktop")).catch(missing);
  await rmdir(directory).catch(missing);
}

// Keep guest arguments separate from host options. Never forward the host
// environment, home, engine socket or credentials to a package or command.
export class LinuxBox {
  settings(box) { return { icon: linuxProfile(box.profile).icon, folderRoot: "/files", sections: ["network", "linux-display", ...(box.display ? ["box-media"] : []), ...(box.isDefault ? [] : ["managed-project"])] }; }

  constructor({ run, bun, scratch, desktopService = busService, podmanArgs = [], networkBackend = "pasta", guard = {} } = {}) {
    this.desktopService = desktopService;
    this.networkBackend = networkBackend;
    this.guard = guard;
    this.podmanArgs = ["--remote=false", ...podmanArgs];
    this.scratch = scratch || path.join(process.env.XDG_DATA_HOME || process.env.XDG_CACHE_HOME || path.join(process.env.HOME, ".cache"), "appmage-boxes");
    this.bun = bun;
    this.run = run || ((args, maxBuffer = 4 * MiB) => {
      // Runtime imports compete with the compositor and foreground apps.
      // Keep launches, inspection and interactive commands at normal priority.
      const cmd = args[0] === "load"
        ? ["/usr/bin/nice", "-n", "10", "/usr/bin/ionice", "-c", "2", "-n", "7", "/usr/bin/podman"]
        : ["/usr/bin/podman"];
      return exec(cmd[0], [...cmd.slice(1), ...this.podmanArgs, ...args], {
        timeout: 600000, maxBuffer, env: childEnvironment({ TMPDIR: this.scratch, ...(networkBackend === "pasta" && boxNetworkEnvironment()) })
      });
    });
  }

  async writeOut() {
    const folder = (await this.run(["info", "--format", "{{.Store.GraphRoot}}"])).stdout.trim();
    if (!folder.startsWith("/")) throw new Error("Podman did not say where it keeps its files");
    await writeOut(folder);
  }

  /** The container of a Box. What the person keeps is in its home volume, never in here. */
  async deleteInstance(id) { await this.run(["rm", id]); }

  async preflight(profile, creating = false, extra = 0) {
    return checkBoxCapacity(await this.resourcePlan(profile, creating, extra));
  }

  async resourcePlan(profile, creating = false, extra = 0) {
    await mkdir(this.scratch, { recursive: true, mode: 0o700 });
    const { stdout } = await this.run(["info", "--format", "{{.Host.Security.Rootless}} {{.Store.GraphRoot}}"]);
    const match = /^true (\/.+)$/.exec(stdout.trim());
    if (!match || process.getuid() === 0 || process.arch !== "x64") throw new Error("Boxes require local rootless Podman on x86-64");
    return containerPlan(profile, match[1], this.scratch, creating, extra);
  }

  // slirp4netns is for development computers without pasta; nothing guards it there.
  startOnly(id, online) {
    return startGuarded(this.run, id, { ...this.guard, online: online && this.networkBackend === "pasta" });
  }

  checkRunning(id, online) {
    return checkRunning(this.run, id, { ...this.guard, online: online && this.networkBackend === "pasta" });
  }

  networkArgs(box) {
    if (box.network === false) return ["--network=none", "--no-hosts"];
    // Production ships pasta. Older rootless development hosts use slirp.
    return this.networkBackend === "slirp4netns"
      ? ["--network=slirp4netns", "--dns=10.0.2.3", "--dns-search=."]
      : ["--network=pasta:-t,none,-u,none,-T,none,-U,none", "--dns=169.254.1.1", "--dns-search=."];
  }

  async inspect(box) {
    const name = runtimeName(box.id);
    try {
      const { stdout } = await this.run(["container", "inspect", name]);
      const [container] = JSON.parse(stdout);
      if (container?.Config?.Labels?.["io.appmage.box"] !== box.id || !/^[a-f0-9]{64}$/.test(container.Id)) {
        throw new Error("Container ownership mismatch");
      }
      if (box.checkNetwork) {
        const config = container.HostConfig;
        const mode = box.network === false ? "none" : this.networkBackend;
        if (config?.NetworkMode !== mode || config.PublishAllPorts || Object.keys(config.PortBindings ?? {}).length) {
          throw new Error("Box network changed. Stop this Box and reapply network access");
        }
      }
      if (box.socket && box.checkDisplay && !container.Mounts?.some(m =>
        m.Destination === "/tmp/appmage-wayland" && m.Source === box.socket && m.RW === false)) {
        throw new Error("Display changed. Stop this Box and reapply display access");
      }
      if (box.checkDisplay) {
        const mount = container.Mounts?.find(m => m.Destination === busDestination);
        if (desktopBus(box) ? mount?.Source !== path.join(busDirectory(box), "desktop") || mount.RW !== false : mount) {
          throw new Error("Desktop access changed. Stop this Box and reapply display access");
        }
      }
      return { id: container.Id, running: container.State.Running, status: container.State.Status };
    } catch (error) {
      if (error.code === 125 && /no such (container|object)|no container with name/i.test(error.stderr)) return null;
      throw error;
    }
  }

  async bunPath() {
    return this.bun || "/usr/lib/appmage/runtime/bun-" +
      (/\bavx2\b/.test(await readFile("/proc/cpuinfo", "utf8")) ? "avx2" : "baseline");
  }

  exportVolume(volume) {
    // Podman reopens /dev/stdout. Node child stdio may be a Unix socket
    // (ENXIO on reopen). Give Podman a real pipe and propagate either failure.
    return spawn("/usr/bin/bash", ["-o", "pipefail", "-c", '/usr/bin/podman "$@" | /usr/bin/cat',
      "box-home-export", ...this.podmanArgs, "volume", "export", volume], {
      env: childEnvironment({ TMPDIR: this.scratch }), stdio: ["ignore", "pipe", "ignore"], timeout: 1800000
    });
  }

  async homeVolume(box, mode) {
    const name = runtimeName(box.id) + "-home";
    if (mode === "create") {
      await this.run(["volume", "create", "--label", "io.appmage.home=" + box.id, name]);
    }
    let data;
    try { data = await this.run(["volume", "inspect", name]); }
    catch (error) {
      if (mode === "delete" && /no such volume|no volume with name/i.test(error.stderr)) return;
      throw error;
    }
    const [volume] = JSON.parse(data.stdout);
    if (volume?.Name !== name || volume.Driver !== "local" || volume.Labels?.["io.appmage.home"] !== box.id ||
        Object.keys(volume.Options || {}).length) throw new Error("Box home ownership mismatch");
    if (mode === "delete") await this.run(["volume", "rm", name]);
    return name;
  }

  // Only the create transaction calls this, before clearing its pending
  // marker. Use the pristine image and a disposable offline extractor.
  async importHome(box, recovery) {
    const current = await this.inspect(box);
    if (!current || current.running !== false) throw new Error("Expected a new stopped Box");
    const home = await this.homeVolume(box, "verify");
    const { stdout } = await this.run(["container", "inspect", "--format", "{{.Image}}", current.id]);
    const image = stdout.trim().replace(/^sha256:/, "");
    if (!/^[a-f0-9]{64}$/.test(image)) throw new Error("Missing Box base image");
    return this.withInstaller(box, [
      "--network=none", "--read-only", "--userns=keep-id:uid=1000,gid=1000", "--user", "1000:1000",
      "--volume", home + ":/restore:nocopy,nosuid,nodev,noexec",
      "--volume", recovery.path + ":/home.tar:ro,nosuid,nodev,noexec",
      "--entrypoint", "/usr/bin/sleep", image
    ], async id => {
      await this.run(["exec", id, "/bin/sh", "-ec", 'test -z "$(ls -A /restore)"']);
      await this.run(["exec", id, "/usr/bin/tar", "--extract", "--file=/home.tar", "--directory=/restore",
        "--no-same-owner", "--no-same-permissions", "--keep-old-files"]);
    }, ["infinity"]);
  }

  async replaceStopped(box, provider) {
    const current = await this.inspect(box);
    if (current?.running) throw new Error("Stop this Box before changing access");
    await this.homeVolume(box, "verify");
    // Nothing of the person's is in the old container (its root is read-only), but the new one is made from an image that may
    // have been put together just now: that is on the disk first. The new one can't be made beside the old one: a Box is found
    // by its one fixed name. If this is cut off, the Box stays "pending" in its record, and a retry makes the container.
    if (current) await deleteReplaced(this, current.id);
    // A newly created Box may lose Display before its first start. Its
    // empty mount directory then has no systemd unit to remove it.
    if (!desktopBus(box)) await clearBusDirectory(box);
    await provider.create(box, { reuseHome: true });
  }

  async create(box, { reuseHome = false } = {}) {
    const profile = linuxProfile(box.profile);
    await this.preflight(profile, true);
    if (box.packageImage) await this.verifyPackageImage(box, box.packageImage);
    const binary = await this.bunPath();
    const home = await this.homeVolume(box, reuseHome ? "verify" : "create");
    const name = runtimeName(box.id);
    await this.run(["create", "--init", "--name", name, "--label", "io.appmage.box=" + box.id,
      "--label", "io.appmage.component=" + box.id, box.packageImage ? "--pull=never" : "--pull=missing", "--http-proxy=false",
      "--cap-drop=all", "--security-opt=no-new-privileges", "--pids-limit=512", "--memory=2g",
      "--userns=keep-id:uid=1000,gid=1000", "--read-only", "--volume", home + ":" + profile.home,
      ...this.networkArgs(box), ...accessMounts(box), ...displayMount(box), ...await busMount(box),
      "--user", profile.user, "--env", "HOME=" + profile.home, "--workdir", box.profile === "arch" ? "/" : profile.home,
      "--volume", binary + ":/usr/local/bin/bun:ro", "--entrypoint", box.display ? "/bin/sh" : "/usr/bin/sleep",
      box.packageImage || profile.image, ...(box.display
        ? ["-c", "umask 077 && mkdir -m 700 /tmp/appmage-runtime && exec /usr/bin/sleep infinity"]
        : ["infinity"])]);
    const container = await this.inspect({ ...box, checkNetwork: true });
    if (!container) throw new Error("Box creation was not confirmed");
    return container.id;
  }

  // Only the owning Box may reclaim a leftover installer. Caller holds
  // the same lock as install, update and delete.
  async clearInstaller(box) {
    const name = runtimeName(box.id) + "-install";
    let result;
    try { result = await this.run(["container", "inspect", name]); }
    catch (error) {
      if (error.code === 125 && /no such (container|object)|no container with name/i.test(error.stderr)) return;
      throw error;
    }
    const [worker] = JSON.parse(result.stdout);
    if (worker?.Config?.Labels?.["io.appmage.installer"] !== box.id || !/^[a-f0-9]{64}$/.test(worker.Id)) {
      throw new Error("Installer ownership mismatch");
    }
    await this.run(["rm", "--force", worker.Id]);
  }

  async stageTool(box, operation) {
    const profile = linuxProfile(box.profile);
    return this.withInstaller(box, [
      "--user", profile.user, "--env", "HOME=/tmp/installer", "--workdir", "/tmp",
      "--volume", await this.bunPath() + ":/usr/local/bin/bun:ro", profile.image
    ], operation);
  }

  // Package maintenance is mapped root in a disposable rootless namespace.
  // No Box home, project, display, device or tool runtime is passed through.
  async stagePackages(box, operation, signal) {
    signal?.throwIfAborted();
    const profile = linuxProfile(box.profile);
    const image = box.packageImage || profile.image;
    if (image !== profile.image) await this.verifyPackageImage(box, image);
    else if (box.prospective || box.catalog) {
      try { await this.run(["image", "exists", image]); }
      catch (error) {
        if (error.code !== 1) throw error;
        throw Object.assign(new Error("Create a " + profile.title + " Box in Machines to download the base image first."), { code: "BOX_BASE_MISSING" });
      }
    }
    return this.withInstaller(box, [
      "--cap-add=CHOWN,DAC_OVERRIDE,FOWNER,SETUID,SETGID,FSETID,SETFCAP,SETPCAP,SYS_CHROOT",
      "--user", "0:0", "--workdir", "/", "--entrypoint", "/usr/bin/sleep", image
    ], async id => {
      if (!signal) return operation(id);
      signal.throwIfAborted();
      // Only the validated, disposable installer may be interrupted. Wait for
      // the kill request before withInstaller removes the worker in finally.
      let stopping;
      const stop = () => { stopping = this.run(["kill", id]).catch(() => {}); };
      signal.addEventListener("abort", stop, { once: true });
      try {
        return await operation(id);
      } finally {
        signal.removeEventListener("abort", stop);
        await stopping;
      }
    }, ["infinity"]);
  }

  async verifyPackageImage(box, image) {
    if (!/^[a-f0-9]{64}$/.test(image)) throw new Error("Invalid package image");
    const [current] = JSON.parse((await this.run(["image", "inspect", image])).stdout);
    if (current?.Id !== image || current.Labels?.["io.appmage.packages"] !== box.id ||
        current.Labels?.["io.appmage.profile"] !== box.profile) throw new Error("Package image ownership mismatch");
  }

  async withInstaller(box, options, operation, command = ["/usr/bin/sleep", "infinity"]) {
    const name = runtimeName(box.id) + "-install";
    await this.clearInstaller(box);
    try {
      const { stdout } = await this.run(["create", "--init", "--name", name,
        "--label", "io.appmage.installer=" + box.id, "--pull=never", "--http-proxy=false",
        "--cap-drop=all", "--security-opt=no-new-privileges", "--pids-limit=256", "--memory=1g",
        ...options, ...command]);
      const id = stdout.trim();
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid installer identity");
      await this.startOnly(id, !options.includes("--network=none"));
      return await operation(id);
    } finally { await this.clearInstaller(box); }
  }

  async start(box) {
    const current = await this.inspect({ ...box, checkNetwork: true, checkDisplay: true });
    if (!current) throw new Error("Box storage is missing");
    return this.startContainer(box, current, () => this.preflight(linuxProfile(box.profile)));
  }

  async startContainer(box, current, admitStart) {
    if (current.running) await this.checkRunning(current.id, box.network !== false);
    if (!current.running) {
      await admitStart();
      if (desktopBus(box)) {
        await busMount(box);
        await writeJsonAtomic(path.join(busDirectory(box), "policy.json"), boxPolicy(box));
      }
    }
    if (desktopBus(box)) await this.desktopService(box, current.running ? "ensure" : "start");
    if (!current.running) {
      try {
        await this.startOnly(current.id, box.network !== false);
        if (!(await this.inspect(box))?.running) throw new Error("Box failed to start");
      } catch (error) {
        if (desktopBus(box) && (await this.inspect(box))?.running === false) await this.desktopService(box, "stop");
        throw error;
      }
    }
    return current.id;
  }

  // Apply Sound and Microphone to a running Box. A stopped Box reads them at start.
  async applyMedia(box) {
    if (!desktopBus(box) || !(await this.inspect(box))?.running) return false;
    await writeJsonAtomic(path.join(busDirectory(box), "policy.json"), boxPolicy(box));
    await this.desktopService(box, "reload");
    return true;
  }

  async removePackageImages(box) {
    const { stdout } = await this.run(["image", "ls", "--all", "--no-trunc", "--filter",
      "label=io.appmage.packages=" + box.id, "--format", "{{.ID}}"]);
    // Newest first. Never prune parents outside the owning Box.
    for (const image of new Set(stdout.trim().split(/\s+/).filter(Boolean).map(id => id.replace(/^sha256:/, "")))) {
      await this.verifyPackageImage(box, image);
      await this.run(["rmi", "--no-prune", image]);
    }
  }

  // Only the two processes created by --init and our keepalive may remain.
  // Treat extra processes, unknown output and inspection errors as busy.
  async isIdle(container) {
    const { stdout } = await this.run(["top", container, "pid", "ppid", "comm"]);
    const rows = stdout.trim().split(/\r?\n/).map(row => row.trim().replace(/\s+/g, " "));
    return rows.length === 3 && rows[0] === "PID PPID COMMAND" &&
      rows.includes("1 0 podman-init") && rows.some(row => /^(?:[2-9]|[1-9]\d+) 1 sleep$/.test(row));
  }

  async stop(box, remove = false, expectedId) {
    if (remove) await this.clearInstaller(box);
    const current = await this.inspect(box);
    if (expectedId && current?.id !== expectedId) throw new Error("Box runtime changed before idle stop");
    if (!current && !remove) throw new Error("Box storage is missing");
    if (current) {
      if (current.running) {
        try {
          await this.run(["stop", "--time", "5", current.id]);
        } catch (error) {
          // Under load Podman can time out just before the exit is published.
          // Never signal twice or accept a replacement container as confirmation.
          if (!/given PID did not die within timeout/i.test(error.stderr || error.message)) throw error;
          for (let attempt = 0; ; attempt++) {
            const observed = await this.inspect(box);
            if (observed?.id !== current.id) throw error;
            if (observed.running === false && observed.status === "exited") break;
            if (attempt >= 8) throw error;
            await delay(250);
          }
        }
      }
      if (remove) await this.deleteInstance(current.id);
      const after = await this.inspect(box);
      if (remove ? after : after?.id !== current.id || after.running !== false) throw new Error("Box shutdown was not confirmed");
    }
    if (desktopBus(box)) await this.desktopService(box, "stop");
    if (remove) {
      if (Object.hasOwn(linuxProfiles, box.profile)) await this.removePackageImages(box);
      await this.homeVolume(box, "delete");
    }
  }
}
