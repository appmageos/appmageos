// The session's read-only view of appmage-meshd (spec §7.2): one JSON request line on
// /run/appmage/mesh/status.sock, one JSON reply line. The socket is group appmage-mesh-read and
// meshd answers only reads on it (status, peers, path, has-tuple); mutations go through Root1.
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { jsonLineRequest } from "./mesh-socket.js";

export const MESH_STATUS_SOCKET = "/run/appmage/mesh/status.sock";

export class MeshStatusClient {
  constructor({ socketPath = MESH_STATUS_SOCKET, timeoutMs = 3000 } = {}) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
    this.log = Logger.getLogger("os-core", "MeshStatusClient");
  }

  /**
   * @param {{op: "status"|"peers"|"path"|"has-tuple"} & object} request
   * @returns {Promise<object>} meshd's reply, or { ok:false, code:"MESH_OFF" } when meshd is not running
   */
  async request(request) {
    const reply = await jsonLineRequest(this.socketPath, request, { timeoutMs: this.timeoutMs, log: this.log });
    if (reply.code === "MESH_UNAVAILABLE" && reply.errno === "EACCES") {
      return { ok: false, code: "MESH_UNAVAILABLE", error: "This session may not read the mesh status (group appmage-mesh-read)." };
    }
    return reply;
  }
}
