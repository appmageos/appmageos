import path from "path";
import crypto from "crypto";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { protectedStore } from "../../helpers/user-data-paths.js";
import { patternCovers } from "./PermissionProfiles.js";
import { commandFolder, namesClimbingPath } from "./CommandFolder.js";
import { bareLine } from "./ShellLine.js";

// Per-account since 0.3 (user-home-persistence.md section 1b): "always allow" rules a person gave
// are theirs, in their own state folder, never in the shared device policy folder.
const defaultPath = () => protectedStore("saved-approvals", ["persistent-approvals.json"]);

export class PersistentApprovalStore extends BaseClass {
  constructor(filePath = defaultPath(), appServer = null) {
    super(appServer);
    this.filePath = filePath;
    this.rules = [];
  }

  async load() {
    const raw = await this.readJson(this.filePath, { rules: [] }, { quarantineCorrupt: true });
    this.rules = Array.isArray(raw?.rules) ? raw.rules : [];
    return this.rules;
  }

  async save() {
    try {
      await this.writeJson(this.filePath, { rules: this.rules }, { mode: 0o600 });
    } catch (err) {
      this.log.error("Failed to save persistent approvals:", err);
    }
  }

  async addRule({ toolName, pattern = "*", action = "allow" }) {
    if (!toolName) return null;
    await this.load();
    // Check if duplicate rule already exists
    const existing = this.rules.find(r => r.toolName === toolName && r.pattern === pattern);
    if (existing) {
      existing.action = action;
      existing.updatedAt = Date.now();
      await this.save();
      return existing;
    }
    const rule = {
      id: crypto.randomUUID(),
      toolName,
      pattern: String(pattern).trim(),
      action,
      createdAt: Date.now()
    };
    this.rules.push(rule);
    await this.save();
    return rule;
  }

  async removeRule(id) {
    await this.load();
    const idx = this.rules.findIndex(r => r.id === id);
    if (idx !== -1) {
      const removed = this.rules.splice(idx, 1)[0];
      await this.save();
      return removed;
    }
    return null;
  }

  listRules() {
    return [...this.rules];
  }

  /**
   * Evaluates if a tool call matches any persisted approval rule.
   * @param {string} toolName
   * @param {object|any} args
   * @returns {"allow"|"deny"|null}
   */
  matches(toolName, args = {}) {
    for (const rule of this.rules) {
      if (rule.toolName !== "*" && rule.toolName !== toolName) continue;
      if (!rule.pattern || rule.pattern === "*") {
        return rule.action;
      }
      // A remembered command covers the line it was saved for, or with * every command of a plain line.
      if (rule.action === "allow" && typeof args?.command === "string") {
        if (namesClimbingPath(toolName, args)) continue;
        // These rules do not say for which folder they were saved.
        if ((rule.pattern === bareLine(args.command) && !commandFolder(toolName, args).needed) || (rule.pattern.includes("*") && patternCovers(rule.pattern, args.command))) return rule.action;
        continue;
      }
      if (rule.action === "allow" && /(?:^|\/)\.\.(?:\/|$)/u.test(String(args?.path || args?.targetPath || ""))) continue; // ~/Projects/../.ssh
      // What the call acts on: a path, a command or an operation; without one, all its arguments.
      const named = args?.path || args?.targetPath || args?.command || args?.method || (typeof args === "string" ? args : null);
      const targetStr = String(named || JSON.stringify(args));
      // A remembered yes reaches whole names only: a folder ("~/Notes/*") or a service ("CalendarRpc.*"), never the
      // names that merely begin alike ("~/Notes*" is also ~/Notes-private), and no part of serialized arguments.
      if (rule.action === "allow" && rule.pattern.includes("*") && (!named || !(/^[^*]*[/.]\*$/u.test(rule.pattern) || /^\*[^*]+$/u.test(rule.pattern)))) continue;
      if (rule.pattern.endsWith("*")) {
        const prefix = rule.pattern.slice(0, -1);
        if (targetStr.startsWith(prefix)) return rule.action;
      } else if (rule.pattern.startsWith("*")) {
        const suffix = rule.pattern.slice(1);
        if (targetStr.endsWith(suffix)) return rule.action;
      } else if (targetStr === rule.pattern) {
        return rule.action;
      }
    }
    return null;
  }
}
