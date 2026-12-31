// USB sticks, memory cards and external disks: Files, Settings, os-cfg and the Assistant (`disk removable|open|eject`).
// Needs no administrator: the person at this computer's own screen may use what they plugged in; Root1 checks that and refuses
// every disk the system uses (project/docs/architecture/specs/removable-media.md).
import { actorFrom, currentActor } from "../helpers/agent-actor.js";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const target = z.object({ disk: z.string().min(1).max(4096) }).strict();

export default class RemovableMediaRpc extends BaseRpc {
  service() { return this.appServer.getService("RemovableMediaService"); }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "USB sticks, memory cards and external disks that are plugged in: id, name, size, state (open, closed, opening, writing, ejected) and each volume's folder, whether it is read-only, and why it could not be opened.",
    intents: ["is a usb stick plugged in"],
    schema: z.object({}).strict().optional() })
  async list() { return (await this.service()).list(); }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "RemovableMediaRpc.list", paths: { disk: "none" },
    description: "Open a plugged-in disk by its id or name. Returns ok with its folder, or a code that says why not. When the Assistant asks, the person is asked first unless it is FAT or exFAT.",
    schema: target })
  async open({ disk }, context) { return (await this.service()).open(disk, { actor: currentActor() || actorFrom(context?.actor) }); }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", check: "RemovableMediaRpc.list", paths: { disk: "none" },
    description: "Write out what is left, then close a plugged-in disk by its id or name. It may be pulled out only when safeToRemove is true. state writing: still going on, a notification follows.",
    intents: ["eject the usb stick"],
    schema: target.extend({ waitMs: z.number().int().min(0).max(20_000).optional() }).strict() })
  async eject({ disk, waitMs }) { return (await this.service()).eject(disk, { waitMs }); }
}
