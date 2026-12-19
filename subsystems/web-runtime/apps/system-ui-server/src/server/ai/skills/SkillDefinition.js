// A skill is a longer-running, structured task definition -- turn/timeout caps, an
// instruction template -- run by SkillJobRunner, as opposed to a single tool call.
// File-based (JSON), loaded from a directory, so an admin/operator can add a new skill
// without a code change: drop a `<id>.json` file under the skills directory.
//
// Shape (all fields except `id`/`name` optional, sensible defaults applied):
// {
//   "id": "general_task",
//   "name": "General task",
//   "description": "Run an arbitrary open-ended instruction with the same tool access as the parent conversation.",
//   "maxIterations": 20,
//   "timeoutMs": 300000
// }
const DEFAULT_MAX_ITERATIONS = 20;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export class SkillDefinition {
  constructor({ id, name, description = "", maxIterations = DEFAULT_MAX_ITERATIONS, timeoutMs = DEFAULT_TIMEOUT_MS, builtIn = false }) {
    if (!id || typeof id !== "string") throw new Error("SkillDefinition requires a string 'id'.");
    if (!name || typeof name !== "string") throw new Error("SkillDefinition requires a string 'name'.");
    this.id = id;
    this.name = name;
    this.description = description;
    this.maxIterations = Number.isFinite(maxIterations) && maxIterations > 0 ? maxIterations : DEFAULT_MAX_ITERATIONS;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.builtIn = builtIn;
  }

  static fromJson(raw) {
    return new SkillDefinition(raw);
  }

  toJSON() {
    return { id: this.id, name: this.name, description: this.description, maxIterations: this.maxIterations, timeoutMs: this.timeoutMs, builtIn: this.builtIn };
  }
}

/** Always available, regardless of what's on disk -- an open-ended task with the same
 * tool access (and the same approval/exclusion rules) as the parent conversation. This
 * is the closest AppMageOS equivalent to delegating to a sub-agent: the instruction runs
 * as its own extended tool-calling run on the SAME conversation thread (so any tool call
 * needing approval surfaces as a normal in-chat approval card, no separate channel
 * needed -- see SkillJobRunner's own header comment), and its final result comes back
 * as a real reply in that same conversation once done. */
export const GENERAL_TASK_SKILL = new SkillDefinition({
  id: "general_task",
  name: "General task",
  description: "Run an arbitrary open-ended instruction with the same tool access as the parent conversation.",
  builtIn: true,
});
