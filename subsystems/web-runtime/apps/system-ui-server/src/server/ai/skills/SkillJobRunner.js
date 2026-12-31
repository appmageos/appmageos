// Runs a skill's instruction as an extended tool-calling run through AgentToolLoop.
//
// Deliberately reuses the SAME threadId/conversation the skill was invoked from, rather
// than spinning up an isolated sub-conversation: any tool call inside the skill run that
// needs approval surfaces as an ordinary pendingApproval on that same thread -- the
// existing chat UI's Approve/Deny card, resumeToolApproval RPC, and permission-policy
// resolution all just work, unmodified, for free. This is also the closest thing this
// codebase has to agent-to-agent delegation ("agent communication"): a skill run is a
// bounded, higher-iteration-cap sub-task the same agent carries out on the user's
// behalf, reporting its result back into the conversation once done.
//
// Two modes:
//  - foreground (background: false, default): the caller awaits the skill's outcome
//    directly, same shape as AgentToolLoop.startTurn's return value.
//  - background (background: true): returns { jobId, status: "running" } immediately;
//    the caller finds out via the event bus ("skill:completed"/"skill:failed"/
//    "skill:pendingApproval") rather than blocking on the RPC call -- this is the
//    concrete answer to "the agent must be able to get notified for background jobs"
//    (AIAgentService listens for these events and turns them into a persisted chat
//    message + desktop notification; see its own wiring).
import crypto from "crypto";

const MAX_CONCURRENT_TIMEOUT_TIMERS = 500; // sanity bound, not expected to matter in practice

export class SkillJobRunner {
  constructor({ toolLoop, eventBus, log }) {
    this.toolLoop = toolLoop;
    this.eventBus = eventBus;
    this.log = log;
    this.jobs = new Map(); // jobId -> job record
    this._controllers = new Map(); // jobId -> AbortController, only while it runs
  }

  /**
   * @param {object} params - { threadId, config, history, homeDir, policy, skill: SkillDefinition, instruction, background, context }
   *   `context` is opaque to this class -- echoed back verbatim on every emitted event
   *   (see AIAgentService's event-bus listeners) so a listener firing later, outside any
   *   live RPC call's request context, can still act as the right OS user (e.g. to
   *   persist a result to that user's own thread history) without needing to re-derive
   *   "current user" from a request context that may no longer exist by then.
   */
  /**
   * `wrap(jobId, fn)`: a background run holds its own job grant (and is busy work for
   * the session-end check) for as long as it runs, so its tool calls keep working after the
   * window that started it closes. A foreground run is already inside its turn's grant.
   */
  async runSkill({ threadId, config, history, homeDir, policy, skill, instruction, background = false, context = null, onToolActivity = null, wrap = null }) {
    const jobId = crypto.randomUUID();
    const job = { jobId, threadId, skillId: skill.id, status: "running", startedAt: Date.now() };
    this.jobs.set(jobId, job);
    const controller = new AbortController();
    this._controllers.set(jobId, controller);
    this.eventBus.emit("skill:started", { jobId, threadId, skillId: skill.id, instruction, context });

    const run = async () => {
      let timedOut = false;
      const timeoutTimer = this.jobs.size <= MAX_CONCURRENT_TIMEOUT_TIMERS
        ? setTimeout(() => { timedOut = true; }, skill.timeoutMs)
        : null;
      try {
        const outcome = await this.toolLoop.startTurn(
          { threadId, config, history, homeDir, policy, maxIterations: skill.maxIterations, onToolActivity, signal: controller.signal },
          instruction,
        );
        // Stopped with its conversation: nobody is left to tell, and nothing to store it in.
        if (controller.signal.aborted) {
          job.status = "stopped";
          return outcome;
        }
        if (timedOut) {
          job.status = "timedOut";
          this.eventBus.emit("skill:timedOut", { jobId, threadId, skillId: skill.id, context });
          return { type: "message", message: { role: "assistant", content: `The "${skill.name}" task timed out after ${Math.round(skill.timeoutMs / 1000)}s.`, timestamp: Date.now() } };
        }
        if (outcome.type === "pendingApproval") {
          job.status = "pendingApproval";
          job.approvalId = outcome.approval.id;
          this.eventBus.emit("skill:pendingApproval", { jobId, threadId, skillId: skill.id, approval: outcome.approval, context });
        } else {
          job.status = "completed";
          job.result = outcome.message;
          this.eventBus.emit("skill:completed", { jobId, threadId, skillId: skill.id, message: outcome.message, context });
        }
        return outcome;
      } catch (err) {
        if (controller.signal.aborted) {
          job.status = "stopped";
          return { type: "stopped", message: { role: "assistant", content: "", timestamp: Date.now(), stopped: true } };
        }
        job.status = "failed";
        job.error = err.message;
        this.eventBus.emit("skill:failed", { jobId, threadId, skillId: skill.id, error: err.message, context });
        throw err;
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        this._controllers.delete(jobId);
      }
    };

    if (background) {
      (typeof wrap === "function" ? wrap(jobId, run) : run()).catch((err) => {
        // Already logged via the eventBus.emit("skill:failed", ...) above -- this catch
        // only exists so a rejected background promise never becomes an unhandled
        // rejection crash.
        this.log?.warn?.("SkillJobRunner: background skill run failed", { operation: "runSkill", jobId, error: err?.message });
      });
      return { jobId, status: "running" };
    }
    return run();
  }

  /** Ends the runs of a conversation, like the Stop button ends a turn: no further step starts.
   * @returns {number} how many were running */
  stopThread(threadId) {
    const running = this.listJobsForThread(threadId).map((job) => this._controllers.get(job.jobId)).filter(Boolean);
    for (const controller of running) controller.abort();
    return running.length;
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  listJobsForThread(threadId) {
    return [...this.jobs.values()].filter((j) => j.threadId === threadId);
  }
}
