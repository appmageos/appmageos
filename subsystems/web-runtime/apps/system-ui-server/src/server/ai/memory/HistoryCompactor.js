// Token-threshold-triggered agent-context compaction: once a thread's live agent
// context (SqliteThreadStore.loadAgentContext -- see that file's header comment for why
// this is a distinct thing from the permanent display history) grows past KEEP_RECENT +
// a margin, the oldest of those messages (excluding any existing compacted summary,
// which gets folded into the new one) are summarized into a single system-role message
// via one extra LLM call, and store.compactContext() records how far that summary
// covers. The full display history in `messages` is never touched by this -- nothing is
// ever archived or deleted, because nothing needs to be: it was never removed from
// `messages` in the first place.
//
// Explicit design constraint (user's own stated concern): never re-touch a stable
// summary/memory prefix block on unrelated turns -- an ordinary chat turn only ever
// APPENDS via SqliteThreadStore.append(), which never rewrites existing messages;
// compaction is a distinct, infrequent event (only once the agent-context message count
// crosses the threshold again), so the summary prefix stays byte-for-byte stable across
// every ordinary turn in between, which is what actually matters for provider-side
// prompt caching (a changing prefix defeats it; an appended tail after a stable prefix
// does not).
//
// The trigger is the active model's real budget (AIAgentService passes it from the
// model catalog) measured with the provider's own reported context size when known; the
// summary is structured so decisions, approvals/denials, verified outcomes and open tasks
// survive; tool calls and results are part of what gets summarized; a transcript too long
// for one summarization call is summarized in chunks and merged; `force` runs a manual
// Compact from the thread.
const DEFAULT_KEEP_RECENT = 20;
const DEFAULT_TRIGGER_AT = 60; // compact once total agent-context messages exceed this
const MANUAL_KEEP_RECENT = 6; // a manual Compact keeps only the last few messages verbatim
const TOOL_TEXT_LIMIT = 2000; // per tool call / result, in the transcript handed to the summarizer
const CHUNK_CHARS = 120000; // ~30k tokens per summarization call

export const SUMMARY_INSTRUCTIONS = [
  "Summarize the conversation excerpt below for the assistant's own future reference (third person, not a reply to the user).",
  "Use these sections, omitting any that would be empty:",
  "Decisions: what was decided and why.",
  "Approvals and denials: every tool approval or denial and what it covered (the user's permission choices must survive).",
  "Verified outcomes: results that were checked (command outputs, files written, values read back) -- keep exact values, paths, ids and numbers verbatim.",
  "Open tasks: what is still to do or was promised, and anything waiting on the user.",
  "Facts: other concrete facts, names and preferences the conversation established.",
  "Never drop a verified outcome or an approval/denial to save space; shorten the rest instead.",
].join("\n");

function estimateTokens(text) {
  // Cheap, provider-agnostic estimate (~4 chars/token) -- used only when the provider has
  // not reported the real context size for this thread yet.
  return Math.ceil(String(text ?? "").length / 4);
}

