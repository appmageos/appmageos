import { withStderrLimit } from "../helpers/app-stderr-limit.js";
import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "child_process";
import fs from "fs";
import path from "path";


/** gsettings itself, or a script of ours that calls it (the screen reader's keys). */
const setsDesktopKeys = ([program, flag, script]) => program === "gsettings" || (program === "sh" && flag === "-c" && /\bgsettings set\b/u.test(script));

/** gsettings ends with 0 even when nothing was written; only its warning tells. Returns that line, or null. */
function settingNotWritten(stderr) {
  return String(stderr || "").split("\n").find((line) => /failed to commit changes to dconf|settings will not be saved/iu.test(line))?.trim() || null;
}

export default class OSProcessService extends BaseService {
  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    this.configuration = await this.appServer.getService("OSConfigurationService");
  }

  nativePreferences(user = this.identity.requireCurrentUser()) {
    return this.configuration?.getNativeEnvironmentForUser(user) || {};
  }

  buildUserEnvironment(user = this.identity.requireCurrentUser()) {
    const runtimeDir = user.runtimeDir || `/run/user/${user.uid}`;
    return childEnvironment({
      ...this.nativePreferences(user),
      HOME: user.home,
      USER: user.username,
      LOGNAME: user.username,
      XDG_RUNTIME_DIR: runtimeDir,
      WAYLAND_DISPLAY: this.findWaylandDisplay(runtimeDir),
      DISPLAY: process.env.DISPLAY || ":0",
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus`,
      // pamixer (libpulse) needs explicit PULSE_RUNTIME_PATH to find PipeWire's pulse socket.
      // Without it, libpulse tries to mkdir the path and fails with EACCES.
      PULSE_RUNTIME_PATH: `${runtimeDir}/pulse`,
    });
  }

  /**
   * {file, args, env} for a program of the person. ARGV is the program and its arguments as a list: nothing here is
   * read by a shell, so a value stays one argument. The command carries no value of the environment (others can
   * read a command line, and it reaches logs and error messages): run it with `env`, or call runUserCommand.
   */
  buildUserCommand(argv, { transientUnit = false, secretEnv = {}, user = this.identity.getCurrentUser() } = {}) {
    if (!Array.isArray(argv) || !argv[0] || argv.some((part) => typeof part !== "string")) {
      throw new Error("A program and its arguments are required, as a list.");
    }

    const env = { ...this.buildUserEnvironment(user), ...secretEnv };
    let command = argv;
    if (transientUnit) {
      // Names only: systemd-run takes each value from its own environment. systemd would replace $NAME in the
      // arguments too: --expand-environment=no.
      const unit = ["--collect", "--property=KillMode=process", "--expand-environment=no", ...Object.keys(env).map((name) => `--setenv=${name}`)];
      // Blocking calls wait for the transient service and capture its
      // output and exit status. Interactive launches return after dispatch;
      // their stdout is chatter and is dropped; stderr (warnings, crashes)
      // reaches the journal at warning level, so it is kept under
      // MaxLevelStore=notice, through a per-app limit (app-stderr-limit.js;
      // logging standard, "Log and write budget": Audacity wrote 1467
      // journal lines in 10 minutes on VM manual, 2026-12-17).
      command = transientUnit === "blocking"
        ? ["systemd-run", "--user", "--pipe", "--wait", "--quiet", ...unit, "--", ...argv]
        : ["systemd-run", "--user", "--no-block", ...unit, "--property=SuccessExitStatus=0 143", "--property=StandardOutput=null",
          "--property=StandardError=journal", "--property=SyslogLevel=warning", "--", ...withStderrLimit(argv)];
    }

    if (process.getuid?.() === 0) {
      if (user.username !== "root") command = ["runuser", "-u", user.username, "--", ...command];
    } else if (user.username === "root" || user.uid === 0) {
      throw new Error("Root commands must use a typed Root1 operation.");
    }

    return { env, file: command[0], args: command.slice(1) };
  }

  launchUserCommand(argv, options = {}) {
    const resolved = this.buildUserCommand(argv, { ...options, transientUnit: true });
    this.log.info(`OSProcessService: launching ${argv[0]} for ${resolved.env.USER}`);
    return new Promise((resolve) => {
      execFile(resolved.file, resolved.args, { env: resolved.env, timeout: options.timeout || 10_000 }, (err) => {
        resolve({ success: !err, error: err?.message || null });
      });
    });
  }

  runUserCommand(argv, options = {}) {
    const resolved = this.buildUserCommand(argv, options);
    let timeoutId = null;
    return new Promise((resolve) => {
      const child = execFile(resolved.file, resolved.args, { env: resolved.env }, (err, stdout, stderr) => {
        if (timeoutId) clearTimeout(timeoutId);
        const unwritten = !err && setsDesktopKeys(argv) ? settingNotWritten(stderr) : null;
        resolve({ success: !err && !unwritten, error: err?.message || unwritten, code: err?.code ?? 0, signal: err?.signal || null, stdout: stdout || "", stderr: stderr || "" });
      });
      // Kill the child if caller specified a timeout (prevents zombie processes)
      if (options.timeout) {
        timeoutId = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, options.timeout);
      }
    });
  }

  findWaylandDisplay(runtimeDir) {
    if (process.env.WAYLAND_DISPLAY) return process.env.WAYLAND_DISPLAY;
    try {
      // Sort descending by numeric suffix so we always pick the most recently
      // started compositor (e.g. wayland-1 over a stale wayland-0 socket).
      const sockets = fs.readdirSync(runtimeDir) // sync-ok: one tmpfs readdir while building a launch environment
        .filter(name => /^wayland-\d+$/.test(name))
        .sort((a, b) => {
          const na = parseInt(a.split("-")[1], 10);
          const nb = parseInt(b.split("-")[1], 10);
          return nb - na;
        });
      // Verify the socket file is actually accessible (not a stale lock)
      for (const sock of sockets) {
        try {
          fs.accessSync(path.join(runtimeDir, sock)); // sync-ok: tmpfs access check, same lookup
          return sock;
        } catch { /* skip inaccessible sockets */ }
      }
    } catch {
      // Fall through to the common compositor default.
    }
    return "wayland-0";
  }
}
