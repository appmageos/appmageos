import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { machineId } from "../services/machines/types/MachinesTypes.js";

export default class MachinesMetricsRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Sample one of your components' metrics from its engine: CPU (% of one core since the previous sample), memory used and limit, network bytes per second. A value the engine does not give is null, never an estimate; the first sample has no rates yet (measuring). Without componentId: an environment's totals of known values, or the sampler status.",
    schema: z.object({
      environmentId: machineId.optional(),
      workloadId: machineId.optional(),
      componentId: machineId.optional()
    }).optional()
  })
  async getSnapshot(params = {}) {
    const s = await this.service();
    if (params.componentId) {
      return await s.metricsManager.sampleComponent(params.componentId);
    }
    if (params.environmentId) {
      const env = s.stateStore.getEnvironment(params.environmentId);
      if (!env) throw new Error(`Environment ${params.environmentId} not found`);
      return env.live?.metrics || { cpuPercent: null, memoryUsedBytes: null };
    }
    return { status: "active", subscribers: s.metricsManager._subscriberCount };
  }
}
