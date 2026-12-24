import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { actorFrom, currentActor } from "../helpers/agent-actor.js";

// The actor driving this call: the Assistant's in-process tools (async context), or a program the
// Assistant started (context.actor). Any other program than one of the person's own surfaces
// counts as an automation: it presses no human-only control either. Only ever narrows.
const actorOf = (context) => currentActor() || actorFrom(context?.actor) || (context?.identity?.page === false ? "automation" : null);

export default class UiControllerRpc extends BaseRpc {
  static agentScope = "global";

  @rpcMethod({ permission: "system-only", risk: "read", description: "List registered OS UI surfaces and controller instances; compact mode omits capability inventories.", schema: z.object({ detail: z.enum(["compact", "full"]).optional() }).optional() })
  async surfaces(options) {
    return (await this.appServer.getService("UiControllerService")).surfaces(options);
  }

  @rpcMethod({ destinations: { steps: "fetch" }, permission: "system-only", agent: false, description: "Run an ordered action batch against an OS UI surface.", schema: z.object({
    surface: z.string().min(1).max(128),
    steps: z.array(z.record(z.any())).min(1).max(200),
    // Up to 10 minutes: a step may wait on the person (an approval, a sign-in), not only on a render.
    timeout: z.number().int().min(1000).max(600000).optional()
  }) })
  async runBatch({ surface, steps, timeout }, context) {
    return (await this.appServer.getService("UiControllerService")).runBatch(surface, steps, timeout, { actor: actorOf(context) });
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Resolve exactly one ready semantic UI target.", schema: z.object({
    surface: z.string().optional(), appId: z.string().optional(), windowInstanceId: z.string().optional(),
    controllerInstanceId: z.string().optional(), generation: z.number().int().optional(), view: z.string().optional(),
    componentInstanceId: z.string().min(1).max(200).optional(),
    controlId: z.string().optional(), commandId: z.string().optional(), requireReady: z.boolean().optional(),
    detail: z.enum(["compact", "menus", "full"]).optional()
  }) })
  async resolveTarget(query) {
    const { detail = "compact", ...targetQuery } = query || {};
    const controller = await this.appServer.getService("UiControllerService");
    if (detail === "full") return controller.describeTarget(targetQuery);
    return controller.describeCompactTarget(targetQuery, { includeMenus: detail === "menus" });
  }

  @rpcMethod({ destinations: { "operation.value": "fetch" }, permission: "system-only", description: "Execute one semantic app command or control against an exact live target.", schema: z.object({
    target: z.object({ surface: z.string().optional(), appId: z.string().optional(), windowInstanceId: z.string().optional(), controllerInstanceId: z.string().optional(), generation: z.number().int().optional(), view: z.string().optional(), controlId: z.string().optional(), commandId: z.string().optional(), componentInstanceId: z.string().min(1).max(200).optional() }),
    operation: z.object({ kind: z.enum(["command", "control"]), id: z.string().min(1).max(200), operation: z.enum(["activate", "set", "select", "toggle", "submit"]).optional(), value: z.unknown().optional(), componentInstanceId: z.string().min(1).max(200).optional(), tabId: z.string().min(1).max(200).optional() }),
    timeout: z.number().int().min(1000).max(120000).optional()
  }) })
  async executeSemantic({ target, operation, timeout }, context) {
    return (await this.appServer.getService("UiControllerService")).executeSemantic(target, operation, timeout, { actor: actorOf(context) });
  }
}
