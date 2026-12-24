// Workflows and their run history, as files under the user's config folder (no
// database): ai-agent/workflows/<id>.json and ai-agent/workflow-runs/<runId>.json. A run file is
// rewritten after every step, which is what lets a run resume after a restart and what makes the
// history (section 4c) available to read and analyse afterwards.
import path from "node:path";
import { readdir } from "node:fs/promises";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { ID_PATTERN } from "./WorkflowFormat.js";
import { FINAL } from "./WorkflowEngine.js";

export const RETENTION = Object.freeze({ runsPerWorkflow: 200, days: 90 });
const RUN_ID = /^(run|dry)-[A-Za-z0-9-]{4,80}$/u;

export class WorkflowStore extends BaseClass {
  constructor(userConfigDir, appServer = null, { retention = RETENTION, now = () => Date.now() } = {}) {
    super(appServer);
    // protected-place: the registered "assistant-store" of the settings folder it is given
    this.dir = path.join(userConfigDir, "ai-agent", "workflows");
    // protected-place: the registered "assistant-store" of the settings folder it is given
    this.runsDir = path.join(userConfigDir, "ai-agent", "workflow-runs");
    this.retention = retention;
    this.now = now;
  }

  _file(id) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) throw Object.assign(new Error(`"${id}" is not a workflow id`), { code: "BAD_ID" });
    return path.join(this.dir, `${id}.json`);
  }

  _runFile(runId) {
    if (typeof runId !== "string" || !RUN_ID.test(runId)) throw Object.assign(new Error(`"${runId}" is not a run id`), { code: "BAD_RUN_ID" });
    return path.join(this.runsDir, `${runId}.json`);
  }

  async _names(dir) {
    try {
      return (await readdir(dir)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async list() {
    const all = await Promise.all((await this._names(this.dir)).filter((id) => ID_PATTERN.test(id)).map((id) => this.get(id)));
    return all.filter(Boolean).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  async get(id) {
    const data = await this.readJson(this._file(id), null, { quarantineCorrupt: true });
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  }

  async exists(id) {
    return (await this.get(id)) !== null;
  }

  async put(workflow) {
    await this.writeJson(this._file(workflow.id), workflow, { mode: 0o600 });
    return workflow;
  }

  async remove(id) {
    const existing = await this.get(id);
    if (!existing) return false;
    await this.deleteJson(this._file(id));
    return true;
  }

  async saveRun(run) {
    await this.writeJson(this._runFile(run.runId), run, { mode: 0o600 });
  }

  async getRun(runId) {
    const data = await this.readJson(this._runFile(runId), null, { quarantineCorrupt: true });
    return data && typeof data === "object" ? data : null;
  }

  /** Runs, newest first; optionally for one workflow, one status, since a time, or only those not finished. */
  async listRuns({ workflowId = null, active = false, status = null, since = null, limit = 50 } = {}) {
    const from = since ? Date.parse(since) : null;
    const runs = (await Promise.all((await this._names(this.runsDir)).filter((id) => RUN_ID.test(id)).map((id) => this.getRun(id)))).filter(Boolean);
    return runs
      .filter((run) => (!workflowId || run.workflowId === workflowId) && (!active || !FINAL.has(run.status))
        && (!status || run.status === status) && (!Number.isFinite(from) || Date.parse(run.startedAt) >= from))
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      .slice(0, limit);
  }

  /**
   * Retention: finished runs older than `days`, and beyond the newest `runsPerWorkflow` of each
   * workflow, are deleted. Unfinished runs are never deleted here.
   * @returns {Promise<number>} how many were deleted
   */
  async prune() {
    const runs = await this.listRuns({ limit: Number.MAX_SAFE_INTEGER });
    const cutoff = this.now() - this.retention.days * 86_400_000;
    const seen = new Map();
    let removed = 0;
    for (const run of runs) {
      if (!FINAL.has(run.status)) continue;
      const count = (seen.get(run.workflowId) || 0) + 1;
      seen.set(run.workflowId, count);
      if (count > this.retention.runsPerWorkflow || Date.parse(run.endedAt || run.startedAt) < cutoff) {
        await this.deleteJson(this._runFile(run.runId));
        removed += 1;
      }
    }
    return removed;
  }
}
