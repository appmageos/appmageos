// The person's phone and other MageLink devices, for the Assistant and os-cfg: their state, what
// they can do now and not yet, and sending a message or a question to them (first slice
// of the device pack). Logic: devices/connector/ConnectedDevices.js. Only the person's own devices on
// their AppMage Account are ever reached; no method takes a device address, token or number.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { deviceStatus, sendToDevices } from "../devices/connector/ConnectedDevices.js";

export default class ConnectedDevicesRpc extends BaseRpc {
  async parts() {
    const accountService = await this.appServer.getService("AppMageAccountService");
    const agent = await Promise.resolve().then(() => this.appServer.getService("AIAgentService")).catch(() => null);
    const router = agent?._notifyRouter?.() || null;
    return { account: (fresh) => accountService.devices({ fresh }), router, channel: router?.channels?.get("device") || null };
  }

  async guard(callback) {
    try {
      return await callback();
    } catch (error) {
      this.log?.warn?.("ConnectedDevicesRpc failed", { error: error?.message });
      return { ok: false, code: error.code || "DEVICES_FAILED", error: error.message };
    }
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The person's phone and other AppMage Link devices: devices[] (name, kind phone/browser/device, online, lastSeen, battery only when the AppMage Link app reports it, connectedHere), phones (how many), canSend (a message or question can reach them now), canNow (what the Assistant can do with them today: status, send a message, ask a question), notYet (what a phone cannot do from here yet: clipboard, files, texts, contacts, calls, location, camera, ringing it), sent (what happened to the last items sent: outcome 'sent' with devices woken, 'no-device', 'not-joined', 'refused', 'retrying', 'gave-up') and summary (the state in words: answer from it). Read only; fresh=true skips the 15-second cache.",
    intents: ["check my phone", "is my phone online", "is my phone connected", "when was my phone last seen", "my phone's battery", "what can you do with my phone", "my phone's clipboard", "ring my phone", "did my phone get the message", "read my texts", "where is my phone"],
    schema: z.object({ fresh: z.boolean().optional() }).strict().optional(),
  })
  async status(input = {}) {
    return this.guard(async () => {
      const { account, channel } = await this.parts();
      return deviceStatus(await account(input?.fresh === true), channel?.recent?.() || []);
    });
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", verifies: true, check: "ConnectedDevicesRpc.status",
    description: "Send a message to the person's own phone and browsers (AppMage Link), or ask them a question there (ask=true; they answer in AppMage Link and the answer comes back to this conversation). Only when the person names their phone or browser; a reminder at a time is calendar remind (this desktop). Goes only to devices on their AppMage Account, as a notification whose text only those devices can open. The result says what really happened: ok with outcome 'sent' (and devices woken), or NO_DEVICE / NOT_JOINED / NOT_DELIVERED with the reason in words: say that, never claim it arrived.",
    intents: ["send this to my phone", "send it to my phone", "text me this on my phone", "put a note on my phone", "ask me on my phone", "ping my phone", "notify my phone"],
    example: { text: "Buy milk on the way home" },
    schema: z.object({
      text: z.string().min(1).max(2000).describe("What to show on the phone (the first 300 characters are shown)"),
      title: z.string().max(120).optional().describe("A short heading"),
      ask: z.boolean().optional().describe("A question for the person to answer on the phone"),
      urgent: z.boolean().optional(),
      threadId: z.string().max(200).optional().describe("Set by the Assistant: the conversation the answer comes back to"),
    }).strict(),
  })
  async send(input) {
    return this.guard(async () => {
      const { account, router, channel } = await this.parts();
      const result = await sendToDevices({ router, channel, account: () => account(true) }, input);
      this.log?.info?.("ConnectedDevicesRpc.send", { kind: result.kind || null, outcome: result.outcome || result.code, devices: result.devices ?? null });
      return result;
    });
  }
}