function clip(text, limit = TOOL_TEXT_LIMIT) {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, limit)}… [${value.length - limit} more chars]` : value;
}

/** One message as transcript text, including its tool calls, tool results and approvals. */
export function transcriptLine(message) {
  if (!message) return "";
  const role = message.role;
  const parts = [];
  if (role === "tool") {
    parts.push(`tool result (${message.name || message.tool_call_id || "tool"}): ${clip(typeof message.content === "string" ? message.content : JSON.stringify(message.content))}`);
    return parts.join("\n");
  }
  const text = typeof message.content === "string" ? message.content : (message.content == null ? "" : JSON.stringify(message.content));
  if (text) parts.push(`${role}: ${text}`);
  for (const call of message.tool_calls || []) {
    parts.push(`${role} called ${call.function?.name}(${clip(call.function?.arguments, 600)})`);
  }
  for (const activity of message.toolActivity || []) {
    // The turn trace also holds what the model said between tools, and steers.
    if (activity.kind === "text") { parts.push(`${role} (between tools): ${clip(activity.content)}`); continue; }
    if (activity.kind === "steer") { parts.push(`user (while it worked): ${clip(activity.content)}`); continue; }
    const outcome = activity.outcome || "running";
    const verdict = outcome === "denied" ? "DENIED by the user" : outcome === "refused" ? "refused (safety rule)" : outcome;
    parts.push(`tool ${activity.toolName} [${verdict}]${activity.description ? ` ${clip(activity.description, 300)}` : ""}${activity.resultSummary ? ` -> ${clip(activity.resultSummary)}` : ""}`);
  }
  return parts.join("\n");
}

// A measurement under this share of the message estimate can't have carried the whole
// conversation (the estimate is chars / 4, which runs a little high for some text).
const MEASURED_FLOOR = 0.6;

export class HistoryCompactor {
  constructor({ inference, log, keepRecent = DEFAULT_KEEP_RECENT, triggerAt = DEFAULT_TRIGGER_AT, chunkChars = CHUNK_CHARS } = {}) {
    this.inference = inference;
    this.log = log;
    this.keepRecent = keepRecent;
    this.triggerAt = triggerAt;
    this.chunkChars = chunkChars;
  }

  /** Estimated tokens of the messages alone (summary, text, tool calls and results). */
  messageTokens(rows, summaryMessage = null) {
    return estimateTokens([summaryMessage?.content || "", ...rows.map((r) => transcriptLine(r.message))].join("\n"));
  }

  /** Context size in tokens. The provider-reported size of the last
   * full-context call, plus an estimate of the messages added after the message it covered
   * (`measuredThroughSeq`); never less than the messages' own estimate, so a measurement from a
   * smaller request can't make a long conversation look short. Without a measurement: the
   * message estimate plus the overhead (system prompt, tool definitions) last measured. */
  contextTokens(rows, { summaryMessage = null, measuredTokens = null, measuredThroughSeq = null, overheadTokens = null } = {}) {
    const overhead = Number.isFinite(overheadTokens) && overheadTokens > 0 ? overheadTokens : 0;
    const messages = this.messageTokens(rows, summaryMessage);
    const estimate = messages + overhead;
    if (!(Number.isFinite(measuredTokens) && measuredTokens > 0)) return { tokens: estimate, estimated: true };
    const after = Number.isFinite(measuredThroughSeq) ? rows.filter((r) => Number(r.seq) > measuredThroughSeq) : [];
    const measured = measuredTokens + (after.length ? estimateTokens(after.map((r) => transcriptLine(r.message)).join("\n")) : 0);
    // A real full-context measurement always covers at least the message text; less means it
    // came from a smaller request, so the estimate is the better number.
    if (measured >= messages * MEASURED_FLOOR) return { tokens: measured, estimated: after.length > 0 };
    return { tokens: estimate, estimated: true };
  }

  /** The measurement a thread record carries, as contextTokens() options. */
  static measurementOf(thread) {
    return {
      measuredTokens: thread?.contextTokens ?? null,
      measuredThroughSeq: Number.isFinite(thread?.contextTokensSeq) ? thread.contextTokensSeq : null,
      overheadTokens: thread?.contextOverheadTokens ?? null,
    };
  }

  /**
   * @param {Array} rows - [{ seq, message }] from SqliteThreadStore._loadAgentContextRows.
   * @param {number|null} budgetTokens - the active model's budget (AIAgentService passes it
   *   from the model catalog). When given, this is the trigger; the message-count threshold
   *   is only a fallback for callers without a budget.
   * @param {number|null} measuredTokens - the provider-reported context size, when known.
   */
  shouldCompact(rows, budgetTokens = null, measurement = {}) {
    if (Number.isFinite(budgetTokens) && budgetTokens > 0) {
      const given = typeof measurement === "number" || measurement === null ? { measuredTokens: measurement } : measurement;
      return this.contextTokens(rows, given).tokens > budgetTokens;
    }
    return rows.length > this.triggerAt;
  }

  /**
   * Adjusts a naive split index so it never separates a `role: "assistant"` message
   * carrying `tool_calls` from its `role: "tool"` result rows -- summarizing half of a
   * tool exchange would leave a dangling tool_call_id with no matching result (or vice
   * versa), which every provider's chat-completions format rejects outright.
   */
  _adjustSplitForToolPairs(rows, splitIndex) {
    let idx = splitIndex;
    while (idx > 0 && rows[idx]?.message?.role === "tool") idx--;
    if (rows[idx - 1]?.message?.role === "assistant" && rows[idx - 1]?.message?.tool_calls?.length) idx--;
    return idx;
  }

  /** Splits transcript lines into chunks of at most `chunkChars`. */
  _chunks(lines) {
    const chunks = [];
    let current = "";
    for (const line of lines) {
      if (current && current.length + line.length + 1 > this.chunkChars) {
        chunks.push(current);
        current = "";
      }
      current = current ? `${current}\n${line}` : line;
    }
    if (current) chunks.push(current);
    return chunks;
  }

  async _summarize(config, text) {
    const response = await this.inference.chat(config.provider, config.model, [
      { role: "system", content: SUMMARY_INSTRUCTIONS },
      { role: "user", content: text },
    ], {});
    return response?.message?.content?.trim() || "";
  }

  /**
   * @param {object} store - SqliteThreadStore instance (already scoped to the right user).
   * @param {string} threadId
   * @param {object} config - { provider, model } to run the summarization call with.
   * @param {object} [options]
   * @param {number} [options.budgetTokens] - see shouldCompact.
   * @param {number} [options.measuredTokens] - provider-reported context size, see shouldCompact.
   * @param {boolean} [options.force] - manual Compact: run regardless of the budget.
   * @returns {Promise<{compacted: boolean, summarizedCount?: number, keptCount?: number, chunks?: number, reason?: string}>}
   */
  async maybeCompact(store, threadId, config, options = {}) {
    const { summaryMessage: existingSummary, recent: rows } = await store._loadAgentContextRows(threadId);
    // The thread's own stored measurement, unless the caller gives one.
    const thread = options.measuredTokens === undefined && typeof store.getThread === "function" ? await store.getThread(threadId).catch(() => null) : null;
    const measurement = options.measuredTokens === undefined
      ? { summaryMessage: existingSummary, ...HistoryCompactor.measurementOf(thread) }
      : { summaryMessage: existingSummary, measuredTokens: options.measuredTokens, measuredThroughSeq: options.measuredThroughSeq ?? null };
    if (!options.force && !this.shouldCompact(rows, options.budgetTokens, measurement)) return { compacted: false, reason: "under budget" };

    const keep = options.force ? Math.min(this.keepRecent, MANUAL_KEEP_RECENT) : this.keepRecent;
    const splitIndex = this._adjustSplitForToolPairs(rows, Math.max(rows.length - keep, 0));
    const keptRows = rows.slice(splitIndex);
    const toSummarizeRows = rows.slice(0, splitIndex);
    if (toSummarizeRows.length === 0) return { compacted: false, reason: "nothing old enough to summarize" };

    // An existing compacted summary (from a previous round) is folded into the text being
    // summarized -- there is only ever at most one summary message.
    const lines = existingSummary ? [`[Previous summary]\n${existingSummary.content}`] : [];
    lines.push(...toSummarizeRows.map((r) => transcriptLine(r.message)).filter(Boolean));
    const chunks = this._chunks(lines);
    let summaryText;
    try {
      if (chunks.length === 1) {
        summaryText = await this._summarize(config, chunks[0]);
      } else {
        // Long tool runs: summarize each chunk, then merge the partial summaries into one.
        const partials = [];
        for (const [index, chunk] of chunks.entries()) {
          partials.push(`[Part ${index + 1} of ${chunks.length}]\n${await this._summarize(config, chunk)}`);
        }
        summaryText = await this._summarize(config, `These are summaries of consecutive parts of one conversation. Merge them into one summary.\n\n${partials.join("\n\n")}`);
      }
    } catch (err) {
      this.log?.warn?.("HistoryCompactor: summarization call failed, skipping compaction this round", { operation: "maybeCompact", threadId, error: err?.message });
      return { compacted: false, reason: "summarization failed" }; // fail closed: keep the context as-is
    }
    if (!summaryText) return { compacted: false, reason: "empty summary" };

    const throughSeq = toSummarizeRows[toSummarizeRows.length - 1].seq;
    const marker = { summarizedCount: toSummarizeRows.length, keptCount: keptRows.length, manual: Boolean(options.force) };
    await store.compactContext(threadId, { summaryText: `[Earlier conversation summary]\n${summaryText}`, throughSeq, marker });
    this.log?.info?.("HistoryCompactor: compacted thread agent-context", {
      operation: "maybeCompact", threadId, summarizedCount: toSummarizeRows.length, keptCount: keptRows.length,
      chunks: chunks.length, manual: Boolean(options.force), estimatedSummaryTokens: estimateTokens(summaryText),
    });
    return { compacted: true, summarizedCount: toSummarizeRows.length, keptCount: keptRows.length, chunks: chunks.length, throughSeq, manual: Boolean(options.force) };
  }
}
