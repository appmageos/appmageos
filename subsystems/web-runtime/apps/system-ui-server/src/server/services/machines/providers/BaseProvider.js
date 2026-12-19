import { BaseClass } from "../../../../../../user-session-server/src/runtime-kit/index.js";

/**
 * BaseProvider — Abstract Runtime Provider Contract for Containers and Virtual Machines
 */
export class BaseProvider extends BaseClass {
  constructor(name) {
    super(null);
    this.name = name;
  }

  async isAvailable() {
    throw new Error("Not implemented");
  }

  async listInstances() {
    throw new Error("Not implemented");
  }

  async getInstance(name) {
    throw new Error("Not implemented");
  }

  async createInstance(spec) {
    throw new Error("Not implemented");
  }

  async startInstance(name) {
    throw new Error("Not implemented");
  }

  async stopInstance(name, force = false) {
    throw new Error("Not implemented");
  }

  async restartInstance(name) {
    throw new Error("Not implemented");
  }

  async deleteInstance(name) {
    throw new Error("Not implemented");
  }

  async exec(name, cmd, options = {}) {
    throw new Error("Not implemented");
  }

  async streamLogs(name, onLog, options = {}) {
    throw new Error("Not implemented");
  }

  async getMetrics(name) {
    throw new Error("Not implemented");
  }

  async subscribeEvents(onEvent) {
    throw new Error("Not implemented");
  }

  async reconcile() {
    throw new Error("Not implemented");
  }
}
