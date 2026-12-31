// The Voice conversation remembers like a person. During a call the model sees this
// call in full plus a small block: the last few calls, one or two sentences each, and lasting
// facts about the user. When a call ends, one short model call writes its summary and any new
// facts. Older things are found with `memory search`. The block changes only between calls,
// so within a call it is part of the cached prompt.
import { rm } from "node:fs/promises";
import path from "node:path";
import { readJsonSafe, writeJsonAtomic, withFileLock } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { textsIn } from "../permissions/Destinations.js";

export const MAX_CALL_SUMMARIES = 5;
export const MAX_FACTS = 20;
const MAX_SUMMARY_CHARS = 280;
const MAX_FACT_CHARS = 160;
const TRANSCRIPT_CHARS = 12_000;

export const SUMMARY_PROMPT = `You keep the memory of a voice assistant. Read the call below and reply with JSON only:
{"summary": "...", "facts": ["..."]}
- summary: one or two sentences: what the user wanted, what was done, anything still pending. Write it as a note for yourself ("The user asked...").
- facts: at most 3 lasting facts about the user worth remembering in future calls (names of people they mention, preferences, ongoing work, plans with dates). Not things about this call only, not anything secret (passwords, codes, card numbers). Use [] when there are none.
- Facts you already know are listed; do not repeat them.`;

// When the person chose a nickname or no name (the addressAs setting), the summary call is told
// not to keep their own name, and lines already kept that say it are left out of the block.
export const NO_OWN_NAME_RULE = "- Never note the user's own name or what to call them: they chose how the assistant addresses them.";

