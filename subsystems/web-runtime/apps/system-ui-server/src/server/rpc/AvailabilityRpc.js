import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

// The one availability resolver (First-Run spec §5a): whether a feature or setting applies
// on this computer and, when it does not, why, in the words the person reads and with the next
// step. Settings greys what does not apply with these words; services refuse with the same words.
// Read-only. The same answer reaches os-cfg (os-cfg rpc call AvailabilityRpc.check) and the Assistant.
const id = z.string().min(1).max(160).describe("A feature (sync, fileSync, backupSchedule, accountSecurity, users, storePublish, systemUpdates, machineJoin, subsystems, installer, mailSend, voip, chatLinking, ...), or a condition: media:live|portable|installed|kept, boot:<switch>, setting:<group>.<key>, or a platform leaf such as network.internet");

export default class AvailabilityRpc extends BaseRpc {
  static agentScope = "global";

  service() { return this.appServer.getService("AvailabilityService"); }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "Whether one feature or setting applies on this computer: { id, available, reason (live-session, machine-policy, offline, network-sign-in, ...), words (say these to the person), action ({ kind, label, ... } the next step, or null) }. Ask before telling someone why something is greyed out or refused.",
    intents: ["why can't I turn on sync", "why is this greyed out", "can I use backups here", "is this available while trying AppMageOS", "why is this setting disabled"],
    schema: z.object({ id }).strict(),
    example: { id: "sync" } })
  async check({ id: which }) { return (await this.service()).check(which); }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", agent: false,
    description: "Several availability answers at once, for one Settings page: { answers: { [id]: { available, reason, words, action } } }.",
    schema: z.object({ ids: z.array(id).max(200) }).strict() })
  async checkMany({ ids }) { return (await this.service()).checkMany(ids); }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "What does not apply on this computer now and why: { generation, media (live = trying AppMageOS from its install drive, portable, installed, unknown), unavailable: [{ id, reason, words, action }] }. The answer changes with the network and the machine's profile; clients follow the availability-changed event.",
    intents: ["what is turned off here", "what can't I do while trying AppMageOS", "what doesn't work in the live session", "am I running from the USB stick", "is AppMageOS installed"],
    schema: z.object({}).strict().optional() })
  async list() { return (await this.service()).list(); }
}
