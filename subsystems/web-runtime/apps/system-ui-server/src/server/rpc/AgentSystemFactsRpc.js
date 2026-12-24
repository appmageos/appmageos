import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { readAgentSystemFacts } from "../system/AgentSystemFacts.js";

/** Platform-wide facts are deliberately not owned by the Settings application. */
export default class AgentSystemFactsRpc extends BaseRpc {
  static agentScope = "global";

  @rpcMethod({ risk: "read", permission: "system-only", description: "Return observed AppMageOS identity, root profile, provisioning and safe agent management boundaries without secrets.", schema: z.object({}).optional() })
  async getFacts() { return readAgentSystemFacts(); }
}
