// The machine agent's own process, seen from outside (apps/machine-agent/main.js). It holds the
// control channel for the whole computer, so a session's "Try again" has to reach it there.
//
// One request on one unix socket: { "op": "retry" }, with "opened": true when a view was opened rather
// than a button pressed → AgentConnectionService.retryNow()'s answer.
// Any local user may connect (the link's state is world-readable already, and one connection
// serves every user), so nothing else is accepted, and the
// owner limits how often a try really happens.
import net from "node:net";
import { EventEmitter } from "node:events";
import { chmod, unlink } from "node:fs/promises";

export const AGENT_CONTROL_SOCKET = "/run/appmage/machine-agent/control.sock";
const MAX_LINE = 1024;
const MAX_CLIENTS = 16;
const REQUEST_DEADLINE_MS = 5000;

/** The app server the machine agent's services see: a service lookup and the in-process event bus. */
export function createAgentAppServer(services, log = null) {
  const local = new EventEmitter();
  local.setMaxListeners(0);
  const events = { local, emit: (topic, data) => local.emit(topic, data), fireLocal: (topic, data) => local.emit(topic, data) };
  return {
    log,
    getEventManager: () => events,
    getService(name) {
      const service = services.get(name);
      if (!service) throw new Error(`Machine agent service is unavailable: ${name}`);
      return service;
    }
  };
}

/** Listens for retry requests; resolves to the server once it accepts connections. */
export async function serveAgentControl({ connection, path = AGENT_CONTROL_SOCKET, log = null }) {
  await unlink(path).catch(() => {}); // left by a process that was killed
  const server = net.createServer((socket) => {
    let text = "";
    let asked = false;
    const answer = (value) => { if (!socket.destroyed) socket.end(`${JSON.stringify(value)}\n`); };
    const deadline = setTimeout(() => { if (!asked) socket.destroy(); }, REQUEST_DEADLINE_MS);
    socket.on("close", () => clearTimeout(deadline));
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      if (asked) return;
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end < 0) { if (text.length > MAX_LINE) socket.destroy(); return; }
      asked = true;
      let op = null;
      let opened = false;
      try { const asking = JSON.parse(text.slice(0, end)); op = asking?.op; opened = asking?.opened === true; } catch {}
      if (op !== "retry") { answer({ ok: false, code: "UNKNOWN_REQUEST" }); return; }
      connection.retryNow({ opened }).then((result) => answer({ ok: true, ...result }), (error) => {
        log?.warn?.(`Control channel retry failed: ${error?.message}`);
        answer({ ok: false, code: "RETRY_FAILED" });
      });
    });
  });
  server.maxConnections = MAX_CLIENTS;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  server.on("error", (error) => log?.warn?.(`Machine agent control socket: ${error?.message}`));
  await chmod(path, 0o666); // the service's umask leaves it to its own user only
  return server;
}

/** Asks the machine agent to try now. Null when it does not answer (not running, or too old to). */
export function requestAgentRetry({ path = AGENT_CONTROL_SOCKET, timeoutMs = 25_000, opened = false } = {}) {
  return new Promise((resolve) => {
    let text = "";
    const socket = net.createConnection({ path });
    const finish = (value) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on("connect", () => socket.write(`${JSON.stringify({ op: "retry", ...(opened ? { opened: true } : {}) })}\n`));
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      const end = text.indexOf("\n");
      if (end < 0) return;
      try { const value = JSON.parse(text.slice(0, end)); finish(value?.ok === true ? value : null); } catch { finish(null); }
    });
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
  });
}
