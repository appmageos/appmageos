import crypto from "crypto";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { ChatStorage } from "../chat/ChatStorage.js";
import { ChatBlobStore } from "../chat/ChatBlobStore.js";
import { ChatMutationEngine } from "../chat/ChatMutationEngine.js";
import path from "node:path";
import { usingPlaces } from "../helpers/open-places.js";
import { forAnApp } from "../permissions/ApprovedPlaces.js";
import { resolveWhatsAppDisplayName, extractWhatsAppJidInfo, isPlaceholderTitle } from "../contacts/PhoneIdentity.js";

// A contact's own name: aggregated contacts carry displayName (with isNamed false when it is only a number or
// an address standing in for a name). They have no `name` field, so reading it meant a local name never applied.
export function contactDisplayName(contact) {
  if (!contact) return null;
  if (contact.isNamed === false) return null;
  const name = String(contact.displayName || contact.name || "").trim();
  return name || null;
}

const WA_DIAG = process.env.APPMAGE_WA_DIAG === "1";
const MEDIA_KINDS = new Set(["image", "video", "audio", "voice", "sticker", "document"]);

/**
 * UnifiedChatService
 * AppMageOS Unified Communications dataset and messaging engine.
 * Powered by asynchronous, non-blocking SQLite and ChatMutationEngine.
 */
export default class UnifiedChatService extends BaseService {
  constructor(appServer) {
    super(appServer);
    this.storage = new ChatStorage();
    this.blobStore = new ChatBlobStore();
    this.mutationEngine = null;
    this.presenceMap = new Map(); // identityId -> { status, lastSeen }
    this.typingMap = new Map();   // conversationId:identityId -> timer
    this._ingestLocks = new Map();
  }

  async initialize() {
    await this.storage.init();
    await this.storage.repairInvalidContactLinks();
    await this.blobStore.init();

    this.mutationEngine = new ChatMutationEngine({
      storage: this.storage,
      providerSender: async (operation, conversationId, payload, messageId) => {
        return this._dispatchProviderMutation(operation, conversationId, payload, messageId);
      }
    });

    // Ensure a default local chat source exists for testing/local chats
    const sources = await this.storage.getSources();
    if (sources.length === 0) {
      await this.storage.upsertSource({
        id: "source_local_default",
        accountId: "local",
        providerType: "local",
        displayName: "AppMage Local Chat",
        enabled: true,
        connectionState: "connected",
        syncState: "healthy",
        syncMode: "realtime",
        capabilities: {
          sendText: true,
          sendMedia: true,
          reactions: true,
          typing: true,
          reply: true,
          edit: true,
          delete: true
        }
      });
    }

    // Auto-discover and register active WhatsApp / online accounts from UserAccountService
    const syncAccounts = async () => {
      try {
        const accountService = await this.appServer?.getService?.("UserAccountService");
        if (accountService) {
          const accounts = (await Promise.resolve(accountService.listAccounts?.() || [])).filter(Boolean);
          const chatAccounts = accounts.filter(acc => acc.providerId === "whatsapp");
          // An account missing from this list keeps its chats: the list is also empty when the accounts could not be
          // read. Chats go only with "removed" below, when a person removes the account.
          for (const acc of chatAccounts) {
              const source = await this.storage.upsertSource({
                id: acc.id,
                accountId: acc.id,
                providerType: acc.providerId || "whatsapp",
                displayName: acc.label || acc.displayName || `WhatsApp (${acc.username || acc.id})`,
                enabled: true,
                connectionState: acc.health || "connected",
                syncState: "healthy",
                syncMode: "realtime",
                capabilities: {
                  sendText: true,
                  sendMedia: true,
                  reactions: true,
                  typing: true,
                  reply: true,
                  edit: true,
                  delete: true,
                  fullResync: true
                }
              });

              this.appServer?.io?.emit("chat-source-updated", source);

              // Auto-resume WhatsApp bridge daemon if connected
              if (acc.providerId === "whatsapp" && acc.health === "connected") {
                const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
                if (bridgeManager) {
                  bridgeManager.ensureBridge(acc.id).then(async bridge => {
                    try {
                      await bridge.client.call("connect");
                    } catch {}
                  }).catch(() => {});
                }
              }
          }
        }
      } catch (err) {
        this.log.warn(`Error discovering accounts: ${err.message}`);
      }
    };

    // Removing an account already takes its chats along (WhatsAppBridgeManager.removeAccount); this is for what is left.
    const forgetAccount = async (accountId) => {
      for (const source of await this.storage.getSources()) {
        if (!accountId || source.providerType === "local" || source.accountId !== accountId) continue;
        await this.storage.purgeSource(source.id);
        this.appServer?.io?.emit("chat-source-removed", { sourceId: source.id });
      }
    };

    this._accountSyncTimer = setTimeout(() => {
      syncAccounts().catch(() => {});
    }, 100);
    this._accountSyncTimer?.unref?.();

    // Register HTTP handlers for media and blob streaming
    const fileServer = this.appServer?.getFileServer?.();
    if (fileServer?.registerHandler) {
      fileServer.registerHandler("/api/chat/media/:filename", { access: "session", bytes: "remote" }, async (req, res) => {
        const filename = req.params?.filename;
        if (!filename) return res.status(400).send("Filename required");
        const fs = await import("fs");
        const path = await import("path");
        const filePath = path.join(this.blobStore.baseDir, "media", filename);
        if (await fileExistsSafe(filePath)) {
          return res.sendFile(filePath);
        }
        return res.status(404).send("Media file not found");
      });

      fileServer.registerHandler("/api/blobs/:id", { access: "session", bytes: "remote" }, async (req, res) => {
        const id = req.params?.id;
        if (!id) return res.status(400).send("Blob ID required");
        const blob = await this.storage.getBlob(id);
        if (blob && blob.storagePath) {
          const fs = await import("fs");
          if (await fileExistsSafe(blob.storagePath)) {
            return res.sendFile(blob.storagePath);
          }
        }
        return res.status(404).send("Blob not found");
      });
    }

    // Listen for real-time account additions / removals
    if (typeof this.appServer?.io?.on === "function") {
      this.appServer.io.on("user-accounts-changed", () => syncAccounts().catch(() => {}));
      this.appServer.io.on("online-accounts-changed", ({ action, accountId } = {}) => {
        if (action !== "removed") return void syncAccounts().catch(() => {});
        forgetAccount(accountId).catch((error) => this.log.warn("The chats of a removed account could not be removed", { error: error?.message }));
      });
      // A contact named, renamed or merged: its direct chats take the name now, not at the chat's next message.
      this.appServer.io.on("contacts-changed", () => this.scheduleContactTitleRefresh());
      this.appServer.io.on("whatsapp-connection-state", ({ accountId, status, user }) => {
        if (status === "connected" && user) {
          this.storage.upsertSource({
            id: accountId,
            accountId,
            providerType: "whatsapp",
            displayName: user.name ? `WhatsApp (${user.name})` : `WhatsApp (${user.phone || accountId})`,
            enabled: true,
            connectionState: "connected",
            syncState: "healthy",
            syncMode: "realtime"
          }).then(source => {
            this.appServer?.io?.emit("chat-source-updated", source);
          }).catch(() => {});
        }
      });
    }

    // Flush any pending mutations from previous session
    this.mutationEngine.flushAllPending().catch(err => {
      this.log.warn(`Error flushing pending mutations on boot: ${err.message}`);
    });

    // Light one-shot reconciliation, well after boot so it never competes
    // with the shell coming up. Only touches @lid conversations that actually
    // have messages (empty @lid contact-sync entries are already hidden and
    // have no PN mapping -- iterating them is pointless work). Avatars are
    // deferred to the history-complete handler / on-open.
    this._reconcileTimer = setTimeout(async () => {
      if (this._reconciled) return;
      this._reconciled = true;
      try {
        for (const src of await this.storage.getSources()) {
          if (src.providerType !== "whatsapp") continue;
          await this.mergeDuplicateLidConversations(src.id).catch(() => {});
        }
      } catch (err) {
        this.log.warn(`boot reconcile failed: ${err.message}`);
      }
    }, 45000);
    this._reconcileTimer?.unref?.();
  }

  async onServerStop() {
    if (this._reconcileTimer) { clearTimeout(this._reconcileTimer); this._reconcileTimer = null; }
    if (this._accountSyncTimer) {
      clearTimeout(this._accountSyncTimer);
      this._accountSyncTimer = null;
    }
    this.storage?.close?.();
  }

  // --- SOURCES / ACCOUNTS ---

  async getSources() {
    return this.storage.getSources();
  }

  // Confirmed live 2026-08-27, user's own direct instruction ("we must
  // pull the message when it's empty" -- repeated more than once):
  // resyncSourceFromStart is the ONLY existing way to ask WhatsApp for a
  // fresh history-sync notification, but it gates the whole thing behind
  // an all-or-nothing "purge local data only if historySync reaches
  // 'complete' within 90s" contract that we already confirmed fails
  // reliably for this account. requestFullResync() itself (the actual
  // "reconnect with reset sync counters" call) does NOT purge anything on
  // its own -- that purge only happens in resyncSourceFromStart's own
  // wrapper logic above. This calls it directly: strictly additive, safe
  // to call as many times as needed, and now meaningfully more useful
  // than before thanks to the embedded chat.messages fix (bridge-server.js)
  // -- a fresh history-sync notification should recover real content it
  // previously received but silently never read.
  // Reconnecting the whole account is much heavier than a single
  // prioritizeConversation call, so this is throttled per source
  // independent of the placeholder/photo trickle workers' own pacing --
  // several empty threads opened in a row should trigger at most one
  // reconnect per window, not one per thread.
  static FRESH_HISTORY_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;

  async requestFreshHistorySync(sourceId) {
    if (WA_DIAG) this.log.info(`WA_DIAG requestFreshHistorySync.enter sourceId=${sourceId} stack=${new Error().stack?.split("\n").slice(2,5).join(" | ")}`);
    const source = (await this.storage.getSources()).find(item => item.id === sourceId);
    if (source?.providerType !== "whatsapp") return { requested: false };
    this._freshHistorySyncAt = this._freshHistorySyncAt || new Map();
    const lastAt = this._freshHistorySyncAt.get(sourceId) || 0;
    if (Date.now() - lastAt < UnifiedChatService.FRESH_HISTORY_SYNC_MIN_INTERVAL_MS) {
      return { requested: false, throttled: true };
    }
    const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
    if (!bridgeManager) return { requested: false };
    try {
      await bridgeManager.requestFullResync(source.accountId);
      this._freshHistorySyncAt.set(sourceId, Date.now());
      return { requested: true };
    } catch (err) {
      return { requested: false, error: err.message };
    }
  }

