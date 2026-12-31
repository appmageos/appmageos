import { contractError } from "@appmage/app-sdk";

const CLOSE_WAIT_MS = 5000;
const EXIT_WAIT_MS = 4500;
const POLL_MS = 300;

const windowKey = (item) => String(item.compositorId || item.id);

/**
 * Ends one application of the list the way a person would: its windows are asked to close first, so an app
 * with unsaved work can ask about it. Only when no window is left are the processes that stay behind told to
 * end. Apps that run inside the desktop share their processes with it, so only their windows are closed.
 */
export class ApplicationEnder {
  constructor({ rpc, terminate, wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)), now = () => Date.now() }) {
    this.rpc = rpc;
    this.terminate = terminate;   // (process, force) => { success, error }
    this.wait = wait;
    this.now = now;
  }

  /** Processes that belong to this app alone: never the desktop's, a service's, a Box's or a container's. */
  static ownsProcesses(app) {
    if (!app || app.sharedRuntime || !app.pids?.some(pid => pid > 1)) return false;
    if (app.kind === "flatpak" || app.kind === "windows") return true;
    return app.kind === "native" && /^(executable:|app-)/u.test(String(app.id));
  }

  static canEnd(app) { return Boolean(app?.windows?.length) || ApplicationEnder.ownsProcesses(app); }

  /** @returns {Promise<{ended: boolean, state: "ended"|"open"|"running", canForce: boolean}>} */
  async end(app, { force = false } = {}) {
    const canForce = ApplicationEnder.ownsProcesses(app);
    if (force && !canForce) throw contractError("CONTROL_NOT_ACTIONABLE", "This app runs inside the desktop: only its windows can be closed");
    if (!force) {
      await this.closeWindows(app);
      if (!await this.until(CLOSE_WAIT_MS, async () => (await this.openWindows(app)).length === 0)) return { ended: false, state: "open", canForce };
    }
    if (!canForce) return { ended: true, state: "ended", canForce };
    // Most apps end by themselves with their last window.
    if (!force && await this.until(EXIT_WAIT_MS, async () => (await this.processesOf(app)).length === 0)) return { ended: true, state: "ended", canForce };
    let refusal = null;
    for (const item of await this.processesOf(app)) {
      const result = await this.terminate(item, force);
      if (!result?.success) refusal = result?.error || "The signal was not delivered";
    }
    const gone = await this.until(EXIT_WAIT_MS, async () => (await this.processesOf(app)).length === 0);
    if (!gone && refusal) throw contractError("CONTROL_NOT_ACTIONABLE", String(refusal).slice(0, 200));
    return { ended: gone, state: gone ? "ended" : "running", canForce };
  }

  async closeWindows(app) {
    await Promise.allSettled((app.windows || []).map(item => this.rpc("DesktopWindowRpc.performAction", {
      id: windowKey(item), action: "close", ...(item.nativeIncarnation ? { expectedIncarnation: String(item.nativeIncarnation) } : {})
    })));
  }

  async openWindows(app) {
    const mine = new Set((app.windows || []).map(windowKey));
    if (!mine.size) return [];
    return ((await this.rpc("DesktopWindowRpc.listWindows")) || []).filter(item => mine.has(windowKey(item)));
  }

  /** The app's processes in a sample taken after this call: the server's own grouping, zombies left out. */
  async processesOf(app) {
    const asked = this.now();
    for (;;) {
      const sample = await this.rpc("SystemRpc.getSystemMetricsSnapshot");
      if (Number(sample?.timestamp) > asked) {
        const pids = new Set(sample.applications?.find(item => item.id === app.id)?.pids || []);
        return (sample.processes || []).filter(item => pids.has(item.pid) && item.pid > 1 && item.state !== "Z");
      }
      if (this.now() - asked > EXIT_WAIT_MS) throw contractError("STATE_UNAVAILABLE", "The process list is not being updated");
      await this.wait(POLL_MS);
    }
  }

  async until(limitMs, done) {
    const deadline = this.now() + limitMs;
    for (;;) {
      if (await done()) return true;
      if (this.now() >= deadline) return false;
      await this.wait(POLL_MS);
    }
  }
}
