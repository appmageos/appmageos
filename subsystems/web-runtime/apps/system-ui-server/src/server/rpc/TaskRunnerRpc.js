import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { assertBackgroundTaskIdentity, validateBackgroundTasks, terminalTask, TASK_STATUSES } from "../../client/core/BackgroundTaskContract.js";

const taskId = z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/u);
const expectedTask = z.object({ id: taskId, startTime: z.number().int().min(1), systemJob: z.boolean(), status: z.enum(TASK_STATUSES) }).strict();
const taskControl = z.object({ id: taskId, expected: expectedTask.optional() }).strict();

export default class TaskRunnerRpc extends BaseRpc {
  static agentScope = "global";
  constructor(req,appServer){super(req,appServer);this.appId="org.appmage.Settings";}
  async getService() {
    return this.appServer.getService("TaskRunnerService");
  }

  async resolveTask(id, expected) {
    const localService = await this.getService();
    const rootService = await this.appServer.getService("RootJobService");
    const local = localService.getTask(id);
    const record = local ? local.toJSON() : await rootService.getTask(id, { strict: true });
    if (expected) assertBackgroundTaskIdentity(record, expected);
    if (!record) throw Object.assign(new Error("The background task no longer exists"), { code: "TARGET_NOT_FOUND" });
    return { record, local, localService, rootService };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    // A test VM, 2026-12-18: "what is getting installed right now?" took nine steps and missed the running install.
    intents: ["what is getting installed right now", "is anything installing or downloading", "how far is the installation"],
    description: "List all background tasks (app installs, removals, updates, downloads, copies) in queue and history with status and progress, or only the one with taskId (its ID or a prefix of 8+ characters).",
    schema: z.object({ strict: z.boolean().optional(), restoresOnly: z.boolean().optional(), taskId: z.string().min(8).max(64).optional() }).strict().optional()
  })
  async listTasks({ strict = false, restoresOnly = false, taskId } = {}) {
    // One task's outcome without the whole history: an Assistant read of the full list was too large (Test VM, 2026-12-15).
    if (taskId !== undefined) {
      const id = String(taskId);
      return id.length < 8 ? [] : (await this.listTasks({ strict, restoresOnly })).filter(task => String(task.id || "").startsWith(id));
    }
    const service = restoresOnly ? null : await this.getService();
    const rootJobs = await this.appServer.getService("RootJobService");
    const [local, system] = await Promise.all([
      restoresOnly ? [] : service.listTasks(),
      rootJobs.listTasks({ strict, restoresOnly }).catch(error => {
        if (strict) throw error;
        this.log?.warn?.(`Unable to read system jobs: ${error.message}`);
        return [];
      })
    ]);
    const records = [...local, ...system].sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
    return strict ? validateBackgroundTasks(records) : records;
  }

  @rpcMethod({ permission: "system-only",
    description: "Pause an active running task.",
    schema: taskControl
  })
  async pauseTask({ id, expected }) {
    const target = await this.resolveTask(id, expected);
    if (!target.local) throw Object.assign(new Error("System jobs do not support pause"), { code: "CONTROL_NOT_ACTIONABLE" });
    return target.localService.pauseTask(id);
  }

  @rpcMethod({ permission: "system-only",
    description: "Resume a paused task.",
    schema: taskControl
  })
  async resumeTask({ id, expected }) {
    const target = await this.resolveTask(id, expected);
    if (!target.local) throw Object.assign(new Error("System jobs do not support resume"), { code: "CONTROL_NOT_ACTIONABLE" });
    return target.localService.resumeTask(id);
  }

  @rpcMethod({ permission: "system-only",
    description: "Cancel and terminate a running or paused task.",
    schema: taskControl
  })
  async cancelTask({ id, expected }) {
    const target = await this.resolveTask(id, expected);
    return target.local ? target.localService.cancelTask(id) : target.rootService.cancelTask(id);
  }

  @rpcMethod({ permission: "system-only", check: "TaskRunnerRpc.listTasks",
    description: "Clear completed and failed tasks from the TaskRunner history.",
    schema: z.object({ targets: z.array(expectedTask).max(256).optional() }).strict().optional()
  })
  async clearHistory({ targets } = {}) {
    const service = await this.getService();
    const rootJobs = await this.appServer.getService("RootJobService");
    if (targets) {
      if (new Set(targets.map(item => item.id)).size !== targets.length) throw Object.assign(new Error("Duplicate history targets"), { code: "AMBIGUOUS_TARGET" });
      // Validate every target before either store changes. The two stores are not one atomic transaction.
      for (const target of targets) {
        const resolved = await this.resolveTask(target.id, target);
        if (!terminalTask(resolved.record)) throw Object.assign(new Error("Cannot clear an active background task"), { code: "CONTROL_NOT_ACTIONABLE" });
      }
    }
    const local = await service.clearHistory(targets?.filter(item => !item.systemJob));
    if (local?.success !== true) throw Object.assign(new Error("Local history clear was not confirmed"), { code: "HISTORY_CLEAR_FAILED" });
    const system = await rootJobs.clearHistory(targets?.filter(item => item.systemJob));
    if (system?.success !== true) throw Object.assign(new Error("System history clear was not confirmed; local history may already have changed"), { code: "HISTORY_CLEAR_FAILED" });
    return { success: true, removedIds: [...(local.removedIds || []), ...(system.removedIds || [])] };
  }

  @rpcMethod({ permission: "system-only",
    description: "Remove a completed or failed task from the TaskRunner history.",
    schema: taskControl
  })
  async removeTask({ id, expected }) {
    const target = await this.resolveTask(id, expected);
    return target.local ? target.localService.removeTask(id, expected) : target.rootService.removeTask(id, expected);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description:"List durable decision requests for the authenticated user.",schema:z.object({}).optional() })
  async listInteractions(){return (await this.appServer.getService("RootInteractionService")).list();}

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read one decision owned by the authenticated user, including its resolved state for verification.", schema: z.object({ id: z.string().uuid() }).strict() })
  async getInteraction({ id }) { return (await this.appServer.getService("RootInteractionService")).get(id); }

  @rpcMethod({ permission: "system-only", risk: "privileged",description:"Resolve a current typed backend decision request.",schema:z.object({id:z.string().uuid(),generation:z.number().int().min(1),action:z.enum(["quarantine","delete","keep-blocked","ignore-once","cancel","confirm","retry","reauthenticate"])})})
  async respondInteraction({id,generation,action},context){
    const elevation=await this.appServer.getService("OSElevationService");
    if(!elevation.verifyElevationToken(context?.elevationToken,{appId:this.appId,scopes:["interaction.respond"]}))throw new Error("Administrator elevation for this app and interaction scope is required.");
    return (await this.appServer.getService("RootInteractionService")).respond(id,generation,action);
  }
}
