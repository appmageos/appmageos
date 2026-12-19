// One JSON request line, one JSON reply line, on one of appmage-meshd's unix sockets
// (control.sock or status.sock). Shared by MeshStatusClient and MeshControlClient.
import net from "node:net";

const MAX_REPLY = 1 << 20;

/** @returns {Promise<object>} meshd's reply, or { ok:false, code } (MESH_OFF when meshd isn't listening) */
export function jsonLineRequest(socketPath, request, { timeoutMs = 3000, log = null } = {}) {
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const finish = (value) => { if (done) return; done = true; sock.destroy(); resolve(value); };
    const sock = net.createConnection(socketPath);
    sock.setTimeout(timeoutMs, () => finish({ ok: false, code: "MESH_TIMEOUT", error: "appmage-meshd did not answer in time" }));
    sock.on("connect", () => sock.write(`${JSON.stringify(request)}\n`));
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.length > MAX_REPLY) return finish({ ok: false, code: "MESH_BAD_REPLY", error: "reply too large" });
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try { finish(JSON.parse(buf.slice(0, nl))); } catch { finish({ ok: false, code: "MESH_BAD_REPLY", error: "reply is not JSON" }); }
    });
    sock.on("end", () => finish({ ok: false, code: "MESH_BAD_REPLY", error: "meshd closed without a reply" }));
    sock.on("error", (error) => {
      const off = error.code === "ENOENT" || error.code === "ECONNREFUSED";
      if (!off) log?.warn("mesh socket error", { code: error.code });
      finish(off
        ? { ok: false, code: "MESH_OFF", error: "The mesh is not running on this computer (appmage-meshd is stopped or not enrolled)." }
        : { ok: false, code: "MESH_UNAVAILABLE", errno: error.code, error: error.message });
    });
  });
}
