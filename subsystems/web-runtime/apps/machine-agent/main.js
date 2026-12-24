import AgentConnectionService from "../system-ui-server/src/server/services/AgentConnectionService.js";
import RemoteSessionService from "../system-ui-server/src/server/services/RemoteSessionService.js";
import CommandExecutionService from "../system-ui-server/src/server/services/CommandExecutionService.js";
import { resolveBuildDefaultPortalUrl } from "../system-ui-server/src/server/services/portalUrlDefaults.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, writeFile } from "node:fs/promises";
import { MeshInspector } from "../system-ui-server/src/server/mesh/MeshInspector.js";
import SystemMetricsService from "../system-ui-server/src/server/services/SystemMetricsService.js";
import PlatformCapabilityService from "../system-ui-server/src/server/services/PlatformCapabilityService.js";
import { giveUpEnrollment } from "../system-ui-server/src/server/helpers/machine-enrollment.js";
import { createAgentAppServer, serveAgentControl } from "../system-ui-server/src/server/helpers/machine-agent-control.js";

const execFileAsync = promisify(execFile);
const meshInspector = new MeshInspector({ portalRpc: null });
const CONFIG_PATH = "/var/lib/appmage/machine-agent/agent-config.json";
const TOKEN_PATH = "/var/lib/appmage/machine-agent/agent-token";
const DELEGATION_MARKER = "/run/appmage/machine-agent/enrolled";

const REMOTE_COMMANDS = [
  "get-status",
  "ask-remote-session",
  "cancel-ask-remote-session",
  "create-remote-session",
  "remote-session-signal",
  "resize-remote-session",
  "reconnect-remote-session",
  "close-remote-session",
  "execute-job",
  "device-revoked",
  "de-enroll-machine"
];

// Every service this process has. A service used here finds the others only in this map
// (tests/machine-agent-services.test.js loads it and checks each name).
export const services = new Map();
// The one connectivity signal reaches this process's services on the same in-process
// event bus a session has, so the control channel pauses offline and reconnects when back.
const appServer = createAgentAppServer(services, console);

const remoteSessions = new RemoteSessionService(appServer, {
  uid: process.getuid?.() ?? 0,
  allowSystemUser: true,
  registryDir: "/run/appmage/machine-agent/remote-session-registry"
});
const commandExecution = new CommandExecutionService(appServer);
const connection = new AgentConnectionService(appServer, {
  allowSystemUser: true,
  configPath: CONFIG_PATH,
  tokenPath: TOKEN_PATH,
  statusPath: "/run/appmage/machine-agent/connected",
  allowedCommands: REMOTE_COMMANDS,
  // Carry mesh frames between the portal and appmage-meshd's control socket.
  meshBridge: true
});

const platform = new PlatformCapabilityService(appServer);
services.set("PlatformCapabilityService", platform);
// The heartbeat's load, memory and disk figures, read when a heartbeat or get-status asks.
services.set("SystemMetricsService", new SystemMetricsService(appServer, { summaryOnly: true }));
services.set("RemoteSessionService", remoteSessions);
services.set("CommandExecutionService", commandExecution);
services.set("AgentConnectionService", connection);
services.set("OSSupernet", {
  async getPortalUrl() {
    // This agent identity's own enrolled portal (may legitimately differ
    // from the desktop's) takes priority; otherwise defer to Root1's
    // machine-wide resolution, same as OSSupernet.getPortalUrl() -- never
    // an independently maintained default here.
    try {
      const { readFile } = await import("node:fs/promises");
      const cfg = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
      if (cfg.portalUrl) return cfg.portalUrl;
    } catch {}
    try {
      const { stdout } = await execFileAsync("/usr/lib/appmage/appmage-rootctl", ["system-portal-get"], { timeout: 15_000 });
      const parsed = JSON.parse(stdout.trim());
      if (parsed?.url) return parsed.url;
    } catch {}
    return resolveBuildDefaultPortalUrl();
  },
  // The heartbeat's `supernet`: the mesh status object (appmage-mesh-network.md §7.6) from
  // appmage-meshd's read-only status socket (this agent is in appmage-mesh-read).
  async getStatus() {
    return { supernet: await meshInspector.state() };
  },
  // The account removed this computer. Root1 does it (MachineRemoved: this user can't, and only it
  // may ask); then this process's own files are looked for once more.
  async detach() {
    const problems = await giveUpEnrollment({
      async clearRoot() {
        const { stdout } = await execFileAsync("/usr/lib/appmage/appmage-rootctl", ["machine-removed"], { timeout: 40_000 });
        const answer = JSON.parse(stdout.trim());
        if (answer?.ok !== true) throw new Error(`not done: ${[answer?.failed].flat().filter(Boolean).join(", ") || "unknown"}`);
      },
      files: [CONFIG_PATH, TOKEN_PATH, DELEGATION_MARKER],
      keepOnFailure: true
    });
    return { ok: !problems.length, problems };
  }
});

// Loaded by a test, the module only builds the services.
if (import.meta.main) await run();

async function run() {
  await platform.initialize();
  await remoteSessions.initialize();
  await commandExecution.initialize();
  try {
    await Promise.all([access(CONFIG_PATH), access(TOKEN_PATH)]);
    await writeFile(DELEGATION_MARKER, "enrolled\n", { mode: 0o644 });
  } catch {
    // An unenrolled machine agent remains idle and must not suppress user enrollment.
  }
  await connection.initialize();
  // "Try again" in a session wakes the connection here. Only while this process holds one.
  let control = null;
  if (connection.agentManagerUrl) {
    control = await serveAgentControl({ connection, log: connection.log }).catch((error) => {
      connection.log.warn(`Machine agent control socket unavailable: ${error?.message}`);
      return null;
    });
  }

  async function shutdown() {
    control?.close();
    await connection.destroy();
    await platform.destroy();
    await commandExecution.destroy?.();
    await remoteSessions.destroy();
    process.exit(0);
  }

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Keep the control plane alive even when no graphical user is logged in.
  // When unenrolled, neither service registers a timer or listening socket,
  // so the event loop has zero active handles. Bun busy-spins at ~100% CPU
  // in that state instead of blocking, so give it a real (inert) timer handle
  // to block on rather than an unresolvable Promise with nothing keeping it.
  await new Promise(() => {
    setInterval(() => {}, 2_147_483_647);
  });
}
