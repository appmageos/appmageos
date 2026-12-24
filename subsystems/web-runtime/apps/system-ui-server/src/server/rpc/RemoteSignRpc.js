import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

/** The remote sessions that show this account's desktop: the panel, the lock screen and the login screen show them. */
export default class RemoteSignRpc extends BaseRpc {
  static agentScope = "global";

  async _service() { return this.appServer.getService("RemoteSignService"); }

  @rpcMethod({ permission: "system-only", risk: "read", intents: ["is somebody watching my screen", "is a remote session open"], description: "The remote sessions that show this desktop: sessions [{sessionId, mode: shadow (this screen) | input (touchpad and keyboard only) | virtual (a desktop of its own), createdAt, link, viewer: yes | no | null (not known)}].", schema: z.object({}).optional() })
  async getSessions() { return { sessions: await (await this._service()).refresh() }; }

  // Open before anybody has signed in, because a person at the machine must see that somebody may be watching before
  // they type a password. Exactly these two values; never an id, link, name, account or address (loginSignOf).
  @rpcMethod({ permission: "system-only", loginScreen: true, risk: "read", agent: false, description: "Whether a remote session shows the login screen now, and its kind: view, or control (it can also use the pointer and keyboard). {showing, kind}. Fails when it is not known.", schema: z.object({}).strict().optional() })
  async getLoginSign() { return (await this._service()).loginSign(); }

  @rpcMethod({ permission: "system-only", risk: "destructive", intents: ["stop sharing my screen", "end the remote session"], description: "Ends a remote session that shows this desktop. Programs running in a desktop of its own (mode virtual) are closed.", schema: z.object({ sessionId: z.string().min(1).max(128) }) })
  async endSession({ sessionId }) { return (await this._service()).end(sessionId); }
}
