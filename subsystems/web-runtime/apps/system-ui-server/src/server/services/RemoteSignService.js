import { stat } from "node:fs/promises";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import RemoteRootClient from "./remote-session/RemoteRootClient.js";

const SESSIONS_DIR = "/run/appmage/remote-sessions";
const POLL_MS = 5000;
/** Sessions that show no screen of this computer. */
const NO_SCREEN = ["input", "virtual"];

/** What may be known before anybody has signed in: that a session shows this screen, and its kind. Nothing else. */
export function loginSignOf(sessions) {
  // Every shared screen has pointer and keyboard; only a kind that certainly has none counts as "view".
  const kinds = (Array.isArray(sessions) ? sessions : []).filter((session) => !NO_SCREEN.includes(session?.mode)).map((session) => session?.mode === "view" ? "view" : "control");
  return { showing: kinds.length > 0, kind: kinds.includes("control") ? "control" : kinds[0] || null };
}

/**
 * The remote sessions that show this account's desktop, for the sign on that desktop. Root1 knows every one of them,
 * also those the machine agent opened (appmageos-unified-remote-streaming-architecture.md, "The sign on the computer").
 */
export default class RemoteSignService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.root = config.rootClient || new RemoteRootClient(config);
    this.dir = config.sessionsDir || SESSIONS_DIR;
    this.pollMs = config.pollMs ?? POLL_MS;
    this.sessions = [];
  }

  async initialize() {
    await super.initialize();
    if (!this.pollMs) return;
    this._timer = setInterval(() => this.refresh(), this.pollMs);
    this._timer.unref?.();
  }

  /** Whether any session exists: the folder of each is one more link of theirs. Root1 is asked only then, or when it is not known. */
  async _any() {
    try { return (await stat(this.dir)).nlink > 2; } catch (error) { return error?.code !== "ENOENT"; }
  }

  async refresh() {
    if (this._running) return this._running;
    this._running = this._read().finally(() => { this._running = null; });
    return this._running;
  }

  async _read() {
    let sessions = [];
    if (await this._any()) {
      try { sessions = (await this.root.here())?.sessions || []; } catch (error) {
        // Not known is not "none": what was shown stays.
        if (!this._failed) this.log.warn("Remote sessions on this desktop are unknown", { error: error?.message });
        this._failed = true;
        return this.sessions;
      }
    }
    this._failed = false;
    if (JSON.stringify(sessions) !== JSON.stringify(this.sessions)) {
      this.sessions = sessions;
      this.appServer?.io?.emit("remote-sign-changed", { sessions });
      // The login screen gets an event of its own, with the two values only.
      this.appServer?.io?.emit("remote-login-sign-changed", loginSignOf(sessions));
    }
    return this.sessions;
  }

  /** loginSignOf() of the sessions there are now. Fails while Root1 cannot say, so that nobody reads it as "none". */
  async loginSign() {
    const sessions = await this.refresh();
    if (this._failed) throw new Error("Whether a remote session shows this screen is not known now.");
    return loginSignOf(sessions);
  }

  /** Ends one of them. Root1 decides whether this account may. */
  async end(sessionId) {
    if (!(await this.refresh()).some((session) => session.sessionId === sessionId)) return { ok: true, ended: false };
    await this.root.close(sessionId);
    await this.refresh();
    return { ok: true, ended: true };
  }

  async onServerStop() { this.destroy(); }

  destroy() { clearInterval(this._timer); }
}
