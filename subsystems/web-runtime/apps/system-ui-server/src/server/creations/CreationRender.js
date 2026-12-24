// Render a creation's pages headless for the run check and the AI review.
//
// A private Wayland display (wayfire on the wlroots headless backend, the one Studio's offline
// renderer uses: helpers/HeadlessDisplay.js) hosts WebKitGTK running creation-render.py, so
// nothing appears on the person's desktop.
// Each page reports its errors, whether it drew anything, how many animation frames ran, and a
// PNG of what it showed. Under systemd the renderer runs as its own transient user unit: the
// session runtime is protected from the OOM killer and a WebKit child must not inherit that.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HeadlessDisplay } from "../helpers/HeadlessDisplay.js";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";

const SCRIPT = fileURLToPath(new URL("./creation-render.py", import.meta.url));

function runLines(program, args, { env, onLine, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(program, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) { onLine(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: -1, stderr: error.message }); });
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

/**
 * A private headless display; `stop()` removes it. The socket is an absolute path inside a private
 * 0700 directory, never $XDG_RUNTIME_DIR/wayland-N, where remote-session tooling looks for the
 * person's compositor (the same display Studio renders on).
 */
export async function startDisplay({ width = 1280, height = 900, runtimeDir = process.env.XDG_RUNTIME_DIR, wayfire = "wayfire", startTimeoutMs = 8000 } = {}) {
  if (!runtimeDir) throw Object.assign(new Error("XDG_RUNTIME_DIR is not set; no private display for the run check."), { code: "NO_DISPLAY" });
  const display = new HeadlessDisplay({ width, height, runtimeDir, wayfire, startTimeoutMs, prefix: "appmage-creation-display-" });
  try {
    await display.start();
  } catch (error) {
    throw Object.assign(new Error(`The private display for the run check did not start: ${error.message}`), { code: "NO_DISPLAY" });
  }
  return { socket: display.socket, runtimeDir, env: (base) => display.env(base), stop: () => display.stop() };
}

/**
 * Render pages: [{ id, html (file path), width, height, out (png path), settleMs? }].
 * @returns {Promise<Record<string, {ok:boolean, error?:string, errors?:string[], frames?:number, text?:number, elements?:number, canvases?:number, box?:number[], screenshot?:string}>>}
 */
export async function renderPages(pages, { timeoutMs = 45_000, python = "python3", isolate = Boolean(process.env.INVOCATION_ID) } = {}) {
  const width = Math.max(640, ...pages.map((p) => Number(p.width) || 0));
  const height = Math.max(480, ...pages.map((p) => Number(p.height) || 0));
  const display = await startDisplay({ width, height });
  const jobDir = await mkdtemp(path.join(os.tmpdir(), "creation-render-"));
  try {
    const jobFile = path.join(jobDir, "job.json");
    await writeFile(jobFile, JSON.stringify({ pages }));
    const envVars = display.env({});
    const unit = `appmage-creation-render-${process.pid}-${Date.now().toString(36)}`;
    const [program, args] = isolate
      ? ["systemd-run", ["--user", "--pipe", "--wait", "--collect", "--quiet", `--unit=${unit}`, "--property=Description=AppMageOS creation run check",
        "--property=MemoryMax=1500M", "--property=OOMScoreAdjust=800", ...Object.keys(envVars).map((name) => `--setenv=${name}`), "--", python, SCRIPT, jobFile]]
      : [python, [SCRIPT, jobFile]];
    const results = {};
    let failure = null;
    const run = await runLines(program, args, {
      env: childEnvironment(envVars), timeoutMs,
      onLine: (line) => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.event === "page") { const { event: _e, id, ...rest } = message; results[id] = rest; }
        if (message.event === "error") failure = message.message;
      },
    });
    if (isolate && run.code !== 0) spawn("systemctl", ["--user", "stop", `${unit}.service`], { stdio: "ignore" }).on("error", () => {});
    for (const page of pages) {
      if (!results[page.id]) results[page.id] = { ok: false, error: failure || `The renderer stopped (${run.code}) before this page: ${run.stderr.trim().slice(-300)}` };
    }
    return results;
  } finally {
    await display.stop();
    await rm(jobDir, { recursive: true, force: true });
  }
}
