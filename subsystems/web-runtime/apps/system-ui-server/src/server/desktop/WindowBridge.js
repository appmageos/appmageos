/**
 * The desktop shell's window list and window actions (shell/src/toplevel.rs), over a socket in the session's
 * runtime folder. Never a network port: every account of the computer can open one.
 */
import http from "node:http";
import net from "node:net";
import path from "node:path";

export function windowBridgePath(env = process.env, uid = process.getuid?.()) {
  return path.join(env.XDG_RUNTIME_DIR || `/run/user/${uid}`, "appmage-windows.sock");
}

/** The connection that gets every window list from now on (4-byte length, then JSON). */
export function openWindowStream(socketPath = windowBridgePath()) {
  const socket = net.createConnection({ path: socketPath });
  socket.once("connect", () => socket.write("GET /toplevels/stream HTTP/1.1\r\nHost: shell\r\n\r\n"));
  return socket;
}

/** One request: {ok, status, value}. Rejects when the shell does not answer in time. */
export function askWindowBridge(route, { body, timeoutMs = 600, socketPath = windowBridgePath() } = {}) {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({
      socketPath, path: route, method: text === undefined ? "GET" : "POST", signal: AbortSignal.timeout(timeoutMs),
      headers: text === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(text) },
    }, async (response) => {
      try {
        const parts = [];
        for await (const part of response) parts.push(part);
        resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, value: JSON.parse(Buffer.concat(parts).toString("utf8")) });
      } catch (error) { reject(error); }
    });
    request.once("error", reject);
    request.end(text);
  });
}
