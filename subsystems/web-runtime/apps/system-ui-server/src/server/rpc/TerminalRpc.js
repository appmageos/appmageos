import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const SessionOptions = z.object({
  profile: z.string().optional(),
  shell: z.string().optional(),
  cwd: z.string().optional(),
  title: z.string().optional(),
  // a restored tab must keep a user-locked title and (through it) its saved identity: dropped here, the match failed silently
  titleLocked: z.boolean().optional(),
  closeBehavior: z.enum(["terminate-on-close", "keep-until-logout", "restore-fresh"]).optional(),
  cols: z.number().int().optional(),
  rows: z.number().int().optional(),
  box: z.object({ id: z.string().uuid(), requestId: z.string().uuid().optional(), tool: z.string().min(1).max(128).optional() }).strict().optional(),
  command: z.string().max(8192).optional()
}).optional();

export default class TerminalRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Files", "org.appmage.Machines", "org.appmage.Terminal"]; // Files: its terminal drawer
  async serviceAndUser() {
    const service = await this.appServer.getService("PtySessionService");
    const identity = await this.appServer.getService("OSIdentityService");
    return { service, user: identity.requireCurrentUser() };
  }

  // A PTY runs whatever it is given (createSession/restoreSession take a command; writeInput types
  // into the shell): runsCode, so the Assistant asks the person every time, in every mode.
  @rpcMethod({ permission: "system-only", risk: "outward", runsCode: true, description: "Create a local PTY session.", schema: SessionOptions })
  async createSession(params = {}) {
    const { service, user } = await this.serviceAndUser();
    return service.createSession(user, this.socket?.id, params);
  }

  @rpcMethod({ permission: "system-only", risk: "outward", runsCode: true, description: "Restore a local PTY from safe metadata.", schema: SessionOptions })
  async restoreSession(params = {}) {
    const { service, user } = await this.serviceAndUser();
    return service.createFromRestore(user, this.socket?.id, params);
  }

  @rpcMethod({ permission: "system-only", description: "Attach this window to an existing PTY.", schema: z.object({ sessionId: z.string().uuid() }) })
  async attachSession({ sessionId }) {
    const { service, user } = await this.serviceAndUser();
    return service.attachSession(user, this.socket?.id, sessionId);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List PTYs owned by the current Unix user.", schema: z.object({}).optional() })
  async listSessions() {
    const { service, user } = await this.serviceAndUser();
    return service.listSessions(user);
  }

  @rpcMethod({ permission: "system-only", risk: "outward", runsCode: true, description: "Admit bounded input to a PTY owned by the current Unix user; admission is not shell command success.", schema: z.object({
    sessionId: z.string().uuid(), data: z.string().min(1).max(8192)
  }) })
  async writeInput({ sessionId, data }) {
    const { service, user } = await this.serviceAndUser();
    return service.writeInput(user, sessionId, data);
  }

  @rpcMethod({ private: "terminal", risk: "read", permission: "system-only", description: "Read a bounded recent output/status snapshot from an owned PTY; output may contain ANSI escapes and private terminal data.", schema: z.object({
    sessionId: z.string().uuid(), maxBytes: z.number().int().min(256).max(16384).optional()
  }) })
  async readOutputSnapshot({ sessionId, maxBytes }) {
    const { service, user } = await this.serviceAndUser();
    return service.readOutputSnapshot(user, sessionId, maxBytes);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List available local terminal profiles.", schema: z.object({}).optional() })
  async listProfiles() {
    const { service, user } = await this.serviceAndUser();
    return service.listProfiles(user);
  }

  @rpcMethod({ permission: "system-only", description: "Detach this window from a PTY.", schema: z.object({ sessionId: z.string().uuid() }) })
  async detachSession({ sessionId }) {
    const { service, user } = await this.serviceAndUser();
    return service.detachSession(user, this.socket?.id, sessionId);
  }

  @rpcMethod({ permission: "system-only", risk: "read", description: "List the owned PTYs that run a program now (not a shell at its prompt), with the program's name and whether closing this window ends it.", schema: z.object({
    sessionIds: z.array(z.string().uuid()).max(256).optional()
  }).optional() })
  async runningPrograms({ sessionIds } = {}) {
    const { service, user } = await this.serviceAndUser();
    return service.runningPrograms(user, { sessionIds, socketId: this.socket?.id });
  }

  @rpcMethod({ permission: "system-only", description: "Close and terminate a PTY. While a program runs in it this is refused with code PROGRAM_RUNNING and its name; endProgram: true ends the program too, only when the person asked for that.", schema: z.object({
    sessionId: z.string().uuid(), endProgram: z.boolean().optional()
  }) })
  async closeSession({ sessionId, endProgram = false }) {
    const { service, user } = await this.serviceAndUser();
    if (!endProgram) {
      const [running] = await service.runningPrograms(user, { sessionIds: [sessionId] });
      if (running) return { success: false, code: "PROGRAM_RUNNING", program: running.program };
    }
    return service.closeSession(user, sessionId);
  }

  @rpcMethod({ permission: "system-only", description: "Set or unlock a terminal tab title.", schema: z.object({
    sessionId: z.string().uuid(), title: z.string().max(256).nullable(), locked: z.boolean()
  }) })
  async setSessionTitle({ sessionId, title, locked }) {
    const { service, user } = await this.serviceAndUser();
    return service.setSessionTitle(user, sessionId, { title, locked });
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get safe terminal restore descriptors.", schema: z.object({}).optional() })
  async getRestoreState() {
    const { service, user } = await this.serviceAndUser();
    return service.getRestoreState(user);
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Persist terminal tab order and active tab.",
    schema: z.object({ sessionIds: z.array(z.string().uuid()), activeSessionId: z.string().uuid().nullable().optional() })
  })
  async saveRestoreOrder(params) {
    const { service, user } = await this.serviceAndUser();
    return service.saveRestoreOrder(user, params);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get terminal preferences.", schema: z.object({}).optional() })
  async getSettings() {
    const { service, user } = await this.serviceAndUser();
    return service.getSettings(user);
  }

  @rpcMethod({ permission: "system-only", description: "Save terminal preferences.", schema: z.object({
    closeBehavior: z.enum(["terminate-on-close", "keep-until-logout", "restore-fresh"]).optional(),
    restoreLastSession: z.boolean().optional(),
    renderer: z.enum(["auto", "webgl", "dom"]).optional(),
    scrollback: z.number().int().optional(),
    fontSize: z.number().int().optional(),
    cursorBlink: z.boolean().optional(),
    defaultProfile: z.string().optional(),
    tabsOrientation: z.enum(["horizontal", "vertical"]).optional(),
    textZoom: z.object({ profile: z.string().min(1).max(64), steps: z.number().int().min(-40).max(40) }).optional()
  }) })
  async saveSettings(params) {
    const { service, user } = await this.serviceAndUser();
    return service.saveSettings(user, params);
  }
}
