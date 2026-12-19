import { createServer } from "node:net";
import { CapacityReservations } from "./BoxAdmission.js";
import { frameLimit } from "./BoxCapacityClient.js";

// Only session services in the socket group participate. Never accept file
// paths, operations on another connection, or a client-supplied reservation ID.
function checkMessage(budget, message, resources) {
  const { plan, reserve } = message;
  if (typeof reserve !== "boolean" || !Array.isArray(plan?.disks) || !plan.disks.length || plan.disks.length > 32) return;
  if (plan.scopes !== undefined) {
    if (!Array.isArray(plan.scopes) || plan.scopes.length > 32) return;
    for (const scope of plan.scopes) {
      if (typeof scope?.id !== "string" || !/^[0-9]{1,20}$/.test(scope.id)) return;
      resources.add("memory:" + scope.id);
    }
  }
  for (const disk of plan.disks) {
    if (typeof disk?.volume !== "string" || !/^[0-9]{1,20}$/.test(disk.volume)
        || typeof disk.role !== "string" || !/^[a-zA-Z0-9 /_-]{1,80}$/.test(disk.role)) return;
    resources.add(disk.volume);
    if (resources.size > 64) return;
  }
  try { return { result: budget.check(plan, reserve) }; }
  catch (error) {
    if (!error.code?.startsWith("BOX_")) throw error;
    return { error: { ...error, message: error.message } };
  }
}

export function capacityServer({ idleMs = 0 } = {}) {
  const budget = new CapacityReservations();
  let idle;
  let connections = 0;
  const server = createServer(socket => {
    clearTimeout(idle);
    connections++;
    socket.once("close", () => {
      // systemd keeps the listening descriptor. Drop the worker between bursts.
      if (--connections === 0 && idleMs && server.listening) {
        idle = setTimeout(() => server.close(), idleMs);
      }
    });
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    budget.run(async () => {
      const resources = new Set();
      let buffer = "";
      for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          if (end > frameLimit) return false;
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (message === null) return true;
          const reply = message === "ready" ? { result: true } : checkMessage(budget, message, resources);
          if (!reply || !socket.write(JSON.stringify(reply) + "\n")) return false;
        }
        if (buffer.length > frameLimit) return false;
      }
      return false;
    }).then(released => {
      if (released) socket.end('{"result":true}\n');
      else socket.destroy();
    }).catch(() => socket.destroy());
  });
  server.on("close", () => clearTimeout(idle));
  server.maxConnections = 256;
  return server;
}

if (import.meta.main) {
  if (Number(process.env.LISTEN_PID) !== process.pid || process.env.LISTEN_FDS !== "1") {
    throw new Error("Expected one systemd capacity socket");
  }
  capacityServer({ idleMs: 30000 }).listen({ fd: 3 });
}
