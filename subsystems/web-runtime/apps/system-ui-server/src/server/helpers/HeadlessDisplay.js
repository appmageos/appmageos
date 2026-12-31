// A private, invisible Wayland display for offline rendering: wayfire on the wlroots headless
// backend, no plugins, one output of the render size. Nothing it shows reaches the desktop.
// Used by Studio's offline renderer (via @appmage/app-sdk/server) and by the
// creation run check (CreationRender).
//
// Its socket lives in a private 0700 directory *inside* XDG_RUNTIME_DIR, never as
// $XDG_RUNTIME_DIR/wayland-N: session tooling discovers "the" compositor by listing wayland-*
// there (appmage-remote-sessionctl imported it into the user manager and pointed
// xdg-desktop-portal-wlr at an invisible display, so a remote session streamed it).
// Clients get WAYLAND_DISPLAY as an absolute path (libwayland >= 1.15), and keep the user's
// XDG_RUNTIME_DIR for D-Bus and everything else.
import { spawn } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Logger, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";

const SOCKET_RE = /wayland-[0-9]+/gu;
// OpenGL computed by the processor: no graphics card, or a virtual one without 3D. There the card refuses the
// compositor's buffers ("gbm_bo_create failed"), so the output never shows a frame and a page waits for ever.
const SOFTWARE_GL_RE = /GL renderer: (?:llvmpipe|softpipe|swrast)/u;
let softwareGl = false; // found once, true for this computer until the server ends

export class HeadlessDisplay {
  /**
   * @param {object} options
   * @param {number} options.width
   * @param {number} options.height
   * @param {string} [options.runtimeDir] the user's XDG_RUNTIME_DIR; the private directory goes inside it
   * @param {string} [options.prefix] name prefix of the private directory
   * @param {string} [options.wayfire] compositor binary
   * @param {number} [options.startTimeoutMs]
   * @param {number} [options.refreshHz] the output's refresh: a client's frame callbacks (requestAnimationFrame) come
   *   at this rate, so an offline renderer waiting for painted frames runs faster at a higher one
   */
  constructor({ width, height, runtimeDir = process.env.XDG_RUNTIME_DIR, prefix = "appmage-headless-display-", wayfire = "wayfire", startTimeoutMs = 15000, refreshHz = 30 } = {}) {
    this.width = width;
    this.height = height;
    this.refreshHz = Math.max(1, Math.min(1000, Number(refreshHz) || 30));
    this.runtimeDir = runtimeDir;
    this.prefix = prefix;
    this.wayfire = wayfire;
    this.startTimeoutMs = startTimeoutMs;
    this.child = null;
    this.socket = null;
    this.tmp = null;
    this.log = Logger.getLogger("os-core", "HeadlessDisplay");
  }

  /** Start the compositor; resolves with the socket name once it exists. Without a 3D card it draws with pixman. */
  async start() {
    const name = await this.#start(softwareGl);
    if (softwareGl || !this.softwareGl) return name;
    softwareGl = true;
    this.log.info("no 3D card: the private display draws without OpenGL");
    await this.stop();
    return this.#start(true);
  }

  async #start(pixman) {
    if (!this.runtimeDir) throw new Error("XDG_RUNTIME_DIR is not set; cannot create a private Wayland display");
    this.tmp = await mkdtemp(path.join(this.runtimeDir, this.prefix));   // mkdtemp creates it 0700
    const config = path.join(this.tmp, "wayfire.ini");
    // other-wayfire-ini: this private display's own, in its temporary folder.
    await writeFile(config, `[core]\nplugins =\nxwayland = false\n\n[output:HEADLESS-1]\nmode = ${this.width}x${this.height}@${Math.round(this.refreshHz * 1000)}\nscale = 1\n`);
    const env = childEnvironment({ XDG_RUNTIME_DIR: this.tmp, WLR_BACKENDS: "headless", WLR_LIBINPUT_NO_DEVICES: "1", WAYLAND_DISPLAY: null, DISPLAY: null, ...(pixman ? { WLR_RENDERER: "pixman" } : {}) });
    this.child = spawn(this.wayfire, ["-c", config], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    this.softwareGl = false;
    const collect = chunk => {
      output += chunk.toString();
      this.softwareGl ||= SOFTWARE_GL_RE.test(output);
      output = output.slice(-8000);
    };
    this.child.stdout.on("data", collect);
    this.child.stderr.on("data", collect);
    const exited = new Promise(resolve => {
      this.child.once("exit", code => resolve(code ?? -1));
      this.child.once("error", () => resolve(-1));
    });

    const deadline = Date.now() + this.startTimeoutMs;
    while (Date.now() < deadline) {
      const names = output.match(SOCKET_RE);
      if (names) {
        const name = names[names.length - 1];
        try {
          await access(path.join(this.tmp, name));
          this.socket = path.join(this.tmp, name);
          this.log.info("private display ready", { socket: name, width: this.width, height: this.height });
          return name;
        } catch { /* not created yet */ }
      }
      const code = await Promise.race([exited, new Promise(r => setTimeout(() => r(undefined), 100))]);
      if (code !== undefined) {
        await this.stop();
        throw new Error(`headless wayfire exited (${code}) before its display was ready: ${output.slice(-400)}`);
      }
    }
    await this.stop();
    throw new Error(`headless wayfire did not create a display within ${this.startTimeoutMs} ms: ${output.slice(-400)}`);
  }

  /**
   * Environment for a client of this display: absolute WAYLAND_DISPLAY, the user's runtime dir, and no 8x
   * antialiasing for CSS filters in WebKit (shell/src/webkit_env.rs has the reason).
   */
  env(base = childEnvironment()) {
    return { ...base, XDG_RUNTIME_DIR: this.runtimeDir, WAYLAND_DISPLAY: this.socket, GDK_BACKEND: "wayland", WEBKIT_SKIA_MSAA_SAMPLE_COUNT: "0" };
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      await exited;
      clearTimeout(timer);
    }
    if (this.tmp) await rm(this.tmp, { recursive: true, force: true });
    this.tmp = null;
  }
}
