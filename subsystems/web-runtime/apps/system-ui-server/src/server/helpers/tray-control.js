import http from "node:http";
import path from "node:path";

/**
 * The D-Bus daemon's tray control server listens only on a Unix socket in this user's
 * runtime directory (never TCP), so no other local user or process can click this user's tray.
 * Spec: desktop-shell-integration-architecture.md, "Daemon-only session endpoints".
 */
export function trayControlSocketPath(env = process.env, uid = process.getuid?.()) {
  return path.join(env.XDG_RUNTIME_DIR || `/run/user/${uid}`, "appmage-tray-control.sock");
}

export function trayControlRequest(route, payload, { socketPath = trayControlSocketPath(), timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    const postData = JSON.stringify(payload);
    const req = http.request({
      socketPath, path: route, method: "POST", timeout: timeoutMs,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(postData) }
    }, (res) => {
      let body = "";
      res.on("data", chunk => body += chunk);
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("timeout", () => req.destroy(new Error("Tray control timed out")));
    req.on("error", (e) => resolve({ status: 0, error: e.message }));
    req.write(postData);
    req.end();
  });
}
