import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { machineId } from "../services/machines/types/MachinesTypes.js";

export default class MachinesConsoleRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  /**
   * The only way a console session names a VM: an owned, user-scope incus-vm component. The runtime name (and therefore the SPICE
   * socket) is derived here on the server; a caller can never supply a VM name or socket path.
   */
  async ownedVm(componentId) {
    const s = await this.service();
    const component = await s.componentManager.getComponent(componentId, "user", this.context?.uid);
    if (!component) throw Object.assign(new Error("No such component"), { code: "COMPONENT_NOT_FOUND" });
    if (component.runtimeType !== "incus-vm") throw Object.assign(new Error("Only virtual machine components have a graphical console"), { code: "COMPONENT_NOT_VM" });
    if (typeof component.runtimeName !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(component.runtimeName)) throw Object.assign(new Error("The component has no valid runtime name"), { code: "COMPONENT_NOT_VM" });
    return { s, component, vmName: component.runtimeName };
  }

  @rpcMethod({ permission: "system-only",
    description: "Start a native SurfaceHost console session for an Incus VM or component",
    schema: z.object({
      componentId: machineId,
      slotId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u).optional(),
      hostViewId: z.number().int().optional().default(0),
      x: z.number().optional().default(0),
      y: z.number().optional().default(0),
      width: z.number().positive().optional().default(960),
      height: z.number().positive().optional().default(600)
    }).strict()
  })
  async startNativeSession(params) {
    const { s, component, vmName } = await this.ownedVm(params.componentId);
    const owner = await s.consoleManager.watchWindow(this.socket);
    return await s.consoleManager.startNativeSession({
      ...params,
      owner,
      componentId: component.id,
      vmName,
      spiceSocket: null
    });
  }

  @rpcMethod({ permission: "system-only",
    risk: "outward", runsCode: true,
    description: "Send key combination to native VM viewer (e.g. ctrl-alt-del, alt-tab)",
    schema: z.object({
      sessionId: z.string().min(1),
      combo: z.string().min(1)
    })
  })
  async sendKeyCombo(params) {
    const s = await this.service();
    return await s.consoleManager.sendControlCommand(params.sessionId, {
      cmd: "send-combo",
      combo: params.combo
    });
  }

  @rpcMethod({ permission: "system-only",
    risk: "outward", runsCode: true,
    description: "Send raw keyvals to native VM viewer",
    schema: z.object({
      sessionId: z.string().min(1),
      keyvals: z.array(z.number().int())
    })
  })
  async sendKeyvals(params) {
    const s = await this.service();
    return await s.consoleManager.sendControlCommand(params.sessionId, {
      cmd: "send-keyvals",
      keyvals: params.keyvals
    });
  }

  @rpcMethod({ permission: "system-only", check: "MachinesConsoleRpc.getViewerStatus",
    description: "Toggle or set fullscreen state of native VM viewer",
    schema: z.object({
      sessionId: z.string().min(1),
      enabled: z.boolean().optional()
    })
  })
  async setFullscreen(params) {
    const s = await this.service();
    return await s.consoleManager.sendControlCommand(params.sessionId, {
      cmd: params.enabled !== undefined ? "fullscreen" : "toggle-fullscreen",
      enabled: params.enabled
    });
  }

  @rpcMethod({ permission: "system-only",
    description: "Resize the native VM viewer window and guest display",
    schema: z.object({
      sessionId: z.string().min(1),
      width: z.number().positive(),
      height: z.number().positive()
    })
  })
  async resizeViewer(params) {
    const s = await this.service();
    return await s.consoleManager.sendControlCommand(params.sessionId, {
      cmd: "resize",
      width: Math.round(params.width),
      height: Math.round(params.height)
    });
  }

  @rpcMethod({ permission: "system-only",
    description: "Capture a verified PNG screenshot from the native VM viewer into the per-user screenshot directory (the destination is chosen by the server)",
    schema: z.object({
      sessionId: z.string().min(1)
    }).strict()
  })
  async takeScreenshot(params) {
    const s = await this.service();
    return await s.consoleManager.captureScreenshot(params.sessionId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Read the native VM viewer's own state (autoscale, confirmed fullscreen, grab, queued key combinations)",
    schema: z.object({
      sessionId: z.string().min(1)
    }).strict()
  })
  async getViewerStatus(params) {
    const s = await this.service();
    return await s.consoleManager.viewerStatus(params.sessionId);
  }

  @rpcMethod({ permission: "system-only", check: "MachinesConsoleRpc.getViewerStatus",
    description: "Toggle or set auto-scale display mode on native VM viewer",
    schema: z.object({
      sessionId: z.string().min(1),
      enabled: z.boolean()
    })
  })
  async setAutoscale(params) {
    const s = await this.service();
    return await s.consoleManager.sendControlCommand(params.sessionId, {
      cmd: "autoscale",
      auto_scale: params.enabled
    });
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Ask the native VM viewer to grab keyboard and mouse input (the confirmed state is read from the viewer status)",
    schema: z.object({
      sessionId: z.string().min(1)
    }).strict()
  })
  async grab(params) {
    const s = await this.service();
    return await s.consoleManager.sendControlCommand(params.sessionId, { cmd: "grab" });
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Release keyboard and mouse grab from native VM viewer",
    schema: z.object({
      sessionId: z.string().min(1)
    })
  })
  async ungrab(params) {
    const s = await this.service();
    return await s.consoleManager.sendControlCommand(params.sessionId, {
      cmd: "ungrab"
    });
  }

  // --- WebRTC Fallback RPC Methods (Preserved for External /try Web Access) ---

  @rpcMethod({ permission: "system-only",
    description: "Request a WebRTC console session for an owned virtual machine component",
    schema: z.object({
      componentId: machineId
    }).strict()
  })
  async requestSession(params) {
    const { s, vmName } = await this.ownedVm(params.componentId);
    return await s.consoleManager.requestConsoleSession(vmName, null);
  }

  @rpcMethod({ permission: "system-only",
    description: "Start a WebRTC console session for an owned virtual machine component",
    schema: z.object({
      componentId: machineId,
      offerSdp: z.string().max(65536).optional()
    }).strict()
  })
  async startSession(params) {
    const { s, vmName } = await this.ownedVm(params.componentId);
    const session = await s.consoleManager.requestConsoleSession(vmName, null);
    if (params.offerSdp) {
      const answerSdp = await s.consoleManager.handleOffer(params.offerSdp);
      return { ...session, answerSdp };
    }
    return session;
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Send client ICE candidate to console bridge",
    schema: z.object({
      candidate: z.string(),
      sdpMLineIndex: z.number().optional()
    })
  })
  async sendCandidate(params) {
    const s = await this.service();
    return await s.consoleManager.addCandidate(params.candidate, params.sdpMLineIndex ?? 0);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get server ICE candidates from console bridge",
    schema: z.object({}).optional()
  })
  async getCandidates() {
    const s = await this.service();
    return await s.consoleManager.getCandidates();
  }

  @rpcMethod({ permission: "system-only",
    description: "Close an active console session (native or WebRTC)",
    schema: z.object({
      sessionId: z.string().min(1)
    })
  })
  async closeSession(params) {
    const s = await this.service();
    return await s.consoleManager.closeConsoleSession(params.sessionId);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List all active console sessions", schema: z.object({}).optional() })
  async listSessions() {
    const s = await this.service();
    return s.consoleManager.listActiveSessions();
  }
}