/** Whether a kept line says one of these names (whole words, case ignored). */
export function mentionsName(text, names = []) {
  const words = new Set(String(text || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  return names.some((n) => String(n || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).some((w) => w.length >= 3 && words.has(w)));
}

/** The words of one call, oldest first, as "User: ... / Assistant: ..." lines. */
export function transcriptOf(messages) {
  const lines = [];
  for (const m of messages) {
    if (m?.harnessNote || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = typeof m.content === "string" ? m.content.trim() : "";
    if (!text) continue;
    lines.push(`${m.role === "user" ? "User" : "Assistant"}: ${text}`);
  }
  const joined = lines.join("\n");
  return joined.length > TRANSCRIPT_CHARS ? `…${joined.slice(-TRANSCRIPT_CHARS)}` : joined;
}

/** Reads the model's JSON reply; tolerant of a code fence or text around it. */
export function parseSummary(text) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    const summary = String(parsed.summary || "").trim().slice(0, MAX_SUMMARY_CHARS);
    const facts = (Array.isArray(parsed.facts) ? parsed.facts : []).map((f) => String(f || "").trim().slice(0, MAX_FACT_CHARS)).filter(Boolean).slice(0, 3);
    return summary ? { summary, facts } : null;
  } catch {
    return null;
  }
}

const sameFact = (a, b) => a.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim() === b.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();

export class VoiceMemory {
  /**
   * @param {object} options
   * @param {() => string|null} options.dir - the user's agent config folder (null: no memory)
   * @param {(messages: object[]) => Promise<string>} options.summarize - one model call
   */
  constructor({ dir, summarize, log = null } = {}) {
    this.dir = dir;
    this.summarize = summarize;
    this.log = log;
    this._ending = new Set();
    /** Goes up with every clear(). A summary that belongs to an earlier count is never kept. */
    this.cleared = 0;
  }

  _file() {
    const dir = this.dir?.();
    // protected-place: in the registered "assistant-trace" of the settings folder
    return dir ? path.join(dir, "voice-memory.json") : null;
  }

  async read() {
    const file = this._file();
    if (!file) return { calls: [], facts: [] };
    const data = await readJsonSafe(file, null);
    return { calls: Array.isArray(data?.calls) ? data.calls : [], facts: Array.isArray(data?.facts) ? data.facts : [] };
  }

  /** The block a call starts with, or "" when there is nothing yet. Deterministic. */
  async block(now, options) {
    return (await this.kept(now, options)).block;
  }

  /** That block, and whether nothing in it comes from a call that held somebody else's text (`own`). */
  async kept(now = Date.now(), { hideNames = [] } = {}) {
    const read = await this.read();
    const calls = hideNames.length ? read.calls.filter((c) => !mentionsName(c.summary, hideNames)) : read.calls;
    const facts = hideNames.length ? read.facts.filter((f) => !mentionsName(f.text, hideNames)) : read.facts;
    if (!calls.length && !facts.length) return { block: "", own: true };
    const when = (at) => {
      const d = new Date(at);
      const days = Math.floor((now - at) / 86_400_000);
      const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
      return days <= 0 ? `today ${time}` : days === 1 ? `yesterday ${time}` : `${d.toISOString().slice(0, 10)} ${time}`;
    };
    const parts = ["[Voice memory: earlier calls and what you know about the user. Older things: memory search.]"];
    if (calls.length) parts.push("Recent calls:", ...calls.map((c) => `- ${when(c.endedAt)}: ${c.summary}`));
    if (facts.length) parts.push("About the user:", ...facts.map((f) => `- ${f.text}`));
    return { block: parts.join("\n"), own: [...calls, ...facts].every((entry) => entry.own === true) };
  }

  /**
   * A call ended: summarise it and keep the summary and new facts. Never throws; a call with
   * nothing said, or one already being ended, is skipped. `since`: the `cleared` count from before the
   * messages were read; what was said before a clear is not remembered, also when its summary takes long.
   */
  async endCall(voiceSessionId, messages, { ownName = true, since = this.cleared } = {}) {
    const file = this._file();
    if (!file || !voiceSessionId || since !== this.cleared || this._ending.has(voiceSessionId)) return null;
    const said = messages.filter((m) => m?.role === "user" && !m.harnessNote && typeof m.content === "string" && m.content.trim());
    if (!said.length) return null;
    this._ending.add(voiceSessionId);
    try {
      const known = (await this.read()).facts.map((f) => f.text);
      const reply = await this.summarize([
        { role: "system", content: `${SUMMARY_PROMPT}${ownName ? "" : `\n${NO_OWN_NAME_RULE}`}${known.length ? `\nKnown facts:\n${known.map((f) => `- ${f}`).join("\n")}` : ""}` },
        { role: "user", content: transcriptOf(messages) },
      ]);
      const parsed = parseSummary(reply);
      if (!parsed) {
        this.log?.warn?.("VoiceMemory: the call summary could not be read; nothing kept", { voiceSessionId });
        return null;
      }
      return await withFileLock(file, async () => {
        if (since !== this.cleared) return null;
        const data = await this.read();
        if (data.calls.some((c) => c.voiceSessionId === voiceSessionId)) return null;
        const endedAt = Date.now();
        const mark = textsIn(messages).length ? {} : { own: true };
        data.calls = [...data.calls, { voiceSessionId, endedAt, summary: parsed.summary, ...mark }].slice(-MAX_CALL_SUMMARIES);
        for (const text of parsed.facts) {
          if (!data.facts.some((f) => sameFact(f.text, text))) data.facts.push({ text, at: endedAt, ...mark });
        }
        data.facts = data.facts.slice(-MAX_FACTS);
        await writeJsonAtomic(file, data);
        this.log?.info?.("VoiceMemory: call remembered", { voiceSessionId, newFacts: parsed.facts.length, calls: data.calls.length, facts: data.facts.length });
        return { summary: parsed.summary, facts: parsed.facts };
      });
    } catch (error) {
      this.log?.warn?.("VoiceMemory: remembering the call failed", { voiceSessionId, error: error?.message });
      return null;
    } finally {
      this._ending.delete(voiceSessionId);
    }
  }

  /** Forget everything: the Voice conversation was deleted or cleared. */
  async clear() {
    this.cleared += 1; // before anything is awaited: a summary being written now stops counting
    const file = this._file();
    if (file) await withFileLock(file, () => rm(file, { force: true }));
  }
}
