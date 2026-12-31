// Which apps are using a camera, for the panel's privacy indicator (next to the
// microphone and remote-desktop ones). Two sources, both read without blocking:
//   1. Processes holding /dev/video* open (any app talking to V4L2 directly).
//   2. PipeWire: streams linked to a camera source (browsers, portals, GStreamer pipewiresrc).
//      PipeWire's own daemons hold the device for those, so they are resolved through the graph.
// A cheap check first: with no /dev/video* device there is nothing to scan.
import { readdir, readFile, readlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { childEnvironment } from "../../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

const POLL_MS = 4000;
const IDLE_POLL_MS = 15000;
const PIPEWIRE_DAEMONS = new Set(["pipewire", "wireplumber", "pipewire-media-session", "pipewire-pulse"]);
const CAMERA_APIS = new Set(["v4l2", "libcamera"]);

export const isCameraDevice = (target) => /^\/dev\/video\d+$/u.test(String(target || ""));

/** Processes with a /dev/video* descriptor open: [{ pid, comm }]. Unreadable processes are skipped. */
export async function scanCameraHolders({ procRoot = "/proc", batch = 32 } = {}) {
  const pids = (await readdir(procRoot).catch(() => [])).filter((name) => /^\d+$/u.test(name));
  const holders = [];
  for (let i = 0; i < pids.length; i += batch) {
    await Promise.all(pids.slice(i, i + batch).map(async (pid) => {
      const fds = await readdir(`${procRoot}/${pid}/fd`).catch(() => null);
      if (!fds) return;
      for (const fd of fds) {
        const target = await readlink(`${procRoot}/${pid}/fd/${fd}`).catch(() => "");
        if (!isCameraDevice(target)) continue;
        const comm = (await readFile(`${procRoot}/${pid}/comm`, "utf8").catch(() => "")).trim();
        holders.push({ pid: Number(pid), comm: comm || `pid ${pid}` });
        return;
      }
    }));
  }
  return holders;
}

/** Streams linked to a running camera source in a pw-dump graph: [{ app, pid, via }]. */
export function cameraUsersFromPwDump(graph) {
  const objects = Array.isArray(graph) ? graph : [];
  const nodes = new Map();
  const clients = new Map();
  for (const o of objects) {
    if (o?.type === "PipeWire:Interface:Node") nodes.set(o.id, o);
    else if (o?.type === "PipeWire:Interface:Client") clients.set(o.id, o);
  }
  const isCamera = (node) => {
    const p = node?.info?.props || {};
    if (p["media.class"] !== "Video/Source") return false;
    return CAMERA_APIS.has(p["device.api"]) || p["media.role"] === "Camera" || /^(v4l2|libcamera)_input/u.test(p["node.name"] || "");
  };
  const users = [];
  const seen = new Set();
  for (const o of objects) {
    if (o?.type !== "PipeWire:Interface:Link") continue;
    const info = o.info || {};
    if (info.state && info.state !== "active") continue;
    const source = nodes.get(info["output-node-id"]);
    if (!isCamera(source)) continue;
    const props = nodes.get(info["input-node-id"])?.info?.props || {};
    const client = clients.get(Number(props["client.id"]))?.info?.props || {};
    const app = props["application.name"] || client["application.name"] || props["application.process.binary"]
      || client["application.process.binary"] || props["node.description"] || props["node.name"] || null;
    const pid = Number(props["application.process.id"] || client["application.process.id"]) || null;
    const key = `${app}|${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    users.push({ app, pid, via: "pipewire" });
  }
  return users;
}

/** The users to show: direct holders by name, PipeWire's own hold resolved to the streams it serves. */
export function mergeCameraUsers(holders, pipewireUsers) {
  const users = [];
  let pipewireHolds = false;
  for (const h of holders) {
    if (PIPEWIRE_DAEMONS.has(h.comm)) { pipewireHolds = true; continue; }
    users.push({ app: h.comm, pid: h.pid, via: "device" });
  }
  const pw = Array.isArray(pipewireUsers) ? pipewireUsers : [];
  for (const u of pw) if (!users.some((x) => x.pid && x.pid === u.pid)) users.push(u);
  // PipeWire has the camera open but no stream could be named: still in use, never hidden.
  if (pipewireHolds && !pw.length) users.push({ app: null, pid: null, via: "pipewire" });
  return users;
}

export default class CameraPrivacy {
  constructor(service, { autoStart = true, procRoot = "/proc", devRoot = "/dev", readGraph = null } = {}) {
    this.service = service;
    this.procRoot = procRoot;
    this.devRoot = devRoot;
    this.readGraph = readGraph;
    this.users = [];
    this.remote = []; // MageLink phone cameras live on this machine (RemoteCamera.js)
    this.timer = null;
    this._busy = false;
    if (autoStart) this.schedule(1000);
  }

  get log() { return this.service?.log; }

  schedule(ms) {
    if (this._destroyed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh().catch((error) => this.log?.debug?.("CameraPrivacy: refresh failed", { error: error?.message })), ms);
    this.timer.unref?.();
  }

  async hasCameraDevice() {
    const names = await readdir(this.devRoot).catch(() => []);
    return names.some((name) => /^video\d+$/u.test(name));
  }

  async pipewireGraph() {
    if (this.readGraph) return this.readGraph();
    const audio = this.service?.helpers?.Audio;
    const user = this.service?.identity?.getCurrentUser?.({ allowFallback: true }) || { username: process.env.USER, uid: process.getuid?.() };
    const [file, args] = audio?.runCmd && user?.uid > 0 ? audio.runCmd(user, ["pw-dump"]) : ["pw-dump", []];
    return new Promise((resolve) => {
      execFile(file, args, { env: childEnvironment(), maxBuffer: 16 * 1024 * 1024, timeout: 5000 }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        try { resolve(JSON.parse(stdout)); } catch { resolve([]); }
      });
    });
  }

  /** One check; emits camera-privacy-changed when the users change. Returns the users. */
  async refresh() {
    if (this._busy) return this.users;
    this._busy = true;
    let users = [];
    let next = IDLE_POLL_MS;
    try {
      if (await this.hasCameraDevice()) {
        next = POLL_MS;
        const holders = await scanCameraHolders({ procRoot: this.procRoot });
        const pipewireHolds = holders.some((h) => PIPEWIRE_DAEMONS.has(h.comm));
        users = mergeCameraUsers(holders, pipewireHolds ? cameraUsersFromPwDump(await this.pipewireGraph()) : []);
      }
      // A phone camera feeding this machine shows as in use even with no /dev/video* here.
      users = [...this.remote.map(() => ({ app: "Phone camera (AppMage Link)", pid: null, via: "magelink" })), ...users];
    } finally {
      this._busy = false;
      this.schedule(next);
    }
    if (JSON.stringify(users) !== JSON.stringify(this.users)) {
      this.users = users;
      const event = { active: users.length > 0, inUse: users.length > 0, count: users.length, users };
      this.service?.appServer?.io?.emit?.("camera-privacy-changed", event);
      this.service?.appServer?.eventManager?.emit?.("camera-privacy-changed", event);
      this.service?.emitToAllSessions?.("camera-privacy-changed", event);
    }
    return users;
  }

  /** The phone cameras live on this machine changed; show them at once. */
  setRemoteCameras(cameras) {
    this.remote = Array.isArray(cameras) ? cameras : [];
    if (this._busy) { this.schedule(100); return Promise.resolve(this.users); }
    return this.refresh();
  }

  getCameraInUse() { return this.users.length > 0; }

  getCameraUsers() { return this.users.map((u) => ({ ...u })); }

  onDestroy() {
    this._destroyed = true;
    clearTimeout(this.timer);
  }
}