  async resyncSourceFromStart(sourceId) {
    const source = (await this.storage.getSources()).find(item => item.id === sourceId);
    if (!source) throw new Error(`Chat source not found: ${sourceId}`);
    if (source.providerType === "local") throw new Error("Local Chat sources cannot be provider-resynchronized");

    if (source.providerType === "whatsapp") {
      const manager = await this.appServer?.getService?.("WhatsAppBridgeManager");
      let status = null;
      for (let attempt = 0; manager && attempt < 10; attempt++) {
        status = await manager.getStatus(source.accountId);
        if (status?.isPaired) break;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      if (!manager || !status?.isPaired) throw new Error("WhatsApp must remain paired before local data can be cleared");
      // Never purge the canonical local cache until the provider has actually
      // rebuilt its message cache. Chat metadata alone has timestamps but no
      // openable timeline and must not be presented as a successful resync.
      await manager.requestFullResync(source.accountId);
      let historyReady = false;
      for (let attempt = 0; attempt < 180; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const current = await manager.getStatus(source.accountId);
        const history = current?.historySync;
        if (history?.state === "complete" && history?.lastEventAt) {
          historyReady = true;
          break;
        }
      }
      if (!historyReady) {
        throw new Error("WhatsApp history replay did not complete; existing local chat data was preserved");
      }
      await this.storage.purgeSource(sourceId);
      await this.storage.upsertSource({ ...source, connectionState: "connected", syncState: "syncing" });
      await manager._syncInitialWhatsAppChats(source.accountId);
      const refreshed = (await this.storage.getSources()).find(item => item.id === sourceId);
      await this.storage.upsertSource({
        ...(refreshed || source),
        connectionState: "connected",
        syncState: "healthy",
        lastSyncAt: new Date().toISOString(),
        lastSuccessAt: new Date().toISOString()
      });
    } else {
      throw new Error(`${source.providerType} does not yet implement the universal full-resync provider contract`);
    }
    this.appServer?.io?.emit("chat-source-resync-started", { sourceId, providerType: source.providerType });
    this.appServer?.io?.emit("chat-conversations-refresh", { accountId: source.accountId });
    return { success: true, sourceId, mode: "connected-provider-cache" };
  }

  async reconcileBlocklist(accountId, blocklist = []) {
    const blocked = new Set(blocklist);
    const rows = await this.storage.sqliteDb.prepare(`
      SELECT id, provider_conversation_id, is_blocked FROM conversations
      WHERE source_id = ? AND kind = 'direct'
    `).all([accountId]);
    for (const row of rows) {
      const aliases = await this.storage.sqliteDb.prepare(`
        SELECT alias FROM chat_identity_aliases
        WHERE source_id = ? AND identity_id IN (
          SELECT identity_id FROM chat_identity_aliases
          WHERE source_id = ? AND alias = ?
        )
      `).all([accountId, accountId, row.provider_conversation_id]);
      const isBlocked = [row.provider_conversation_id, ...aliases.map(item => item.alias)]
        .some(alias => blocked.has(alias));
      if (Boolean(row.is_blocked) === isBlocked) continue;
      const updated = await this.storage.updateConversation(row.id, { isBlocked });
      this.appServer?.io?.emit("chat-conversation-updated", updated);
    }
  }

  async handleHistorySyncProgress(accountId, data) {
    const source = await this._resolveWaSource(accountId);
    if (!source) return;
    const now = new Date().toISOString();

    // Durable per-phase sync state (spec §9).
    if (data.syncTypeNum !== undefined && data.syncTypeNum !== null) {
      await this.storage.saveHistorySyncState({
        accountId,
        syncType: String(data.syncTypeNum),
        chunkOrder: data.chunkOrder || 0,
        isLatest: Boolean(data.isLatest),
        progress: data.progress || 0,
        status: data.status || (data.state === "complete" ? "complete" : "syncing")
      }).catch(() => {});
    }

    // Overall state comes from the bridge's phase-aware computation.
    const overall = data.state === "complete" ? "healthy"
      : data.status === "paused" ? "partial"
      : "syncing";
    const updated = await this.storage.upsertSource({
      ...source,
      syncState: overall,
      lastSyncAt: now,
      lastSuccessAt: data.state === "complete" ? now : source.lastSuccessAt
    });
    this.appServer?.io?.emit("chat-source-updated", updated);
  }

  // --- CONVERSATIONS ---

  async getConversations(filter = {}) {
    // Pure local read. The conversation list is populated by the provider
    // event pipeline (chat-received / message ingest), never by a UI-triggered
    // provider round-trip -- opening the client must not interfere with an
    // active history sync (see whatsapp-bridge-production-reliability.md §36).
    const list = await this.storage.getConversations(filter);
    return (list || []).map(conv => {
      const isWa = conv.sourceId?.startsWith("wa_") || conv.sourceId?.includes("whatsapp");
      return {
        ...conv,
        capabilities: {
          audioCall: !isWa,
          videoCall: !isWa,
          reactions: true,
          quotedReplies: true,
          mediaUpload: true,
          voiceNotes: true,
          presence: true,
          groupManagement: true,
          readReceipts: true
        }
      };
    });
  }

  async getConversation(id) {
    return this.storage.getConversation(id);
  }

  async createDirectConversation({ contactId, phone, email, sourceId, title }) {
    let resolvedSourceId = sourceId;
    if (!resolvedSourceId) {
      const sources = await this.storage.getSources();
      resolvedSourceId = sources[0]?.id || "source_local_default";
    }

    const providerConversationId = phone || email || contactId || `direct_${Date.now()}`;
    const conv = await this.storage.upsertConversation({
      sourceId: resolvedSourceId,
      providerConversationId,
      kind: "direct",
      title: title || phone || email || "Direct Message",
      contactId: contactId || null,
      securityMode: "transport_encrypted"
    });

    this.appServer?.io?.emit("chat-conversation-created", conv);
    return conv;
  }

  /**
   * A text to one contact on one source: their direct conversation there, or a new one made the
   * way the New chat dialog makes it. The Assistant's "contacts message" (2026-12-09 showcase s05).
   */
  async messageContact({ contactId, sourceId, text, phone = null, title = null }) {
    const existing = (await this.storage.getConversations({ contactId, sourceId }) || [])
      .find((c) => c.contactId === contactId && c.sourceId === sourceId && (c.kind || "direct") === "direct" && !c.isArchived);
    const conversation = existing || await this.createDirectConversation({ contactId, phone, sourceId, title });
    const sent = await this.sendMessage({ conversationId: conversation.id, text });
    return { ...(sent && typeof sent === "object" ? sent : {}), conversationId: conversation.id, createdConversation: !existing };
  }

  async createGroupConversation({ title, topic, participantIdentities = [], sourceId }) {
    let resolvedSourceId = sourceId;
    if (!resolvedSourceId) {
      const sources = await this.storage.getSources();
      resolvedSourceId = sources[0]?.id || "source_local_default";
    }

    const conv = await this.storage.upsertConversation({
      sourceId: resolvedSourceId,
      providerConversationId: `group_${Date.now()}`,
      kind: "group",
      title: title || "New Group",
      topic: topic || null,
      securityMode: "transport_encrypted"
    });

    this.appServer?.io?.emit("chat-conversation-created", conv);
    return conv;
  }

  async markConversationRead(conversationId) {
    const unreadProviderRows = await this.storage.sqliteDb.prepare(`
      SELECT provider_message_id FROM messages
      WHERE conversation_id = ? AND is_from_self = 0 AND provider_message_id IS NOT NULL
      ORDER BY sent_at DESC LIMIT 100
    `).all([conversationId]);
    const conv = await this.storage.updateConversation(conversationId, {
      unreadCount: 0,
      mentionCount: 0
    });
    this.appServer?.io?.emit("chat-conversation-updated", conv);

    // Enqueue mark_read mutation to remote provider
    if (this.mutationEngine) {
      this.mutationEngine.enqueueMutation(conversationId, "mark_read", {
        messageKeys: unreadProviderRows.map(row => row.provider_message_id)
      }).catch(() => {});
    }
    return conv;
  }

  async setConversationPinned(conversationId, isPinned) {
    const conv = await this.storage.updateConversation(conversationId, { isPinned });
    this.appServer?.io?.emit("chat-conversation-updated", conv);
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "pin", { isPinned: Boolean(isPinned) });
    }
    return conv;
  }

  async getPinnedMessages(conversationId) {
    return this.storage.getPinnedMessages(conversationId);
  }

  async pinMessage(conversationId, messageId, duration = 604800) {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) throw new Error("Message not found");
    await this.storage.pinMessage(conversationId, messageId, msg.providerMessageId, "me", new Date().toISOString(), new Date(Date.now() + duration * 1000).toISOString());
    this.appServer?.io?.emit("chat-pin-updated", { conversationId, messageId, pinned: true });
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "pin-message", { messageId, pinned: true, duration });
    }
  }

  async unpinMessage(conversationId, messageId) {
    await this.storage.unpinMessage(conversationId, messageId);
    this.appServer?.io?.emit("chat-pin-updated", { conversationId, messageId, pinned: false });
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "pin-message", { messageId, pinned: false });
    }
  }

  async setConversationArchived(conversationId, isArchived) {
    const conv = await this.storage.updateConversation(conversationId, { isArchived });
    this.appServer?.io?.emit("chat-conversation-updated", conv);
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "archive", { isArchived: Boolean(isArchived) });
    }
    return conv;
  }

  async setConversationMuted(conversationId, isMuted, muteUntil = null) {
    const conv = await this.storage.updateConversation(conversationId, { isMuted, muteUntil });
    this.appServer?.io?.emit("chat-conversation-updated", conv);
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "mute", {
        isMuted: Boolean(isMuted),
        muteUntil
      });
    }
    return conv;
  }

  async setConversationBlocked(conversationId, isBlocked) {
    const conv = await this.storage.getConversation(conversationId);
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);
    if (conv.kind !== "direct") throw new Error("Only direct conversations can be blocked");
    const updated = await this.storage.updateConversation(conversationId, { isBlocked: Boolean(isBlocked) });
    this.appServer?.io?.emit("chat-conversation-updated", updated);
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "block", { isBlocked: Boolean(isBlocked) });
    }
    return updated;
  }

  // Confirmed live 2026-08-27, from the user's own design ask: a
  // conversation should not just sit showing "no messages yet" forever --
  // opening it (or scrolling it into view in the list) should actively ask
  // for its content to resolve first, matching WhatsApp Web's own
  // lazy-load-on-view behavior. This can't magically fetch history that
  // was never even stub-referenced during sync (WhatsApp's on-demand API
  // requires an existing message key to anchor from -- see
  // fetchMessageHistory's own docs), but for the very common case of "we
  // have the message's key/timestamp from history sync, just not its
  // decrypted content yet" (see processIncomingMessage's placeholder-resend
  // queue in bridge-server.js), this just re-orders that already-pending
  // work instead of waiting for FIFO order to reach it.
  // Confirmed live 2026-08-27 ("even the filtering bug is not gone, nlp
  // still shows up", "none of the business groups still show the names"):
  // ensureExternalConversation no longer lets a metadata-only touch bump
  // lastActivityAt or overwrite a real title (see its own comment) --
  // correct going forward, but that also means it can no longer correct
  // conversations that were ALREADY corrupted by the bug before that fix
  // shipped (a stale last_activity_at frozen from a phone-number-change
  // event, or a title frozen as a fake "+<lid digits>" number from before
  // the @lid name-resolution fix existed). This is the one-time repair
  // pass for those: real message activity (if any exists locally) is
  // always the authoritative last_activity_at; for a conversation with no
  // synced messages yet, the bridge's current live chat timestamp is the
  // best available ground truth. Names are corrected via the now-fixed
  // ensureExternalConversation update path, which only overwrites a
  // "+digits" placeholder title, never a real one.
  // Fold every duplicate @lid conversation into its PN twin. Driven by the
  // durable alias table + the bridge's jid map. Safe to run repeatedly.
  async mergeDuplicateLidConversations(sourceId) {
    const source = (await this.storage.getSources()).find(s => s.id === sourceId);
    if (source?.providerType !== "whatsapp") return { merged: 0 };
    const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
    const jidMap = await bridgeManager?.getJidMap?.(source.accountId).catch(() => ({})) || {};
    const [active, archived] = await Promise.all([
      this.storage.getConversations({ sourceId, limit: 10000, isArchived: false, includeEmpty: true }),
      this.storage.getConversations({ sourceId, limit: 10000, isArchived: true, includeEmpty: true })
    ]);
    let merged = 0;
    // Only @lid conversations that actually carry messages are worth merging;
    // the empty LID-only contact-sync entries are hidden and mapless.
    const lidConvs = [];
    for (const c of [...active, ...archived]) {
      if (!c.providerConversationId?.endsWith("@lid")) continue;
      const has = await this.storage.sqliteDb.prepare("SELECT 1 FROM messages WHERE conversation_id = ? LIMIT 1").get([c.id]).catch(() => null);
      if (has) lidConvs.push(c);
    }
    this.log.info(`WA mergeDuplicateLid: sourceId=${sourceId} lidConvsWithMsgs=${lidConvs.length} jidMapKeys=${Object.keys(jidMap).length}`);
    for (const conv of lidConvs) {
      const jid = conv.providerConversationId;
      if (!jid || !jid.endsWith("@lid")) continue;
      // Resolve PN: bridge jid map first, then the alias table.
      let pn = jidMap[jid] || null;
      if (!pn) {
        const alias = await this.storage.sqliteDb.prepare(`
          SELECT a2.alias FROM chat_identity_aliases a1
          JOIN chat_identity_aliases a2 ON a2.identity_id = a1.identity_id AND a2.source_id = a1.source_id
          WHERE a1.source_id = ? AND a1.alias = ? AND a2.alias LIKE '%@s.whatsapp.net' LIMIT 1
        `).get([sourceId, jid]).catch(() => null);
        pn = alias?.alias || null;
      }
      if (!pn) continue;
      const pnConv = await this.storage.getConversationByProviderId(sourceId, this.storage._stripWaDevice?.(pn) || pn.replace(/:\d+@/, "@"));
      if (pnConv && pnConv.id !== conv.id) {
        const r = await this.storage.mergeConversations(pnConv.id, conv.id).catch(e => ({ error: e.message }));
        this.log.info(`WA mergeDuplicateLid: ${jid} -> ${pn} (merge into ${pnConv.id}) ${JSON.stringify(r)}`);
        merged++;
      } else if (!pnConv) {
        await this.storage.updateConversation(conv.id, { providerConversationId: pn.replace(/:\d+@/, "@") }).catch(() => {});
        this.log.info(`WA mergeDuplicateLid: ${jid} -> re-keyed to ${pn} (no PN conv existed)`);
        merged++;
      }
    }
    if (merged > 0) this.appServer?.io?.emit("chat-conversations-refresh", { accountId: source.accountId });
    this.log.info(`WA mergeDuplicateLid: done sourceId=${sourceId} merged=${merged}`);
    return { merged };
  }

  /** Coalesces a burst of contacts-changed events (a sync emits many) into one title refresh. */
  scheduleContactTitleRefresh(delayMs = 1500) {
    clearTimeout(this._contactTitleTimer);
    this._contactTitleTimer = setTimeout(() => {
      this.refreshContactTitles().catch((error) => this.log.warn(`Chat title refresh from contacts failed: ${error.message}`));
    }, delayMs);
    this._contactTitleTimer?.unref?.();
  }

  /**
   * Direct WhatsApp chats take their linked contact's name (the same precedence as an incoming chat event:
   * a local contact name beats every WhatsApp name). Before, a stored title only changed at that chat's next
   * provider event, so a contact named or renamed here kept showing the WhatsApp name.
   */
  async refreshContactTitles() {
    const sources = (await this.storage.getSources()).filter(s => s.providerType === "whatsapp");
    let updated = 0;
    for (const source of sources) {
      const [active, archived] = await Promise.all([
        this.storage.getConversations({ sourceId: source.id, limit: 5000, isArchived: false, includeEmpty: true }),
        this.storage.getConversations({ sourceId: source.id, limit: 5000, isArchived: true, includeEmpty: true })
      ]);
      for (const conv of [...active, ...archived]) {
        if (conv.kind === "group" || !conv.providerConversationId) continue;
        const phone = extractWhatsAppJidInfo(conv.providerConversationId).phoneNormalized;
        const { contactId, name } = await this._linkedContactName(conv.contactId, phone);
        if (!name || name === conv.title || isPlaceholderTitle(name)) continue;
        const changes = { title: name, ...(contactId && !conv.contactId ? { contactId } : {}) };
        const saved = await this.storage.updateConversation(conv.id, changes).catch(() => null);
        if (saved) { updated++; this.appServer?.io?.emit("chat-conversation-updated", saved); }
      }
    }
    return { updated };
  }

  async repairConversationMetadata(sourceId) {
    const sources = await this.storage.getSources();
    const source = sources.find(s => s.id === sourceId);
    if (source?.providerType !== "whatsapp") return { repaired: 0 };
    const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
    if (!bridgeManager) return { repaired: 0 };

    await this.mergeDuplicateLidConversations(sourceId).catch(() => {});

    const chats = await bridgeManager.getChats(source.accountId).catch(() => []);
    const chatByJid = new Map(chats.map(c => [c.id, c]));

    // getConversations' filter has no "ignore archived entirely" option
    // (omitting isArchived defaults to excluding archived) -- repair must
    // cover archived conversations too, so both are fetched explicitly.
    const [active, archived] = await Promise.all([
      this.storage.getConversations({ sourceId, limit: 5000, isArchived: false, includeEmpty: true }),
      this.storage.getConversations({ sourceId, limit: 5000, isArchived: true, includeEmpty: true })
    ]);
    const conversations = [...active, ...archived];
    let repaired = 0;
    for (const conv of conversations) {
      const chat = chatByJid.get(conv.providerConversationId);
      const updates = {};

      const realMax = await this.storage.sqliteDb.prepare(
        "SELECT MAX(sent_at) AS m FROM messages WHERE conversation_id = ?"
      ).get([conv.id]);
      if (realMax?.m) {
        updates.lastActivityAt = realMax.m;
      } else if (chat?.timestamp) {
        updates.lastActivityAt = chat.timestamp;
      }

      // Confirmed live 2026-08-27: a name resolved via
      // _resolveNamesFromCachedMessages (bridge-server.js's getChats()) is
      // NOT durable -- it lives entirely in the bridge's in-memory
      // _rawMessagesCache, wiped by any reconnect/requestFullResync. Once
      // that happens the conversation's title degrades from a real name
      // back to the "WhatsApp Business Account" honest fallback, and this
      // guard previously only recognized a "+digits" placeholder as
      // replaceable, so it could never repair that regression -- widened
      // to also treat the exact fallback string as replaceable.
      const isGroup = conv.kind === "group";
      const { name: localContactName } = isGroup ? { name: null }
        : await this._linkedContactName(conv.contactId, extractWhatsAppJidInfo(conv.providerConversationId).phoneNormalized);
      const newTitle = this._resolveTitle(conv.title, {
        localContactName,
        jid: conv.providerConversationId,
        isGroup,
        name: chat?.name,
        waContactName: chat?.waContactName,
        verifiedBizName: chat?.verifiedBizName,
        pushName: chat?.pushName,
        groupSubject: chat?.groupSubject
      });
      if (newTitle) updates.title = newTitle;
      if (chat && chat.isPinned && !conv.isPinned) { updates.isPinned = true; updates.pinnedRank = chat.pinnedRank || Date.now(); }

      if (Object.keys(updates).length > 0) {
        await this.storage.updateConversation(conv.id, updates).catch(() => {});
        repaired++;
      }
    }
    this.appServer?.io?.emit("chat-conversations-refresh", { accountId: source.accountId });
    return { repaired, total: conversations.length };
  }

  // See requestOlderHistory's own comment (bridge-server.js) -- confirmed
  // live 2026-08-27 by the user comparing directly against real WhatsApp
  // Web (same account, side by side): full history genuinely exists on
  // WhatsApp's servers and IS fetchable; our own "load older" only ever
  // checked local SQLite and never actually asked WhatsApp for more, which
  // is the real gap this closes.
  async requestOlderHistory(conversationId, oldestProviderMessageId, oldestSentAt) {
    if (!conversationId || !oldestProviderMessageId) return { requested: false };
    try {
      const conv = await this.storage.getConversation(conversationId);
      if (!conv?.sourceId) return { requested: false };
      const sources = await this.storage.getSources();
      const source = sources.find(s => s.id === conv.sourceId);
      if (source?.providerType !== "whatsapp") return { requested: false };
      const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
      if (!bridgeManager) return { requested: false };
      // WhatsApp/Baileys message timestamps are UNIX seconds (see
      // processIncomingMessage's own `new Date(Number(msg.messageTimestamp)
      // * 1000)`), not milliseconds -- oldestSentAt here is our own ISO
      // string, so this converts to that same seconds convention.
      const oldestTimestampSecs = oldestSentAt ? Math.floor(new Date(oldestSentAt).getTime() / 1000) : Math.floor(Date.now() / 1000);
      return await bridgeManager.requestOlderHistory(source.accountId, {
        providerMessageId: oldestProviderMessageId,
        oldestTimestampSecs
      });
    } catch {
      return { requested: false };
    }
  }

  async requestConversationBackfill(conversationId) {
    if (!conversationId) return { moved: 0 };
    try {
      const conv = await this.storage.getConversation(conversationId);
      if (!conv?.sourceId || !conv.providerConversationId) return { moved: 0 };
      const sources = await this.storage.getSources();
      const source = sources.find(s => s.id === conv.sourceId);
      if (source?.providerType !== "whatsapp") return { moved: 0 };
      const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
      if (!bridgeManager) return { moved: 0 };
      const result = await bridgeManager.prioritizeConversationResend(source.accountId, conv.providerConversationId);
      // prioritizeConversation only reorders EXISTING message stubs -- a
      // thread with zero local messages (never got a single stub during
      // history sync, e.g. dormant business accounts) has nothing to
      // reorder and "moved: 0" here really means "nothing to pull locally".
      // Confirmed live 2026-08-27 ("we must pull the message when its
      // empty"): the only lever that can produce content for these is a
      // fresh account-wide history-sync notification (see
      // requestFreshHistorySync's own comment for why that's safe), so
      // fire it here too -- throttled per-source, so opening several empty
      // threads in a row triggers at most one reconnect.
      return result;
    } catch {
      return { moved: 0 };
    }
  }

  async getMessages(conversationId, options = {}) {
    // Pure local read. Message content is delivered by the provider event
    // pipeline; media is fetched lazily/on-demand (requestMessageMedia),
    // never eagerly on every timeline open.
    return this.storage.getMessages(conversationId, options);
  }

  // Explicit on-demand media fetch for one message (UI clicked an attachment
  // that is still metadata_only).
  async requestMessageMedia(messageId) {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) throw new Error("Message not found");
    const conv = await this.storage.getConversation(msg.conversationId);
    const source = (await this.storage.getSources()).find(s => s.id === conv?.sourceId);
    if (source?.providerType !== "whatsapp" || !msg.providerMessageId) return { fetched: false };
    const missing = msg.parts?.find(p => ["image", "video", "audio", "voice", "sticker", "document"].includes(p.kind) && !p.blobId);
    if (!missing) return { fetched: false, reason: "no missing media part" };
    const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
    try {
      const media = await bridgeManager.downloadMessageMedia(source.accountId, { providerMessageId: msg.providerMessageId });
      const stored = await this.blobStore.storeBlob(media.filePath, { mimeType: media.mimeType, originalFilename: media.fileName });
      await this.storage.upsertBlob(stored);
      await this.storage.attachBlobToMessagePart(missing.id, stored.id, { ...(missing.metadata || {}), fileName: media.fileName, mimetype: media.mimeType, fileSize: media.size });
      await this.storage.updateMessagePartMediaState(missing.id, { mediaState: "available" }).catch(() => {});
      const updated = await this.storage.getMessage(messageId);
      this.appServer?.io?.emit("chat-message-updated", updated);
      return { fetched: true };
    } catch (err) {
      const code = err?.output?.statusCode ?? err?.status ?? 500;
      await this.storage.updateMessagePartMediaState(missing.id, {
        mediaState: (code === 410 || code === 404) ? "expired" : "retry_wait",
        errorCode: String(code)
      }).catch(() => {});
      return { fetched: false, error: err.message };
    }
  }

  async getMessage(id) {
    return this.storage.getMessage(id);
  }

  // One-time proactive avatar backfill: enqueue an avatar fetch for every
  // conversation that still has none. The bridge's avatar queue is the rate
  // limiter (bounded concurrency, sleeps when empty) -- this is NOT a timer.
  async refreshMissingAvatars(sourceId) {
    const source = (await this.storage.getSources()).find(s => s.id === sourceId);
    if (source?.providerType !== "whatsapp") return { queued: 0 };
    const bm = await this.appServer?.getService?.("WhatsAppBridgeManager");
    if (!bm?.requestAvatar) return { queued: 0 };
    const [a, b] = await Promise.all([
      this.storage.getConversations({ sourceId, limit: 10000, isArchived: false, includeEmpty: true }),
      this.storage.getConversations({ sourceId, limit: 10000, isArchived: true, includeEmpty: true })
    ]);
    // Bounded, and staggered so we don't flood the bridge socket with a
    // thousand RPC writes at once. Prioritise conversations that have real
    // message activity.
    const targets = [...a, ...b]
      .filter(c => !c.avatarBlobId && c.providerConversationId && !c.providerConversationId.startsWith("merged:"))
      .sort((x, y) => new Date(y.lastActivityAt || 0) - new Date(x.lastActivityAt || 0))
      .slice(0, 150);
    let queued = 0;
    for (const c of targets) {
      const jid = c.providerConversationId;
      setTimeout(() => bm.requestAvatar(source.accountId, { jid }).catch(() => {}), queued * 300);
      queued++;
    }
    return { queued };
  }

  // On-demand name resolution for a conversation still showing a placeholder
  // title (e.g. a WhatsApp Business with no verifiedBizName in its messages).
  // Called when the conversation is opened -- one bounded provider query.
  async resolveConversationName(conversationId) {
    const conv = await this.storage.getConversation(conversationId);
    if (!conv || !conv.providerConversationId) return { resolved: false };
    if (!isPlaceholderTitle(conv.title)) return { resolved: false, title: conv.title };
    const source = (await this.storage.getSources()).find(s => s.id === conv.sourceId);
    if (source?.providerType !== "whatsapp") return { resolved: false };
    // Try a linked local contact first (free), then ask the provider.
    const jidInfo = extractWhatsAppJidInfo(conv.providerConversationId);
    const { name: localName } = await this._linkedContactName(conv.contactId, conv.kind === "group" ? null : jidInfo.phoneNormalized);
    let name = localName || null;
    if (!name) {
      const bm = await this.appServer?.getService?.("WhatsAppBridgeManager");
      const r = await bm?.resolveDisplayName?.(source.accountId, { jid: conv.providerConversationId });
      name = r?.name || null;
    }
    if (name && name !== conv.title && !isPlaceholderTitle(name)) {
      const updated = await this.storage.updateConversation(conversationId, { title: name });
      this.appServer?.io?.emit("chat-conversation-updated", updated);
      return { resolved: true, title: name };
    }
    return { resolved: false };
  }

  async requestConversationAvatar(conversationId) {
    const conv = await this.storage.getConversation(conversationId);
    if (!conv?.providerConversationId) return { queued: false };
    const source = (await this.storage.getSources()).find(s => s.id === conv.sourceId);
    if (source?.providerType !== "whatsapp") return { queued: false };
    const bm = await this.appServer?.getService?.("WhatsAppBridgeManager");
    return (await bm?.requestAvatar?.(source.accountId, { jid: conv.providerConversationId })) || { queued: false };
  }

  async sendMessage(payload) {
    const { conversationId, text, media = [], replyToId = null, threadRootMessageId = null } = payload;
    let conv = await this.storage.getConversation(conversationId);
    if (!conv) {
      const allConvs = await this.storage.getConversations();
      conv = allConvs.find(c => c.providerConversationId === conversationId || c.id === conversationId);
    }
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);

    const messageId = crypto.randomUUID();
    const now = new Date().toISOString();

    // Construct message parts
    const parts = [];
    const providerMedia = [];
    if (text) {
      parts.push({
        id: crypto.randomUUID(),
        kind: "text",
        textContent: text
      });
    }

    if (Array.isArray(media)) {
      for (const m of media) {
        // Every channel gets a path in our own store, never the caller's: a named file is read once, here, whatever else is given.
        let blobId = m.filePath ? null : m.blobId;
        let providerFilePath = null;
        if (m.filePath) {
          const stored = await this.keepFile(m);
          blobId = stored.id;
          providerFilePath = stored.storagePath;
        } else if (!blobId && (m.buffer || m.dataUrl)) {
          const buffer = m.buffer || Buffer.from(String(m.dataUrl).split(",", 2)[1] || "", "base64");
          if (buffer.length > 32 * 1024 * 1024) throw new Error("Attachment exceeds the 32 MB Unified Chat limit");
          const stored = await this.blobStore.storeBlob(buffer, {
            mimeType: m.mimeType,
            originalFilename: m.filename,
            width: m.width,
            height: m.height
          });
          blobId = stored.id;
          providerFilePath = stored.storagePath;
          await this.storage.upsertBlob(stored);
        }

        if (blobId && !providerFilePath) providerFilePath = (await this.storage.getBlob(blobId))?.storagePath || null;
        providerMedia.push({ ...m, ...(m.filePath ? { filename: m.filename || path.basename(m.filePath) } : {}), path: undefined, blobId, filePath: providerFilePath });

        parts.push({
          id: crypto.randomUUID(),
          kind: m.kind || "file",
          blobId,
          textContent: m.caption || null,
          metadata: {
            mimeType: m.mimeType,
            filename: m.filename,
            size: m.size,
            width: m.width,
            height: m.height,
            durationMs: m.durationMs
          }
        });
      }
    }

    // Allocate canonical provider message ID via bridge manager if available
    let providerSendId = null;
    if (conv.sourceId?.startsWith("wa_") || conv.sourceId?.includes("whatsapp")) {
      const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
      const sources = await this.storage.getSources();
      const source = sources.find(s => s.id === conv.sourceId);
      if (bridgeManager && source?.accountId) {
        providerSendId = await bridgeManager.allocateMessageId(source.accountId).catch(() => null);
      }
    }
    if (!providerSendId) {
      providerSendId = `msg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    }

    // 1. Optimistically commit to local SQLite
    const canonicalMsg = await this.storage.saveMessage({
      id: messageId,
      conversationId: conv.id,
      providerMessageId: providerSendId,
      isFromSelf: true,
      senderIdentityId: "me",
      senderName: "Me",
      replyToMessageId: replyToId,
      threadRootMessageId: threadRootMessageId,
      localState: "sending",
      sentAt: now,
      receivedAt: now
    }, parts);

    // Durable Outbox Entry
    await this.storage.enqueueOutbox({
      conversationId: conv.id,
      sourceId: conv.sourceId,
      messageId,
      providerSendId,
      payload: {
        text,
        media: providerMedia,
        replyToId,
        threadRootMessageId,
        providerSendId
      },
      idempotencyKey: messageId
    }).catch(() => {});

    // Clear draft if text matched
    await this.storage.saveDraft(conv.id, "", null, []);

    // 2. Broadcast live event to UI instantly
    this.appServer?.io?.emit("chat-message-added", canonicalMsg);

    // 3. Enqueue mutation in serial lane
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conv.id, "send", {
        text,
        media: providerMedia,
        replyToId,
        threadRootMessageId,
        providerSendId
      }, messageId);
    }

    return canonicalMsg;
  }

  async editMessage(messageId, newText) {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) throw new Error("Message not found");

    // Only the text changes; photos, videos and files stay (Chat usage.md, Behaviour > Deletes and edits made
    // elsewhere: "Editing your own message in Chat"). saveMessage() would replace every part with the text alone.
    const updated = await this.storage.replaceMessageText(messageId, newText);

    this.appServer?.io?.emit("chat-message-updated", updated);

    if (this.mutationEngine) {
      this.mutationEngine.enqueueMutation(msg.conversationId, "edit", { messageId, newText }).catch(() => {});
    }
    return updated;
  }

  async deleteMessage(messageId) {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) throw new Error("Message not found");

    const updated = await this.storage.updateMessage(messageId, {
      deletedAt: new Date().toISOString(),
      localState: "received"
    });

    this.appServer?.io?.emit("chat-message-updated", updated);

    if (this.mutationEngine) {
      this.mutationEngine.enqueueMutation(msg.conversationId, "delete", { messageId }).catch(() => {});
    }
    return updated;
  }

  // --- REACTIONS ---

  async addReaction(messageId, reactionText, identityId = "me") {
    await this.storage.addReaction({
      messageId,
      identityId,
      reaction: reactionText
    });

    this.appServer?.io?.emit("chat-reaction-added", { messageId, reactionText, identityId });

    const msg = await this.storage.getMessage(messageId);
    if (msg && this.mutationEngine) {
      this.mutationEngine.enqueueMutation(msg.conversationId, "react", { messageId, reactionText }).catch(() => {});
    }
  }

  async removeReaction(messageId, reactionText, identityId = "me") {
    await this.storage.removeReaction(messageId, identityId, reactionText);
    this.appServer?.io?.emit("chat-reaction-removed", { messageId, reactionText, identityId });

    const msg = await this.storage.getMessage(messageId);
    if (msg && this.mutationEngine) {
      this.mutationEngine.enqueueMutation(msg.conversationId, "unreact", { messageId, reactionText }).catch(() => {});
    }
  }

  // --- DRAFTS ---

  async getDraft(conversationId) {
    return this.storage.getDraft(conversationId);
  }

  async saveDraft(conversationId, text, replyToMessageId = null, attachments = []) {
    // What an app names is kept as it is now: the person may send the draft much later.
    const kept = !forAnApp() ? attachments : await Promise.all((attachments || []).map(async (item) => {
      const filePath = item?.filePath || item?.path;
      if (!filePath) return item;
      const stored = await this.keepFile({ ...item, filePath });
      return { ...item, path: undefined, filename: item.filename || path.basename(filePath), blobId: stored.id, filePath: stored.storagePath };
    }));
    return this.storage.saveDraft(conversationId, text, replyToMessageId, kept);
  }

  /** Reads the file that an attachment names, once, and keeps a copy in our own store: what is sent later is this copy. */
  async keepFile({ filePath, mimeType, filename }) {
    const buffer = await usingPlaces(async (places) => (await places.file(filePath)).handle.readFile()).catch((error) => {
      throw Object.assign(new Error("The attached file could not be read"), { code: error.code || "ATTACHMENT_UNREADABLE" });
    });
    const stored = await this.blobStore.storeBlob(buffer, { mimeType, originalFilename: filename || path.basename(filePath) });
    await this.storage.upsertBlob(stored);
    return stored;
  }

  // --- SEARCH ---

  async searchChat(query, limit = 25) {
    // Merges message-content hits (FTS) with conversation-title hits (see
    // searchConversationsByTitle's own comment) -- a conversation whose
    // name matches wins even with zero synced message content, and a
    // conversation that appears in BOTH keeps its (richer) message hit
    // rather than being duplicated.
    const [messageHits, titleHits] = await Promise.all([
      this.storage.searchMessages(query, limit),
      this.storage.searchConversationsByTitle(query, limit)
    ]);
    const seenConversationIds = new Set(messageHits.map(h => h.conversationId));
    const merged = [...messageHits, ...titleHits.filter(h => !seenConversationIds.has(h.conversationId))];
    merged.sort((a, b) => new Date(b.sentAt || 0) - new Date(a.sentAt || 0));
    return merged.slice(0, limit);
  }

  // --- INGESTION FROM PROVIDERS ---

  async _resolveDirectContact(data, providerConvId) {
    if (!providerConvId || providerConvId.includes("@g.us") || providerConvId.includes("@lid")) return null;
    const raw = data.senderPhone || data.phone || data.senderEmail || providerConvId.split("@")[0];
    if (!raw) return null;
    try {
      const contactsService = await this.appServer?.getService?.("UnifiedContactsService");
      if (!contactsService) return null;
      const found = await contactsService.searchContacts({ query: raw, limit: 10 });
      const digits = String(raw).replace(/[^0-9]/g, "");
      const email = String(raw).trim().toLowerCase();
      const exact = found.find(contact =>
        (digits && contact.phones?.some(phone => String(phone.valueNormalized || phone.value || "").replace(/[^0-9]/g, "") === digits)) ||
        (email.includes("@") && contact.emails?.some(item => String(item.value || item.address || "").trim().toLowerCase() === email))
      );
      return exact?.id || null;
    } catch {
      return null;
    }
  }

  // Resolve the linked Unified Contact for a WhatsApp person, using the phone
  // number (works for @lid too once we have the phone via the bridge).
  async _linkedContactName(contactId, phone) {
    if (contactId) {
      try {
        const cs = await this.appServer?.getService?.("UnifiedContactsService");
        const name = contactDisplayName(await cs?.getContact(contactId));
        if (name) return { contactId, name };
      } catch {}
    }
    if (phone) {
      const id = await this._resolveDirectContact({ phone }, `${String(phone).replace(/[^0-9]/g, "")}@s.whatsapp.net`);
      if (id) {
        try {
          const cs = await this.appServer?.getService?.("UnifiedContactsService");
          const name = contactDisplayName(await cs?.getContact(id));
          if (name) return { contactId: id, name };
        } catch {}
      }
    }
    return { contactId: contactId || null, name: null };
  }

  async _upsertSenderIdentity(sourceId, rawMessage) {
    const primary = rawMessage.senderId || rawMessage.senderIdentityId;
    if (!primary) return null;
    const aliases = [primary];
    if (rawMessage.senderIdAlt && !aliases.includes(rawMessage.senderIdAlt)) aliases.push(rawMessage.senderIdAlt);
    if (!rawMessage.isGroup && rawMessage.providerConversationIdAlt) aliases.push(rawMessage.providerConversationIdAlt);
    try {
      return await this.storage.upsertIdentity(sourceId, {
        providerIdentityId: primary,
        aliases,
        displayName: rawMessage.waContactName || rawMessage.pushName || rawMessage.senderName || null,
        phone: rawMessage.senderPhone || null,
        isSelf: Boolean(rawMessage.isFromSelf),
        providerUpdatedAt: rawMessage.timestamp || new Date().toISOString()
      });
    } catch {
      return null;
    }
  }

  // Decide the display title from all currently-known sources, by precedence.
  // Returns null when nothing beats the existing (non-placeholder) title.
  _resolveTitle(existingTitle, sources) {
    const resolved = resolveWhatsAppDisplayName(sources);
    if (!resolved || resolved === "WhatsApp Contact") {
      return isPlaceholderTitle(existingTitle) ? (resolved || null) : null;
    }
    if (existingTitle === resolved) return null;
    // A real resolved name always beats a placeholder. A better real source
    // (local contact / verified biz) beats an existing real name too.
    if (isPlaceholderTitle(existingTitle)) return resolved;
    if (sources.localContactName || sources.verifiedBizName) return resolved;
    return null;
  }

  async ensureExternalConversation(sourceId, data) {
    const providerConvId = data.providerConversationId || data.conversationId || data.id;
    if (!providerConvId) return null;

    let conv = await this.storage.getConversationByProviderId(sourceId, providerConvId);
    const jidInfo = extractWhatsAppJidInfo(providerConvId);
    const isGroup = Boolean(jidInfo.isGroup || data.isGroup);

    const phone = data.phone || data.senderPhone || jidInfo.phoneNormalized || null;
    const { contactId, name: localContactName } = await this._linkedContactName(conv?.contactId, isGroup ? null : phone);

    const titleSources = {
      localContactName,
      verifiedBizName: data.verifiedBizName || data.verifiedName,
      waContactName: data.waContactName,
      pushName: data.pushName || data.notify || data.senderName,
      name: data.name || data.title,
      phone,
      jid: providerConvId,
      isGroup,
      groupSubject: data.groupSubject || data.subject || data.name || data.title
    };

    if (!conv) {
      conv = await this.storage.upsertConversation({
        sourceId,
        providerConversationId: providerConvId,
        kind: isGroup ? "group" : "direct",
        title: resolveWhatsAppDisplayName(titleSources),
        avatarBlobId: data.photoUrl || data.avatarUrl || null,
        contactId,
        isArchived: Boolean(data.isArchived),
        isPinned: Boolean(data.isPinned),
        pinnedRank: data.pinnedRank || (data.isPinned ? Date.now() : 0),
        isMuted: Boolean(data.isMuted),
        isBlocked: Boolean(data.isBlocked),
        unreadCount: data.unreadCount || 0,
        lastMessagePreview: data.lastMessagePreview || null,
        lastMessageTimestamp: data.timestamp || null,
        securityMode: "provider_e2ee"
      });
      if (conv) this.appServer?.io?.emit("chat-conversation-created", conv);
      return conv;
    }

    const updates = {};
    if (data.isArchived !== undefined) updates.isArchived = Boolean(data.isArchived);
    if (data.isPinned !== undefined) {
      updates.isPinned = Boolean(data.isPinned);
      updates.pinnedRank = data.pinnedRank || (data.isPinned ? (conv.pinnedRank || Date.now()) : 0);
    } else if (data.pinnedRank !== undefined) {
      updates.pinnedRank = data.pinnedRank;
    }
    if (data.isMuted !== undefined) updates.isMuted = Boolean(data.isMuted);
    if (data.muteUntil !== undefined) updates.muteUntil = data.muteUntil;
    if (data.isBlocked !== undefined) updates.isBlocked = Boolean(data.isBlocked);
    if (data.unreadCount !== undefined && data.unreadCount !== null) {
      updates.unreadCount = Math.max(0, Number(data.unreadCount) || 0);
    }
    if (data.lastMessagePreview !== undefined) updates.lastMessagePreview = data.lastMessagePreview;
    if (data.photoUrl || data.avatarUrl) updates.avatarBlobId = data.photoUrl || data.avatarUrl;
    if (contactId && !conv.contactId) updates.contactId = contactId;

    const newTitle = this._resolveTitle(conv.title, titleSources);
    if (newTitle) updates.title = newTitle;

    if (Object.keys(updates).length > 0) {
      conv = await this.storage.updateConversation(conv.id, updates).catch(() => conv);
      this.appServer?.io?.emit("chat-conversation-updated", conv);
    }
    return conv;
  }

  async ingestRawChat(sourceId, rawMessage) {
    const providerConvId = rawMessage.providerConversationId || rawMessage.conversationId || "unknown";
    const providerMsgId = rawMessage.providerMessageId || rawMessage.id || crypto.randomUUID();
    const key = `${sourceId}:${providerConvId}:${providerMsgId}`;
    const previous = this._ingestLocks.get(key) || Promise.resolve();
    const task = previous.then(() => this._ingestRawChat(sourceId, rawMessage));
    this._ingestLocks.set(key, task);
    try {
      return await task;
    } finally {
      if (this._ingestLocks.get(key) === task) this._ingestLocks.delete(key);
    }
  }

  async _ingestRawChat(sourceId, rawMessage) {
    const providerConvId = rawMessage.providerConversationId || rawMessage.conversationId;
    if (!providerConvId || typeof providerConvId !== "string") {
      this.log.warn(`Skipping message with no conversation id (source ${sourceId}, msg ${rawMessage.providerMessageId || rawMessage.id || "?"})`);
      return null;
    }
    const isGroup = providerConvId.includes("@g.us") || Boolean(rawMessage.isGroup) || (Boolean(rawMessage.conversationTitle) && rawMessage.conversationTitle !== rawMessage.senderName);
    const jidInfo = extractWhatsAppJidInfo(providerConvId);
    const phone = rawMessage.senderPhone || rawMessage.phone || jidInfo.phoneNormalized || null;

    let conv = await this.storage.getConversationByProviderId(sourceId, providerConvId);
    const { contactId, name: localContactName } = await this._linkedContactName(conv?.contactId, isGroup ? null : phone);

    const titleSources = {
      jid: providerConvId,
      isGroup,
      localContactName,
      verifiedBizName: rawMessage.verifiedBizName || null,
      waContactName: rawMessage.waContactName || null,
      pushName: rawMessage.pushName || rawMessage.senderName || null,
      groupSubject: rawMessage.waChatName || rawMessage.conversationTitle || null,
      name: rawMessage.conversationTitle || (isGroup ? (rawMessage.waChatName || rawMessage.conversationTitle) : null),
      phone
    };

    if (!conv) {
      conv = await this.storage.upsertConversation({
        sourceId,
        providerConversationId: providerConvId,
        kind: isGroup ? "group" : "direct",
        title: resolveWhatsAppDisplayName(titleSources),
        contactId,
        securityMode: rawMessage.securityMode || "provider_e2ee"
      });
      if (!conv) {
        this.log.warn(`upsertConversation returned null for ${sourceId}:${providerConvId}; dropping message`);
        return null;
      }
      this.appServer?.io?.emit("chat-conversation-created", conv);
    } else {
      // Enrichment ALWAYS runs -- even for a message we'll dedup below --
      // because a later chunk often carries better name/identity metadata
      // for a message we already stored.
      const updates = {};
      const newTitle = this._resolveTitle(conv.title, titleSources);
      if (newTitle) updates.title = newTitle;
      if (contactId && !conv.contactId) updates.contactId = contactId;
      if (Object.keys(updates).length > 0) {
        conv = await this.storage.updateConversation(conv.id, updates).catch(() => conv);
        this.appServer?.io?.emit("chat-conversation-updated", conv);
      }
    }

    // Learn the sender identity + aliases regardless of dedup.
    await this._upsertSenderIdentity(sourceId, rawMessage).catch(() => {});

    const providerMsgId = rawMessage.providerMessageId || rawMessage.id;
    if (providerMsgId) {
      const existing = await this.storage.getMessageByProviderId(conv.id, providerMsgId);
      if (existing) {
        // Enrich an already-stored message: attach a thumbnail we didn't have
        // before (e.g. a replay after the thumbnail-first change shipped).
        if (rawMessage.thumbnailPath) {
          const mediaPart = (existing.parts || []).find(p =>
            MEDIA_KINDS.has(p.kind) && !p.blobId && !p.metadata?.thumbnailBlobId);
          if (mediaPart) {
            try {
              const t = await this.blobStore.storeBlob(rawMessage.thumbnailPath, { mimeType: "image/jpeg", originalFilename: "thumb.jpg" });
              await this.storage.upsertBlob(t);
              await this.storage.setMessagePartMetadata(mediaPart.id, { ...(mediaPart.metadata || {}), thumbnailBlobId: t.id });
              const updated = await this.storage.getMessage(existing.id);
              if (!rawMessage.isHistory) this.appServer?.io?.emit("chat-message-updated", updated);
            } catch {}
          }
        }
        // Self-echo reconciliation: update optimistic message rather than duplicating
        if (existing.isFromSelf || rawMessage.isFromSelf) {
          const updatedState = rawMessage.status === "read" ? "read" : (rawMessage.status === "delivered" ? "delivered" : "sent");
          const updated = await this.storage.updateMessage(existing.id, {
            localState: updatedState,
            sentAt: rawMessage.timestamp || existing.sentAt,
            providerTimestamp: rawMessage.timestamp || existing.providerTimestamp
          });
          this.appServer?.io?.emit("chat-message-updated", updated);
          return updated;
        }
        return existing;
      }
    }

    const messageId = crypto.randomUUID();
    const parts = [];
    if (rawMessage.text) {
      parts.push({
        id: crypto.randomUUID(),
        kind: "text",
        textContent: rawMessage.text
      });
    }

    // Location / contact-card parts (these have no mediaType/mediaPath but
    // still carry structured content that must survive ingestion).
    if (rawMessage.location && rawMessage.mediaType !== "image") {
      parts.push({
        id: crypto.randomUUID(),
        kind: "location",
        textContent: rawMessage.location.name || rawMessage.location.address || null,
        mediaState: "available",
        metadata: {
          degreesLatitude: rawMessage.location.latitude,
          degreesLongitude: rawMessage.location.longitude,
          name: rawMessage.location.name || null,
          address: rawMessage.location.address || null,
          isLive: Boolean(rawMessage.location.isLive)
        }
      });
    }
    if (rawMessage.contactCard && !rawMessage.mediaType) {
      parts.push({
        id: crypto.randomUUID(),
        kind: "contact",
        textContent: rawMessage.contactCard.displayName || null,
        mediaState: "available",
        metadata: {
          displayName: rawMessage.contactCard.displayName || null,
          vcard: rawMessage.contactCard.vcard || null,
          contacts: rawMessage.contactCard.contacts || null
        }
      });
    }

    if ((rawMessage.mediaType && rawMessage.mediaType !== "location" && rawMessage.mediaType !== "contact") || rawMessage.mediaPath || rawMessage.thumbnailPath) {
      const fileName = rawMessage.fileName || (rawMessage.mediaPath ? rawMessage.mediaPath.split("/").pop() : "attachment");
      let blobId = null;
      let thumbnailBlobId = null;
      let mediaState = "metadata_only";
      if (rawMessage.mediaPath) {
        try {
          const stored = await this.blobStore.storeBlob(rawMessage.mediaPath, {
            mimeType: rawMessage.mimetype,
            originalFilename: fileName,
            durationMs: rawMessage.duration ? Number(rawMessage.duration) * 1000 : null
          });
          await this.storage.upsertBlob(stored);
          blobId = stored.id;
          mediaState = "available";
        } catch (err) {
          this.log.warn(`Media import failed for ${rawMessage.id || "unknown"}: ${err.message}`);
        }
      }
      // Inline thumbnail (history metadata-first): stored separately so the
      // timeline can show a preview while the full media stays on-demand.
      if (!blobId && rawMessage.thumbnailPath) {
        try {
          const t = await this.blobStore.storeBlob(rawMessage.thumbnailPath, { mimeType: "image/jpeg", originalFilename: "thumb.jpg" });
          await this.storage.upsertBlob(t);
          thumbnailBlobId = t.id;
        } catch {}
      }
      parts.push({
        id: crypto.randomUUID(),
        kind: rawMessage.mediaType || "file",
        blobId,
        textContent: rawMessage.text || null,
        mediaState,
        metadata: {
          mediaPath: rawMessage.mediaPath,
          thumbnailBlobId,
          fileName,
          mimetype: rawMessage.mimetype,
          fileSize: rawMessage.fileSize,
          duration: rawMessage.duration,
          width: rawMessage.width,
          height: rawMessage.height,
          ptt: rawMessage.isPtt,
          waveform: rawMessage.waveform,
          isUnsupported: Boolean(rawMessage.isUnsupported)
        }
      });
    }

    if (Array.isArray(rawMessage.attachments)) {
      for (const att of rawMessage.attachments) {
        let blobId = null;
        let mediaState = "metadata_only";
        if (att.buffer) {
          const stored = await this.blobStore.storeBlob(att.buffer, {
            mimeType: att.mimeType,
            originalFilename: att.filename,
            width: att.width,
            height: att.height
          });
          blobId = stored.id;
          mediaState = "available";
          await this.storage.upsertBlob(stored);
        }

        parts.push({
          id: crypto.randomUUID(),
          kind: att.kind || "file",
          blobId,
          textContent: att.caption || null,
          mediaState,
          metadata: att
        });
      }
    }

    // No silent drops (spec §30): a message with a valid provider id but no
    // renderable content becomes an explicit unsupported record, never a
    // vanished message.
    if (parts.length === 0) {
      const provId = rawMessage.providerMessageId || rawMessage.id;
      if (!provId) return null;
      parts.push({
        id: crypto.randomUUID(),
        kind: "unsupported",
        textContent: rawMessage.isUnsupported ? "Unsupported WhatsApp message" : "Unsupported WhatsApp message",
        mediaState: "unsupported",
        metadata: { isUnsupported: true }
      });
    }

    const canonicalIdentityId = (await this._upsertSenderIdentity(sourceId, rawMessage))?.id
      || rawMessage.senderIdentityId || rawMessage.senderId || null;

    // Confirmed live 2026-08-27: rawMessage.quotedMessageId was extracted by
    // the bridge (m.extendedTextMessage?.contextInfo?.stanzaId) but never
    // reached saveMessage at all -- every incoming reply/quote silently
    // rendered as an ordinary standalone message, no "replying to" context.
    // quotedMessageId is the PROVIDER's message id (a WhatsApp stanzaId),
    // not our own internal row id, so it needs the same
    // getMessageByProviderId lookup _ingestRawChat already does above for
    // dedup -- resolves to null (not an error) if the quoted message
    // hasn't been synced into this conversation yet, same as WhatsApp Web
    // itself showing "message unavailable" for a quote outside the synced
    // window.
    let replyToMessageId = null;
    if (rawMessage.quotedMessageId) {
      const quoted = await this.storage.getMessageByProviderId(conv.id, rawMessage.quotedMessageId);
      replyToMessageId = quoted?.id || null;
    }

    const saved = await this.storage.saveMessage({
      id: messageId,
      conversationId: conv.id,
      providerMessageId: rawMessage.providerMessageId || rawMessage.id,
      senderIdentityId: canonicalIdentityId,
      senderName: rawMessage.isFromSelf
        ? "Me"
        : (rawMessage.waContactName || rawMessage.senderName || rawMessage.pushName || rawMessage.verifiedBizName || (rawMessage.senderPhone ? rawMessage.senderPhone : "Contact")),
      isFromSelf: Boolean(rawMessage.isFromSelf),
      replyToMessageId,
      sentAt: rawMessage.timestamp || new Date().toISOString(),
      receivedAt: new Date().toISOString(),
      localState: "received",
      incrementUnread: !rawMessage.isHistory
    }, parts);

    // Reconcile pending pins
    await this.storage.reconcilePendingPins(conv.id, messageId, rawMessage.providerMessageId || rawMessage.id).catch(() => {});

    if (!rawMessage.isHistory) {
      this.appServer?.io?.emit("chat-message-added", saved);
    }

    // Rich desktop notification for an incoming realtime message. Fires
    // regardless of whether the Chat app is open -- the client suppresses the
    // toast itself if that exact conversation is focused (see
    // OsNotificationCenter). Correct service is OSNotificationService and the
    // method is addNotification (the old code called a non-existent
    // NotificationService.notify(), so chat notifications never fired).
    if (!rawMessage.isHistory && !rawMessage.isFromSelf && !conv.isMuted) {
      try {
        const notifService = await this.appServer?.getService?.("OSNotificationService");
        if (notifService?.addNotification) {
          const senderLabel = conv.kind === "group"
            ? `${saved?.senderName || rawMessage.senderName || "Someone"} · ${conv.title}`
            : (conv.title || rawMessage.senderName || "New Message");
          const preview = rawMessage.text
            || (rawMessage.mediaType === "image" ? "📷 Photo"
              : rawMessage.mediaType === "video" ? "🎥 Video"
              : rawMessage.mediaType === "voice" ? "🎤 Voice message"
              : rawMessage.mediaType === "audio" ? "🎵 Audio"
              : rawMessage.mediaType === "document" ? "📄 Document"
              : rawMessage.mediaType === "sticker" ? "💟 Sticker"
              : rawMessage.mediaType === "location" ? "📍 Location"
              : rawMessage.mediaType === "contact" ? "👤 Contact"
              : "New message");
          await notifService.addNotification({
            title: senderLabel,
            body: preview,
            icon: "bi-chat-dots-fill",
            appId: "org.appmage.Chat",
            category: "chat",
            // Inline reply target + quick actions (see OSNotificationService
            // submitReply / invokeAction allowlists).
            replyTarget: { rpc: "ChatRpc.quickReply", params: { conversationId: conv.id } },
            // Who sent it, so a focus mode can let chosen people through.
            person: { name: saved?.senderName || rawMessage.senderName || (conv.kind === "group" ? "" : conv.title) || "", address: rawMessage.senderId || rawMessage.from || "" },
            actions: [
              { id: "markread", label: "Mark as read", rpc: "ChatRpc.markConversationRead", params: { conversationId: conv.id } }
            ],
            data: { conversationId: conv.id, messageId: saved?.id || messageId }
          });
        }
      } catch (err) {
        this.log.warn(`chat notification failed: ${err.message}`);
      }
    }

    return saved;
  }

  // --- DISPATCH PROVIDER MUTATIONS ---

  async _dispatchProviderMutation(operation, conversationId, payload, messageId) {
    const conv = await this.storage.getConversation(conversationId);
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);

    const sources = await this.storage.getSources();
    const source = sources.find(item => item.id === conv.sourceId);
    if (!source) throw new Error(`Chat source not found: ${conv.sourceId}`);
    if (source.providerType === "local") {
      return { status: "server_acknowledged", providerMessageId: `local_${messageId || Date.now()}` };
    }
    if (source.providerType !== "whatsapp") {
      throw new Error(`Unsupported chat provider: ${source.providerType}`);
    }

    const bridgeManager = await this.appServer?.getService?.("WhatsAppBridgeManager");
    if (!bridgeManager) throw new Error("WhatsApp bridge manager unavailable");

    const providerConversationId = conv.providerConversationId;
    const localMessage = messageId ? await this.storage.getMessage(messageId) : null;
    const referencedMessage = payload.messageId ? await this.storage.getMessage(payload.messageId) : localMessage;
    const messageKey = referencedMessage?.providerMessageId || null;

    switch (operation) {
      case "send": {
        const quoted = payload.replyToId ? await this.storage.getMessage(payload.replyToId) : null;
        const outboxEntry = this.storage.sqliteDb?.prepare ? await this.storage.sqliteDb.prepare("SELECT * FROM chat_outbox WHERE message_id = ?").get([messageId || payload.messageId || ""]).catch(() => null) : null;
        const providerSendId = referencedMessage?.providerMessageId || payload.providerSendId || null;
        let res;
        if (Array.isArray(payload.media) && payload.media.length > 0) {
          if (payload.media.length !== 1) throw new Error("WhatsApp multi-attachment sends are not implemented safely");
          const media = payload.media[0];
          const sendMediaParams = {
            conversationId: providerConversationId,
            type: media.kind || "document",
            filePath: media.filePath,
            caption: payload.text || media.caption || "",
            fileName: media.filename,
            mimetype: media.mimeType
          };
          if (providerSendId) sendMediaParams.messageId = providerSendId;
          res = await bridgeManager.sendMedia(source.accountId, sendMediaParams);
        } else {
          const sendParams = {
            conversationId: providerConversationId,
            text: payload.text || "",
            quotedMessageId: quoted?.providerMessageId || null
          };
          if (providerSendId) sendParams.messageId = providerSendId;
          res = await bridgeManager.sendMessage(source.accountId, sendParams);
        }
        if (outboxEntry) {
          await this.storage.updateOutboxState(outboxEntry.id, {
            state: "sent",
            providerSendId: res?.providerMessageId || providerSendId
          }).catch(() => {});
        }
        if (localMessage) {
          const finalProvId = res?.providerMessageId || providerSendId;
          await this.storage.updateMessage(localMessage.id, {
            localState: "sent",
            providerMessageId: finalProvId
          }).catch(() => {});
          const updatedMsg = await this.storage.getMessage(localMessage.id);
          if (updatedMsg) {
            this.appServer?.io?.emit("chat-message-updated", updatedMsg);
          }
        }
        return res;
      }
      case "pin-message":
        if (!messageKey) throw new Error("Exact provider message ID required to pin message");
        return bridgeManager.pinMessage(source.accountId, {
          conversationId: providerConversationId,
          messageKey,
          pinned: payload.pinned !== false,
          duration: payload.duration || 604800
        });
      case "edit":
        if (!messageKey) throw new Error("Cannot edit before the provider message ID is known");
        if (!referencedMessage?.isFromSelf) throw new Error("Refusing to edit a remote message not sent by this account");
        return bridgeManager.editMessage(source.accountId, {
          conversationId: providerConversationId,
          messageKey,
          text: payload.newText || ""
        });
      case "react":
      case "unreact":
        if (!messageKey) throw new Error("Cannot react before the provider message ID is known");
        return bridgeManager.sendReaction(source.accountId, {
          conversationId: providerConversationId,
          messageKey,
          emoji: operation === "unreact" ? "" : payload.reactionText
        });
      case "delete":
        if (!messageKey) throw new Error("Refusing remote deletion without an exact provider message ID");
        if (!referencedMessage?.isFromSelf) throw new Error("Refusing to delete a remote message not sent by this account");
        return bridgeManager.deleteMessage(source.accountId, { conversationId: providerConversationId, messageKey });
      case "mark_read":
        if (!Array.isArray(payload.messageKeys) || payload.messageKeys.length === 0) return { status: "server_acknowledged" };
        return bridgeManager.readMessages(source.accountId, {
          keys: payload.messageKeys.map(id => ({ remoteJid: providerConversationId, id, fromMe: false }))
        });
      case "archive":
        return bridgeManager.chatModify(source.accountId, { conversationId: providerConversationId, mod: { archive: Boolean(payload.isArchived) } });
      case "pin":
        return bridgeManager.chatModify(source.accountId, {
          conversationId: providerConversationId,
          mod: { pin: payload.isPinned ? Math.floor(Date.now() / 1000) : null }
        });
      case "mute":
        return bridgeManager.chatModify(source.accountId, {
          conversationId: providerConversationId,
          mod: { mute: payload.isMuted ? (payload.muteUntil ? Math.floor(new Date(payload.muteUntil).getTime() / 1000) : 8 * 60 * 60) : null }
        });
      case "block":
        return bridgeManager.updateBlockStatus(source.accountId, { jid: providerConversationId, action: payload.isBlocked ? "block" : "unblock" });
      default:
        throw new Error(`Unsupported WhatsApp mutation: ${operation}`);
    }
  }

  async quickReply(conversationId, text) {
    return this.sendMessage({ conversationId, text });
  }

  async handleMessageStatusUpdated(accountId, { providerMessageId, conversationId, status }) {
    if (!providerMessageId) return;
    try {
      const row = await this.storage.sqliteDb.prepare("SELECT * FROM messages WHERE provider_message_id = ?").get([providerMessageId]);
      if (row) {
        await this.storage.updateMessage(row.id, { localState: status });
        const updated = await this.storage.getMessage(row.id);
        this.appServer?.io?.emit("chat-message-updated", updated);
      }
    } catch {}
  }

  // Edits and deletes made on another device (Chat usage.md, Behaviour > Deletes and edits made elsewhere). The
  // message is looked up by its provider key within this account's source only.
  async _findAccountMessage(accountId, providerMessageId) {
    const source = await this._resolveWaSource(accountId).catch(() => null);
    return this.storage.findMessageByProviderKey(providerMessageId, source?.id || null);
  }

  async handleMessageEdited(accountId, { providerMessageId, text }) {
    if (!providerMessageId || typeof text !== "string") return;
    try {
      const row = await this._findAccountMessage(accountId, providerMessageId);
      if (row && !row.deletedAt) {
        const updated = await this.storage.replaceMessageText(row.id, text);
        this.appServer?.io?.emit("chat-message-updated", updated);
      }
    } catch (err) {
      this.log?.warn?.(`[UnifiedChatService] Remote edit not applied: ${err.message}`);
    }
  }

  async handleMessageDeleted(accountId, { providerMessageId, scope = "everyone" }) {
    if (!providerMessageId) return;
    try {
      const row = await this._findAccountMessage(accountId, providerMessageId);
      if (!row) return;
      if (scope === "me") {
        const removed = await this.storage.removeMessage(row.id);
        if (removed) this.appServer?.io?.emit("chat-message-removed", { id: row.id, conversationId: removed.conversationId });
        if (removed?.conversation) this.appServer?.io?.emit("chat-conversation-updated", removed.conversation);
        return;
      }
      const { message, conversation } = await this.storage.markMessageDeleted(row.id);
      if (message) this.appServer?.io?.emit("chat-message-updated", message);
      if (conversation) this.appServer?.io?.emit("chat-conversation-updated", conversation);
    } catch (err) {
      this.log?.warn?.(`[UnifiedChatService] Remote delete not applied: ${err.message}`);
    }
  }

  async handleMessageReaction(accountId, { providerMessageId, conversationId, senderId, reaction }) {
    if (!providerMessageId) return;
    try {
      const row = await this.storage.sqliteDb.prepare("SELECT * FROM messages WHERE provider_message_id = ?").get([providerMessageId]);
      if (row) {
        if (reaction) {
          await this.storage.addReaction({ messageId: row.id, identityId: senderId, reaction });
          this.appServer?.io?.emit("chat-reaction-added", { messageId: row.id, reactionText: reaction, identityId: senderId });
        } else {
          await this.storage.removeReactionsByIdentity?.(row.id, senderId);
          this.appServer?.io?.emit("chat-reactions-updated", { messageId: row.id });
        }
      }
    } catch {}
  }

  // The WhatsApp bridge manager registers the chat source with id === accountId
  // and passes accountId as the sourceId to ingest/ensure calls, so those are
  // the same value. Older code also tried "wa_<id>" / "source_<id>" prefixes;
  // kept as fallbacks for pre-existing rows.
  async _resolveWaSource(accountId) {
    const sources = await this.storage.getSources();
    return sources.find(s => s.accountId === accountId || s.id === accountId)
      || sources.find(s => s.id === `wa_${accountId}` || s.id === `source_${accountId}`)
      || null;
  }

  async _findWaConversation(accountId, jid) {
    const source = await this._resolveWaSource(accountId);
    for (const sid of [source?.id, accountId, `wa_${accountId}`, `source_${accountId}`].filter(Boolean)) {
      const c = await this.storage.getConversationByProviderId(sid, jid);
      if (c) return c;
    }
    return null;
  }

  async handleChatDeleted(accountId, { conversationId }) {
    try {
      const conv = await this._findWaConversation(accountId, conversationId);
      if (conv) {
        await this.storage.updateConversation(conv.id, { localHidden: true });
        this.appServer?.io?.emit("chat-conversation-deleted", { conversationId: conv.id });
      }
    } catch {}
  }

  async handleIdentityMappingUpdated(accountId, mapping) {
    if (!mapping?.lid || !mapping?.pn) return;
    try {
      const source = await this._resolveWaSource(accountId);
      if (!source) return;
      const lid = mapping.lid;
      const pn = mapping.pn;
      const phoneDigits = pn.split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
      // Persist the alias against a single identity (spec §6).
      await this.storage.upsertIdentity(source.id, {
        providerIdentityId: pn,
        aliases: [pn, lid],
        phone: phoneDigits ? `+${phoneDigits}` : null,
        providerUpdatedAt: new Date().toISOString()
      }).catch(() => {});

      // Merge a duplicate @lid conversation into the PN conversation.
      const lidConv = await this.storage.getConversationByProviderId(source.id, lid);
      if (!lidConv) return;
      const pnConv = await this.storage.getConversationByProviderId(source.id, pn);
      if (pnConv && pnConv.id !== lidConv.id) {
        await this.storage.mergeConversations(pnConv.id, lidConv.id).catch(err =>
          this.log.warn(`mergeConversations ${lidConv.id}->${pnConv.id} failed: ${err.message}`));
        this.appServer?.io?.emit("chat-conversation-deleted", { conversationId: lidConv.id });
        this.appServer?.io?.emit("chat-conversations-refresh", { accountId });
      } else if (!pnConv) {
        // No PN conversation yet -- just re-key the lid conversation to PN.
        await this.storage.updateConversation(lidConv.id, { providerConversationId: pn }).catch(() => {});
        await this.ensureExternalConversation(source.id, { providerConversationId: pn, phone: phoneDigits ? `+${phoneDigits}` : null });
        this.appServer?.io?.emit("chat-conversations-refresh", { accountId });
      }
    } catch (err) {
      this.log.warn(`handleIdentityMappingUpdated failed: ${err.message}`);
    }
  }

  async handleMessageMediaUpdated(accountId, { providerMessageId, conversationId, error }) {
    if (!providerMessageId) return;
    try {
      const row = await this.storage.sqliteDb.prepare("SELECT * FROM messages WHERE provider_message_id = ?").get([providerMessageId]);
      if (row) {
        if (error) {
          const errCode = error?.output?.statusCode ?? error?.status ?? 500;
          const errClass = (errCode === 410 || errCode === 404) ? "expired" : "fatal";
          await this.storage.updateMessagePartMediaState(row.id, {
            mediaState: "expired",
            errorCode: String(errCode),
            errorClass: errClass
          });
        }
        const updated = await this.storage.getMessage(row.id);
        this.appServer?.io?.emit("chat-message-updated", updated);
      }
    } catch {}
  }

  async handleContactPictureUpdated(accountId, { jid, photoUrl }) {
    try {
      const conv = await this._findWaConversation(accountId, jid);
      if (conv) {
        await this.storage.updateConversation(conv.id, { avatarBlobId: photoUrl });
        this.appServer?.io?.emit("chat-conversation-updated", { ...conv, avatarBlobId: photoUrl, photoUrl });
      }
    } catch {}
  }

  async handleProviderIdentityMapping(accountId, { lid, pn }) {
    if (!lid || !pn) return null;
    const phoneDigits = pn.split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
    return this.storage.upsertIdentity(accountId, {
      providerIdentityId: lid,
      aliases: [lid, pn],
      phone: phoneDigits ? `+${phoneDigits}` : null,
      providerUpdatedAt: new Date().toISOString()
    });
  }

  async destroy() {
    if (this._accountSyncTimer) clearTimeout(this._accountSyncTimer);
    this._accountSyncTimer = null;
    for (const timer of this.typingMap.values()) clearTimeout(timer);
    this.typingMap.clear();
    await this.mutationEngine?.stop?.();
    await this.storage?.sqliteDb?.close?.();
    if (typeof super.destroy === "function") await super.destroy();
  }
}
