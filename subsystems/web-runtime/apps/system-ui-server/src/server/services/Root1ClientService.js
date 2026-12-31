import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import net from "net";
import { agentAnswer, agentLost } from "../helpers/root-refusal.js";
import { requireOwnApproval } from "../helpers/root-approvals.js";

/**
 * The only user-session transport for administrator-approved Root1 mutations.
 * The Rust session agent independently verifies this process and holds the
 * short-lived in-memory elevation grant; callers never invoke sudo or Root1
 * directly for protected operations.
 */
export default class Root1ClientService extends BaseService {
  connectAgent() {
    const socketPath = process.env.APPMAGE_SESSION_AGENT_SOCKET
      || `${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`}/appmage/session-agent.sock`;
    return net.createConnection(socketPath);
  }

  async *readAppImage(payload) {
    const socket = this.connectAgent();
    socket.setTimeout(60_000, () => socket.destroy(new Error("Update source timed out")));
    try {
      socket.write(JSON.stringify({ kind: "read-app-image", payload: JSON.stringify(payload) }) + "\n");
      let started = false;
      let remaining = payload.size;
      for await (let block of socket) {
        if (!started) {
          if (block[0] !== 1) throw new Error("Update source refused");
          started = true;
          block = block.subarray(1);
        }
        remaining -= block.length;
        if (remaining < 0) throw new Error("Update source exceeds its signed length");
        if (block.length) yield block;
      }
      if (!started || remaining) throw new Error("Incomplete update source");
    } finally {
      socket.destroy();
    }
  }

  async run(args, { timeout = 180_000, domain = "Privileged" } = {}) {
    await requireOwnApproval(this.appServer, args);
    return new Promise((resolve, reject) => {
      const socket = this.connectAgent();
      let response = "";
      const timer = setTimeout(() => socket.destroy(new Error("session privilege agent timed out")), timeout);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify({ kind: "run", args })}\n`));
      socket.on("data", chunk => { response += chunk; });
      socket.on("end", () => {
        clearTimeout(timer);
        try {
          resolve(agentAnswer(response, domain));
        } catch (error) {
          reject(error);
        }
      });
      socket.on("error", error => {
        clearTimeout(timer);
        // agentUnreachable: the request never reached the session agent (not started yet), so a
        // retry can't repeat anything Root1 did.
        const agentUnreachable = ["ENOENT", "ECONNREFUSED"].includes(error.code);
        const lost = agentUnreachable ? new Error(`${domain} operation failed: ${error.message}`) : agentLost(domain, error.message);
        reject(Object.assign(lost, { code: error.code, agentUnreachable }));
      });
    });
  }
}
