import crypto from "crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { chatSendFailure } from "./ChatOutbox.js";

/** How often a change the chat service refuses is tried before it ends. */
const MAX_REFUSALS = 8;

/**
 * ChatMutationEngine
 * Queue for changes to what is already in a conversation (edit, delete, reaction, read, pin, archive, mute, block):
 * in order per conversation, tried again with a growing pause. Making one twice changes nothing, so it repeats them
 * freely. Messages are not sent here: ChatOutbox does that.
 */
export class ChatMutationEngine extends BaseClass {
  constructor(options = {}, appServer = null) {
    super(appServer);
    this.storage = options.storage;
    this.providerSender = options.providerSender || (async () => {});
    this._activeLanes = new Set(); // Active conversationIds currently flushing
    this.gaveUp = options.gaveUp || (async () => {});
    this.retryMs = options.retryMs ?? 1000;
    this._refusals = new Map(); // mutation id -> how often the service said no
    this._isFlushing = false;
    this._stopped = false;
  }

  /** A change ready to be stored; whoever stores it with something else then calls triggerLane. */
  static mutation(conversationId, operation, payload, messageId = null) {
    const mutationId = crypto.randomUUID();
    const now = new Date().toISOString();

    return {
      id: mutationId,
      conversation_id: conversationId,
      message_id: messageId,
      operation,
      payload_json: JSON.stringify(payload || {}),
      state: "pending",
      attempt_count: 0,
      next_attempt_at: now,
      last_error: null,
      provider_correlation_id: messageId || mutationId,
      created_at: now,
      updated_at: now
    };
  }

  async enqueueMutation(conversationId, operation, payload, messageId = null) {
    const mutation = ChatMutationEngine.mutation(conversationId, operation, payload, messageId);
    await this.storage.createMutation(mutation);
    this.triggerLane(conversationId);
    return mutation;
  }

  triggerLane(conversationId) {
    if (this._stopped) return;
    if (this._activeLanes.has(conversationId)) return;
    this._processLane(conversationId).catch(err => {
      this.log.error(`Lane error for conversation ${conversationId}:`, err);
    });
  }

  async _processLane(conversationId) {
    this._activeLanes.add(conversationId);
    try {
      while (true) {
        if (this._stopped) break;
        const pending = await this.storage.getNextPendingMutation(conversationId);
        if (!pending) break;

        const payload = JSON.parse(pending.payload_json || "{}");

        try {
          await this.storage.updateMutation(pending.id, {
            state: "processing",
            attempt_count: pending.attempt_count + 1,
            updated_at: new Date().toISOString()
          });

          // Dispatch mutation to provider adapter
          await this.providerSender(pending.operation, conversationId, payload, pending.message_id);

          await this.storage.updateMutation(pending.id, {
            state: "completed",
            updated_at: new Date().toISOString()
          });
        } catch (err) {
          this.log.warn(`Mutation ${pending.id} failed (attempt ${pending.attempt_count + 1}): ${err.message}`);

          // Without a connection it waits as long as needed. An answer that stays "no" ends it, so the changes after it go on.
          const refusals = chatSendFailure(err).status === "waiting" ? 0 : (this._refusals.get(pending.id) || 0) + 1;
          this._refusals.set(pending.id, refusals);
          if (refusals >= MAX_REFUSALS) {
            this._refusals.delete(pending.id);
            await this.storage.updateMutation(pending.id, { state: "failed", last_error: err.message, updated_at: new Date().toISOString() });
            await this.gaveUp(pending);
            continue;
          }
          const nextAttemptDelayMs = Math.min(60000, (Math.pow(2, pending.attempt_count) + Math.random() / 2) * this.retryMs);
          const nextAttemptAt = new Date(Date.now() + nextAttemptDelayMs).toISOString();

          await this.storage.updateMutation(pending.id, {
            state: "retry",
            next_attempt_at: nextAttemptAt,
            last_error: err.message,
            updated_at: new Date().toISOString()
          });

          // Break lane loop on error to preserve strict sequence
          const retryTimer = setTimeout(() => this.triggerLane(conversationId), nextAttemptDelayMs + 25);
          retryTimer?.unref?.();
          break;
        }
      }
    } finally {
      this._activeLanes.delete(conversationId);
    }
  }

  async flushAllPending() {
    if (this._stopped) return;
    await this.storage.resumeInterruptedMutations?.();
    const conversationIds = await this.storage.getDistinctPendingMutationConversations();
    for (const convId of conversationIds) {
      this.triggerLane(convId);
    }
  }

  async stop() {
    this._stopped = true;
    const deadline = Date.now() + 2000;
    while (this._activeLanes.size && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}
