// Loads file-based skill definitions (JSON files under a skills directory) plus the
// always-available built-in `general_task`, and owns the SkillJobRunner that actually
// executes them. AIAgentService's single point of contact for "run a skill".
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { SkillDefinition, GENERAL_TASK_SKILL } from "./SkillDefinition.js";
import { SkillJobRunner } from "./SkillJobRunner.js";
import { AI_DEVICE_POLICY_DIR } from "../AiDevicePolicy.js";

// Device-wide, root-owned (AiDevicePolicy.js): read only.
const DEFAULT_SKILLS_DIR = path.join(AI_DEVICE_POLICY_DIR, "skills");

export class SkillRegistry {
  constructor({ toolLoop, eventBus, log, skillsDir = DEFAULT_SKILLS_DIR }) {
    this.toolLoop = toolLoop;
    this.eventBus = eventBus;
    this.log = log;
    this.skillsDir = skillsDir;
    this.jobRunner = new SkillJobRunner({ toolLoop, eventBus, log });
    this._skills = new Map([[GENERAL_TASK_SKILL.id, GENERAL_TASK_SKILL]]);
    this.initPromise = this._loadFromDisk();
  }

  async _loadFromDisk() {
    let entries;
    try {
      const raw = await readdir(this.skillsDir).catch(() => []);
      entries = raw.filter((f) => f.endsWith(".json"));
    } catch {
      return; // no skills directory yet -- general_task alone is still fully valid
    }
    for (const file of entries) {
      try {
        const raw = JSON.parse(await readFile(path.join(this.skillsDir, file), "utf8"));
        const skill = SkillDefinition.fromJson(raw);
        if (skill.id === GENERAL_TASK_SKILL.id) continue; // built-in id is reserved
        this._skills.set(skill.id, skill);
      } catch (err) {
        this.log?.warn?.("SkillRegistry: failed to load skill file, skipping", { operation: "load", file, error: err?.message });
      }
    }
  }

  list() {
    return [...this._skills.values()].map((s) => s.toJSON());
  }

  get(skillId) {
    return this._skills.get(skillId) || null;
  }

  /** @see SkillJobRunner.stopThread */
  stopThread(threadId) {
    return this.jobRunner.stopThread(threadId);
  }

  /** @see SkillJobRunner.runSkill */
  async run({ threadId, config, history, homeDir, policy, skillId, instruction, background, context, onToolActivity, wrap = null }) {
    await this.initPromise;
    const skill = this.get(skillId);
    if (!skill) return { error: `Unknown skill '${skillId}'.` };
    return this.jobRunner.runSkill({ threadId, config, history, homeDir, policy, skill, instruction, background, context, onToolActivity, wrap });
  }
}
