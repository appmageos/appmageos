import net from "node:net";
import path from "node:path";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * Where the per-user file name index (appmage-file-index) listens and reads its
 * configuration. Both sit directly in the runtime dir, not in its appmage/ folder, which another
 * user unit owns and systemd removes when that unit restarts.
 */
export function fileIndexPaths(env = process.env) {
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${typeof process.getuid === "function" ? process.getuid() : 0}`;
  return { socket: path.join(runtime, "appmage-file-index.sock"), config: path.join(runtime, "appmage-file-index.json") };
}

/**
 * One request to the file name index over its local socket (newline-delimited JSON).
 * Every call resolves: the reply, or null when the index is not running or too slow, so callers
 * fall back to what they did before the index existed.
 */
export class FileIndexClient extends BaseClass {
  constructor(appServer, { socketPath = fileIndexPaths().socket, timeoutMs = 400 } = {}) {
    super(appServer);
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
  }

  request(body, { timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      let buffer = "";
      const socket = net.createConnection(this.socketPath);
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.log.warn("File index did not answer in time", { op: body?.op, timeoutMs });
        finish(null);
      }, timeoutMs);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify(body)}\n`));
      socket.on("data", (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        try { finish(JSON.parse(buffer.slice(0, newline))); }
        catch (err) { this.log.warn("File index sent an unreadable reply", { error: err.message }); finish(null); }
      });
      socket.on("error", () => finish(null)); // not running: the caller falls back
      socket.on("close", () => finish(null));
    });
  }

  /** { ok, building, covered, count, results: [{ path, name, kind, match, depth }] } or null. */
  search({ q, limit = 20, under = null, kind = null } = {}, options) {
    return this.request({ op: "search", q: String(q || ""), limit, ...(under ? { under } : {}), ...(kind ? { kind } : {}) }, options);
  }

  status(options) {
    return this.request({ op: "status" }, options);
  }

  reloadConfig(options) {
    return this.request({ op: "reload-config" }, { timeoutMs: 2000, ...options });
  }

  rebuild(options) {
    return this.request({ op: "rebuild" }, { timeoutMs: 2000, ...options });
  }
}
