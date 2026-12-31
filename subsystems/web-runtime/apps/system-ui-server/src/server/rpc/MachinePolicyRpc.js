import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { machineRestrictions } from "../helpers/machine-policy.js";

// What this machine's profile limits (cloud-try-compute-pool.md §14.4): its lease (when it ends,
// whether it is wiped then) and every switch that is off, with the plain words a refused action
// gets. Read-only; the desktop's lease indicator and Settings show it. Generic: no trial logic.
export default class MachinePolicyRpc extends BaseRpc {
  static agentScope = "global";

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], risk: "read", permission: "system-only", intents: ["what is turned off on this computer", "how long is left on this computer", "when does this trial end"], description: "This machine's limits from its profile: lease {label, endsAt, wipedAtEnd} or null, and off [{feature, words}] for every switch turned off.", schema: z.object({}).optional() })
  async getRestrictions() { return machineRestrictions(); }
}
