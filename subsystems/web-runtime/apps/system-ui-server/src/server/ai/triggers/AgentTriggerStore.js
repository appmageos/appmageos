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

  /** One change at a time: a timer started while another one is being ticked off must not get lost. */
  _change(work) {
    const done = (this._last || Promise.resolve()).then(work);
    this._last = done.catch(() => {});
    return done;
  }

  async list() {
    return await this._readAll();
  }

  async get(id) {
    const all = await this._readAll();
    return all.find((t) => t.id === id) || null;
  }

  async create({ createdByThreadId, targetThreadId, type, config, instruction, setUpWords = "", label = null }) {
    return this._change(async () => {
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
    });
  }

  async update(id, patch) {
    return this._change(async () => {
      const triggers = await this._readAll();
      const index = triggers.findIndex((t) => t.id === id);
      if (index === -1) return null;
      const updated = { ...triggers[index], ...patch, id }; // id is immutable
      triggers[index] = updated;
      await this._writeAll(triggers);
      return updated;
    });
  }

  /**
   * Conversations were deleted (one and its sub-agents'). An automation the person asked for (their words are kept with
   * it) goes on in a new conversation with its own name, or in a new one each time as before; a wake-up the Assistant set
   * for its own work there ends, as does one that is over. A wake-up belongs to the conversation that made it, an older
   * one without a maker to the one it wakes (OtherConversation.wakesIn).
   * @param {string[]} threadIds
   * @param {(place: string, from: string) => Promise<void>} [prepare] keeps the permissions of `from` under the new id,
   *   before the automation is stored with it. When that fails the automation is kept, but paused with the reason: it
   *   must never run with other permissions than it had.
   * @returns {Promise<{ kept: object[], paused: object[], ended: number, undo: () => Promise<void> }>} `kept`: with the
   *   id each has its permissions under (createdByThreadId); `undo` puts them back, for a deletion that failed
   */
  async conversationDeleted(threadIds, prepare = async () => {}) {
    const gone = new Set(threadIds);
    return this._change(async () => {
      const triggers = await this._readAll();
      const kept = [], paused = [], ended = [], next = [];
      for (const t of triggers) {
        const from = t.createdByThreadId || t.targetThreadId;
        if (!gone.has(from)) { next.push(t); continue; }
        if (!t.enabled || !String(t.setUpWords || "").trim()) { ended.push(t); continue; }
        const place = `trigger-${t.id}-${Date.now()}`;
        const own = { ...t, createdByThreadId: place, ...(t.targetThreadId === from ? { targetThreadId: place, ownConversation: true } : { targetThreadId: null }) };
        try {
          await prepare(place, from);
          kept.push(own);
          next.push(own);
        } catch (error) {
          const stopped = { ...own, enabled: false, endedAt: new Date().toISOString(), endReason: `Paused: its conversation was deleted and its permissions could not be copied (${error?.message || error}).` };
          paused.push(stopped);
          next.push(stopped);
        }
      }
      await this._writeAll(next);
      return { kept, paused, ended: ended.length, undo: () => this._putBack(gone, triggers, ended) };
    });
  }

  /** The deletion failed: what was moved belongs to its conversation again. One that went off meanwhile stays gone. */
  _putBack(gone, before, ended) {
    return this._change(async () => {
      const old = new Map(before.map((t) => [t.id, t]));
      const now = (await this._readAll()).map((t) => {
        const was = old.get(t.id);
        if (!was || !gone.has(was.createdByThreadId || was.targetThreadId)) return t;
        const { ownConversation, endedAt, endReason, ...rest } = t;
        return { ...rest, targetThreadId: was.targetThreadId, createdByThreadId: was.createdByThreadId, enabled: endReason ? was.enabled : t.enabled };
      });
      await this._writeAll([...now, ...ended]);
    });
  }

  async remove(id) {
    return this._change(async () => {
      const triggers = await this._readAll();
      const next = triggers.filter((t) => t.id !== id);
      await this._writeAll(next);
      return true;
    });
  }
}
