// AgentOsCfgBroker -- os-cfg for a sandboxed Assistant shell.
//
// The sandbox never sees the session's RPC socket. Its `os-cfg` is a shim that sends the
// argument list here, over a unix socket bound into that one sandbox. `authorize(argv)`
// decides with the conversation's permissions (see AgentToolRegistry._authorizeSandboxOsCfg):
// read-class commands run; others only when the user approved the top-level command that
// contains them, or a profile rule allows them. Allowed calls run the real os-cfg outside
// the sandbox with an argument vector (never a shell string); output streams back as JSON
// lines {o|e: base64} and a final {x: exitCode}.
import net from "node:net";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { BaseClass, childEnvironment } from "../../../../../user-session-server/src/runtime-kit/index.js";

const REQUEST_LIMIT = 64 * 1024;
const RUN_TIMEOUT_MS = 10 * 60 * 1000;

export class AgentOsCfgBroker extends BaseClass {
  /**
   * @param {{ socketPath: string, threadId: string, homeDir: string,
   *           authorize: (argv: string[]) => Promise<{ok: boolean, reason?: string}>,
   *           osCfgPath?: string }} options
   */
  constructor({ socketPath, threadId, homeDir, authorize, osCfgPath = "/usr/bin/os-cfg" }, appServer = null) {
    super(appServer);
    this.socketPath = socketPath;
    this.threadId = threadId;
    this.homeDir = homeDir;
    this.authorize = authorize;
    this.osCfgPath = osCfgPath;
    this.server = null;
    this.children = new Set();
  }

  async start() {
    await rm(this.socketPath, { force: true });
    this.server = net.createServer((client) => this._accept(client));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, () => { this.server.off("error", reject); resolve(); });
    });
    return this;
  }

  async stop() {
    for (const child of this.children) child.kill("SIGTERM");
    await new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    await rm(this.socketPath, { force: true }).catch(() => {});
  }

  _accept(client) {
    client.on("error", () => {});
    let buffer = "";
    const onData = (data) => {
      buffer += data;
      if (buffer.length > REQUEST_LIMIT) return client.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      client.off("data", onData);
      let request;
      try { request = JSON.parse(buffer.slice(0, end)); } catch { return this._finish(client, 64, "os-cfg: malformed request from the sandbox.\n"); }
      this._handle(client, request).catch((error) => this._finish(client, 70, `os-cfg: ${error.message}\n`));
    };
    client.setEncoding("utf8");
    client.on("data", onData);
  }

  _send(client, frame) {
    if (!client.destroyed) client.write(`${JSON.stringify(frame)}\n`);
  }

  _finish(client, code, stderr = "") {
    if (stderr) this._send(client, { e: Buffer.from(stderr).toString("base64") });
    this._send(client, { x: code });
    client.end();
  }

  async _handle(client, request) {
    const argv = Array.isArray(request?.argv) ? request.argv.map(String) : [];
    if (argv.length > 200 || argv.some((a) => a.length > 8192)) return this._finish(client, 64, "os-cfg: arguments too long.\n");
    // The sandbox's /tmp is private; anything else is the same path outside.
    const cwd = typeof request.cwd === "string" && request.cwd.startsWith("/") && !request.cwd.startsWith("/tmp") ? request.cwd : this.homeDir;
    const verdict = await this.authorize(argv, cwd); // a file it names is looked up from there
    this.log.info("Agent sandbox os-cfg", { threadId: this.threadId, argv: argv.slice(0, 6), allowed: verdict.ok, reason: verdict.reason || null });
    if (!verdict.ok) return this._finish(client, 77, `os-cfg: refused by the Assistant's permissions: ${verdict.reason}\n`);
    // APPMAGE_ACTOR: what this os-cfg does is the Assistant's, so UI calls refuse human-only
    // controls (helpers/agent-actor.js). Set here, outside the sandbox, so it cannot be dropped.
    // APPMAGE_THREAD: the conversation it runs for, whose permissions a new conversation gets.
    const child = spawn(this.osCfgPath, argv, { cwd, stdio: ["ignore", "pipe", "pipe"], env: childEnvironment({ APPMAGE_ACTOR: "assistant", APPMAGE_THREAD: String(this.threadId || "") }) });
    this.children.add(child);
    const timer = setTimeout(() => child.kill("SIGTERM"), RUN_TIMEOUT_MS);
    child.stdout.on("data", (d) => this._send(client, { o: d.toString("base64") }));
    child.stderr.on("data", (d) => this._send(client, { e: d.toString("base64") }));
    client.on("close", () => { if (child.exitCode === null) child.kill("SIGTERM"); });
    child.on("error", (error) => { clearTimeout(timer); this.children.delete(child); this._finish(client, 127, `os-cfg: ${error.message}\n`); });
    child.on("close", (code, signal) => { clearTimeout(timer); this.children.delete(child); this._finish(client, code ?? (signal ? 128 : 1)); });
  }
}
