import crypto from "crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * ChatMutationEngine
 * High-reliability outbox and mutation queue for AppMageOS Unified Chat.
 * Ensures:
 * 1. Immediate optimistic UI feedback and local SQLite commit.
 * 2. Strict per-conversation serial ordering (messages A, B, C never send out of order).
 * 3. Exponential retry with jitter on network disconnects.
 * 4. Reconciliation for uncertain send states.
 */
export class ChatMutationEngine extends BaseClass {
  constructor(options = {}, appServer = null) {
    super(appServer);
    this.storage = options.storage;
    this.providerSender = options.providerSender || (async () => {});
    this._activeLanes = new Set(); // Active conversationIds currently flushing
    this._isFlushing = false;
    this._stopped = false;
  }

  async enqueueMutation(conversationId, operation, payload, messageId = null) {
    const mutationId = crypto.randomUUID();
    const now = new Date().toISOString();

    const mutation = {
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
          const sendResult = await this.providerSender(pending.operation, conversationId, payload, pending.message_id);

          await this.storage.updateMutation(pending.id, {
            state: "completed",
            updated_at: new Date().toISOString()
          });

          if (pending.message_id) {
            await this.storage.updateMessage(pending.message_id, {
              localState: sendResult?.status || "server_acknowledged",
              providerMessageId: sendResult?.providerMessageId || null
            });
          }
        } catch (err) {
          this.log.warn(`Mutation ${pending.id} failed (attempt ${pending.attempt_count + 1}): ${err.message}`);

          const isUncertain = err.code === "ECONNRESET" || err.isUncertain;
          const nextAttemptDelayMs = Math.min(60000, Math.pow(2, pending.attempt_count) * 1000 + Math.random() * 500);
          const nextAttemptAt = new Date(Date.now() + nextAttemptDelayMs).toISOString();

          await this.storage.updateMutation(pending.id, {
            state: isUncertain ? "uncertain" : "retry",
            next_attempt_at: nextAttemptAt,
            last_error: err.message,
            updated_at: new Date().toISOString()
          });

          if (pending.message_id) {
            await this.storage.updateMessage(pending.message_id, {
              localState: isUncertain ? "uncertain" : "failed",
              failureReason: err.message
            });
          }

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
