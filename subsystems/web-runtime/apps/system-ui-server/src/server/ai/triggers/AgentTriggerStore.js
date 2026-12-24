import path from "path";
import crypto from "crypto";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

export class AgentTriggerStore extends BaseClass {
  constructor(userConfigDir, appServer = null) {
    super(appServer);
    // protected-place: the registered "assistant-store" of the settings folder it is given
    this.dir = path.join(userConfigDir, "ai-agent");
    this.file = path.join(this.dir, "triggers.json");
  }

  async _readAll() {
    const data = await this.readJson(this.file, [], { quarantineCorrupt: true });
    return Array.isArray(data) ? data : [];
  }

  async _writeAll(triggers) {
    await this.writeJson(this.file, triggers, { mode: 0o600 });
  }

  async list() {
    return await this._readAll();
  }

  async get(id) {
    const all = await this._readAll();
    return all.find((t) => t.id === id) || null;
  }

  async create({ createdByThreadId, targetThreadId, type, config, instruction, setUpWords = "", label = null }) {
    const triggers = await this._readAll();
    const trigger = {
      id: crypto.randomUUID(),
      createdByThreadId,
      targetThreadId: targetThreadId || null,
      type,
      config,
      instruction,
      setUpWords: String(setUpWords || ""), // the person's own words then; what it may do when it fires (Destinations.personsWords)
      ...(label ? { label: String(label).slice(0, 60) } : {}),
      enabled: true,
      createdAt: new Date().toISOString(),
      lastFiredAt: null,
    };
    triggers.push(trigger);
    await this._writeAll(triggers);
    return trigger;
  }

  async update(id, patch) {
    const triggers = await this._readAll();
    const index = triggers.findIndex((t) => t.id === id);
    if (index === -1) return null;
    const updated = { ...triggers[index], ...patch, id }; // id is immutable
    triggers[index] = updated;
    await this._writeAll(triggers);
    return updated;
  }

  async remove(id) {
    const triggers = await this._readAll();
    const next = triggers.filter((t) => t.id !== id);
    await this._writeAll(next);
    return true;
  }
}
