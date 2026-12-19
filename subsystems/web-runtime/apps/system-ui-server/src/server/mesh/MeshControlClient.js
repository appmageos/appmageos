// The machine agent's end of appmage-meshd's control socket (spec §5.2, §7.2, P1-AC11).
//
// meshd authorizes us by SO_PEERCRED (signed frames only from the appmage-agent UID). This side
// can't read the server's credentials from Node/Bun, so before every connection it checks the
// socket itself: a socket inode owned by the appmage-mesh user, in a directory owned by that user
// and writable by nobody else. Anything else could be another process posing as meshd to collect
// the maps and register results the portal sends this machine; then nothing is sent.
import { lstat, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";
import { jsonLineRequest } from "./mesh-socket.js";

export const MESH_CONTROL_SOCKET = "/run/appmage/mesh/control.sock";
export const MESHD_USER = "appmage-mesh";

/** UID of a system user from /etc/passwd (system users are never homed). */
export async function systemUid(name, passwd = "/etc/passwd") {
  const line = (await readFile(passwd, "utf8")).split("\n").find((l) => l.split(":")[0] === name);
  const uid = line ? Number(line.split(":")[2]) : NaN;
  return Number.isInteger(uid) ? uid : null;
}

export class MeshControlClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.socketPath]
   * @param {() => Promise<number|null>} [opts.meshdUid] who must own the socket
   */
  constructor({ socketPath = MESH_CONTROL_SOCKET, meshdUid = () => systemUid(MESHD_USER), timeoutMs = 10_000, fs = { lstat, stat } } = {}) {
    this.socketPath = socketPath;
    this.fs = fs;
    this.meshdUid = meshdUid;
    this.timeoutMs = timeoutMs;
    this.log = Logger.getLogger("os-core", "MeshControlClient");
  }

  /** @returns {Promise<{ok: true} | {ok: false, code: string, error: string}>} */
  async verifyServer() {
    const want = await this.meshdUid().catch(() => null);
    if (want === null || want === undefined) return { ok: false, code: "MESH_OFF", error: `no ${MESHD_USER} user on this computer` };
    let sock, dir;
    try {
      [sock, dir] = await Promise.all([this.fs.lstat(this.socketPath), this.fs.stat(path.dirname(this.socketPath))]);
    } catch (error) {
      return { ok: false, code: "MESH_OFF", error: error.code === "ENOENT" ? "appmage-meshd is not running" : error.message };
    }
    const ok = sock.isSocket() && sock.uid === want && dir.isDirectory() && dir.uid === want && (dir.mode & 0o022) === 0;
    return ok ? { ok: true } : { ok: false, code: "MESH_IMPOSTOR", error: "the mesh control socket is not appmage-meshd's" };
  }

  async request(request) {
    const server = await this.verifyServer();
    if (!server.ok) {
      if (server.code === "MESH_IMPOSTOR") this.log.error("refusing a mesh control socket not owned by appmage-meshd", { path: this.socketPath });
      return server;
    }
    return jsonLineRequest(this.socketPath, request, { timeoutMs: this.timeoutMs, log: this.log });
  }
}
