import crypto from "crypto";
import { normalizePhoneIdentity } from "../contacts/PhoneIdentity.js";
import { homeRegion } from "../voip/DialPolicy.js";
import path from "node:path";
import { access, rm } from "node:fs/promises";
import { fileAt } from "../helpers/file-at.js";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { accountProviderRegistry } from "../accounts/AccountProviderRegistry.js";
import { muteEnd, muteFor as endOfMute, muteForWhatsApp } from "../chat/MuteTime.js";
import { ChatStorage } from "../chat/ChatStorage.js";
import { ChatBlobStore } from "../chat/ChatBlobStore.js";
import { VOICE_NOTE, toVoiceNote } from "../chat/VoiceNote.js";
import { VoicePieces } from "../chat/VoicePieces.js";
import { ChatMutationEngine } from "../chat/ChatMutationEngine.js";
import { ChatOpening } from "../chat/ChatOpening.js";
import { GoneChats } from "../chat/GoneChats.js";
import { RemovedAccounts } from "../chat/RemovedAccounts.js";
import { serverText } from "../desktop/serverText.js";
import { ChatOutbox, chatSendFailure, messageIdFor } from "../chat/ChatOutbox.js";
import { OnlineGate } from "../helpers/online-gate.js";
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

const fileExistsSafe = (file) => access(file).then(() => true, () => false);

const WA_DIAG = process.env.APPMAGE_WA_DIAG === "1";
const MEDIA_KINDS = new Set(["image", "video", "audio", "voice", "sticker", "document"]);

/** One person or group on WhatsApp. Anything else (a name, an email, a number as typed) reaches nobody. */
const WHATSAPP_ADDRESS = /^[^@\s:]+@(?:s\.whatsapp\.net|lid|g\.us)$/u;
const whatsAppAddress = (number) => `${String(number).replace(/\D/gu, "")}@s.whatsapp.net`;
const MEDIA_PARTS = new Set([...MEDIA_KINDS, "voice_note", "file"]);
/** What happened when the chat service never took a change that was already shown here. */
const NOT_CHANGED = Object.freeze({
  delete: "The message could not be deleted for everyone. The others still see it.",
  edit: "Your change to a message did not reach the others. They still see the old text.",
  react: "Your reaction did not reach the others.",
  unreact: "Your reaction could not be taken back. The others still see it.",
  delete_for_me: "A message you deleted for yourself is only gone here. It is still on your phone.",
  clear_chat: "The chat was only cleared here. Its messages are still on your phone.",
  delete_chat: "The chat was only deleted here. It is still on your phone."
});
const refusedChat = (code, error, values) => ({ success: false, code, error, values });
const CHAT_GONE = Object.freeze(refusedChat("NOT_FOUND", "This chat is not here any more."));
const MESSAGE_GONE = Object.freeze(refusedChat("NOT_FOUND", "This message is not here any more."));
const GROUP_ADMINS_ONLY = Object.freeze(refusedChat("NOT_ALLOWED", "WhatsApp did not allow this. In this group only an admin can do it."));

/** What a notification says of a message without words. */
const NOTICE_WORDS = Object.freeze({
  image: ["📷", "Photo"], video: ["🎥", "Video"], voice: ["🎤", "Voice message"], audio: ["🎵", "Audio"], document: ["📄", "Document"],
  sticker: ["💟", "Sticker"], location: ["📍", "Location"], contact: ["👤", "Contact"]
});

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

  /** How long fetching one file may take before the person is told to try again. */
  mediaDeadlineMs = 90_000;
  groupDeadlineMs = 45_000;
  /** A recording to which nothing was added for so long is not being made any more. A page adds every 5 seconds. */
  voiceQuietMs = 15_000;
  _takingBack = new Set();
  get voicePieces() { return this._voicePieces?.of === this.blobStore ? this._voicePieces.pieces : (this._voicePieces = { of: this.blobStore, pieces: new VoicePieces(this.blobStore.baseDir) }).pieces; }

  async initialize() {
    // Nothing of Chat, and no WhatsApp connection, starts before the messages can be kept.
    const opening = ChatOpening.of(this.appServer);
    opening.begin();
    try { await this.storage.init(); } catch (error) {
      this.log.error("The chat database could not be opened; it is as it was", { code: error?.code, reason: error?.details?.reason, error: (error?.cause || error)?.message });
      opening.failed(error);
      throw error;
    }
    opening.succeeded();
    await this.storage.repairInvalidContactLinks();
    await this._repairAddresses().catch((err) => this.log.warn("Chat addresses of an earlier version were not repaired", { error: err.message }));
    await this.blobStore.init();
    await this._finishRemovals(); // before anything of a removed account could be sent

    this.mutationEngine = new ChatMutationEngine({
      storage: this.storage,
      providerSender: async (operation, conversationId, payload, messageId) => {
        return this._dispatchProviderMutation(operation, conversationId, payload, messageId);
      },
      gaveUp: (mutation) => this._changeNotTaken(mutation)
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

    this._serveFiles(this.appServer?.getFileServer?.());

    // Listen for real-time account additions / removals
    if (typeof this.appServer?.io?.on === "function") {
      this.appServer.io.on("user-accounts-changed", () => syncAccounts().catch(() => {}));
      this.appServer.io.on("online-accounts-changed", ({ action, accountId } = {}) => {
        if (action !== "removed") {
          if (action === "connected") {
            // Linked again under the same id: it is an account like any other, and what is here is its own.
            void this.removedAccounts.drop(accountId).catch(() => {});
            void this.outbox.flush({ now: true }).catch(() => {}); // what waited until the number was checked
          }
          return void syncAccounts().catch(() => {});
        }
        // Removing an account already takes its chats along (WhatsAppBridgeManager.removeAccount); this is for what is left.
        void this.forgetAccount(accountId).catch(() => {});
      });
      // A contact named, renamed or merged: its direct chats take the name now, not at the chat's next message.
      this.appServer.io.on("contacts-changed", () => this.scheduleContactTitleRefresh());
      this.appServer.io.on("whatsapp-connection-state", ({ accountId, status, user }) => {
        if (status === "connected") void this.outbox.flush({ now: true }).catch(() => {});
        if (status === "connected" && user) {
          // A late "connected" of an account that is being removed brings nothing back.
          Promise.resolve(this.appServer?.getService?.("WhatsAppBridgeManager")).then((manager) => manager?.isLinked?.(accountId) ?? true).then((linked) => linked && this.storage.upsertSource({
            id: accountId,
            accountId,
            providerType: "whatsapp",
            displayName: user.name ? `WhatsApp (${user.name})` : `WhatsApp (${user.phone || accountId})`,
            enabled: true,
            connectionState: "connected",
            syncState: "healthy",
            syncMode: "realtime"
          })).then(source => {
            if (source) this.appServer?.io?.emit("chat-source-updated", source);
          }).catch(() => {});
        }
      });
    }

    // Chat opens even when this fails: a message left "being sent" is then touched by nothing until the next start.
    await this.outbox.recover().catch((err) => this.log.error("The chat outbox could not be looked through", { error: err?.message }));
    this.online = new OnlineGate(this.appServer, { onOnline: () => this.outbox.flush({ now: true }), log: this.log }).start();
    void this.outbox.flush().catch((err) => this.log.warn("Waiting messages were not sent", { error: err?.message }));

    // A page that is still recording, while only this service was started again, shows itself before this.
    this._recordingsTimer = setTimeout(() => void this.takeBackRecordings({ notify: true }).catch((err) => this.log.warn("Recordings were not looked through", { error: err?.message })), this.voiceQuietMs + 5000);
    this._recordingsTimer.unref?.();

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

  get removedAccounts() {
    const file = path.join(this.blobStore.baseDir, "removed-accounts.json");
    return this._removedAccounts?.file === file ? this._removedAccounts : (this._removedAccounts = new RemovedAccounts(file));
  }

  get goneChats() {
    const file = path.join(this.blobStore.baseDir, "gone-chats.json");
    return this._goneChats?.file === file ? this._goneChats : (this._goneChats = new GoneChats({
      file, log: this.log,
      known: async (sourceId) => (await this.storage.sqliteDb.all("SELECT id FROM conversations WHERE source_id = ? AND local_hidden = 0", [sourceId])).map((row) => row.id),
      remove: async (ids) => {
        for (const id of ids) {
          // What only exists here is not hidden with it: a message that waits, or one half-written.
          if (await this.storage.getDraft(id) || (await this.outbox.list(id)).length) continue;
          await this.storage.updateConversation(id, { localHidden: true });
          this.appServer?.io?.emit("chat-conversation-deleted", { conversationId: id });
        }
      },
      ask: (sourceId, count) => void this._askAboutGoneChats(count).catch(() => {})
    }));
  }

  async _askAboutGoneChats(count) {
    this.appServer?.io?.emit("chat-source-updated", {});
    const t = await serverText(this.appServer), notifications = await this.appServer?.getService?.("OSNotificationService");
    await notifications?.addNotification?.({ title: t("Many chats were deleted on the phone"), body: t("{count} chats are still on this computer. Open Chat to say whether they should go here too.", { count }), icon: "bi-chat-dots-fill", appId: "org.appmage.Chat", category: "chat" });
  }

  /** The person's answer about chats deleted on the phone (usage.md D4). */
  async answerDeletedChats(sourceId, remove) {
    const count = await this.goneChats.answer(sourceId, { remove });
    this.appServer?.io?.emit("chat-source-updated", {});
    return { success: true, chats: count, removed: Boolean(remove) && count > 0 };
  }

  async _sourcesOf(accountId) {
    if (!accountId) return [];
    const ids = [accountId, `wa_${accountId}`, `source_${accountId}`];
    return (await this.storage.getSources()).filter((s) => s.providerType !== "local" && (s.accountId === accountId || ids.includes(s.id)));
  }

  /**
   * A person removed this account: its chats go. When that fails, or the session ends in between, the next start
   * finishes it (RemovedAccounts).
   * @returns {Promise<number>} how many sources went
   */
  async forgetAccount(accountId) {
    const sources = await this._sourcesOf(accountId);
    if (!sources.length) return 0;
    try {
      // Without room for the note the chats still go, and with them comes room.
      await this.removedAccounts.add(accountId).catch((error) => this.log.warn("A removed account could not be noted", { error: error?.message }));
      for (const source of sources) {
        await this.storage.purgeSource(source.id);
        await this.goneChats.forget(source.id).catch(() => {});
        this.appServer?.io?.emit("chat-source-removed", { sourceId: source.id });
      }
      await this.removedAccounts.drop(accountId);
    } catch (error) {
      this.log.warn("The chats of a removed account could not all be removed; the next start goes on", { error: error?.message });
      throw error;
    }
    this.appServer?.io?.emit("chat-conversations-refresh", { accountId });
    return sources.length;
  }

  /** The same number was linked again and has a new account: its chats, unsent messages and drafts go on there. */
  async continueAccount(fromAccountId, toAccountId) {
    for (const source of await this._sourcesOf(fromAccountId)) {
      await this.storage.moveSource(source.id, toAccountId);
      this.appServer?.io?.emit("chat-source-removed", { sourceId: source.id });
    }
    this.appServer?.io?.emit("chat-conversations-refresh", { accountId: toAccountId });
    void this.outbox.flush({ now: true }).catch(() => {});
  }

  async _finishRemovals() {
    for (const accountId of await this.removedAccounts.list().catch(() => [])) {
      await this.forgetAccount(accountId).then(() => this.removedAccounts.drop(accountId)).catch(() => {}); // logged there
    }
  }

  async onServerStop() {
    this._stopped = true; clearTimeout(this._recordingsTimer);
    if (this._reconcileTimer) { clearTimeout(this._reconcileTimer); this._reconcileTimer = null; }
    if (this._accountSyncTimer) {
      clearTimeout(this._accountSyncTimer);
      this._accountSyncTimer = null;
    }
    this.online?.stop();
    await this._outbox?.settle();
    this.storage?.close?.();
  }

  /** The outbox belongs to the storage it writes to (tests replace the storage). */
  get outbox() {
    if (this._outbox?.storage !== this.storage) {
      this._outbox = new ChatOutbox({
        storage: this.storage, prepare: (message) => this._prepareSend(message), paused: () => Boolean(this.online?.offline),
        added: (message) => this.appServer?.io?.emit("chat-message-added", message),
        changed: (message) => this.appServer?.io?.emit("chat-message-updated", message),
        gaveUp: (message) => { void this._notifyNotSent(message); }
      }, this.appServer);
    }
    return this._outbox;
  }

  /** A change the chat service never took: what is shown here is made true again where it can be, and the person is told. */
  async _changeNotTaken({ operation, conversation_id: conversationId, payload_json: json }) {
    const { messageId } = JSON.parse(json || "{}"), text = NOT_CHANGED[operation];
    if (!text) return;
    try {
      if (operation === "delete" && messageId) {
        const shown = await this.storage.updateMessage(messageId, { deletedAt: null, localState: "sent" });
        if (shown) this.appServer?.io?.emit("chat-message-updated", shown); // not one the person took out here since
      }
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      const [t, conv] = await Promise.all([serverText(this.appServer), this.storage.getConversation(conversationId)]);
      await notifications?.addNotification?.({ title: conv?.title || t("Chat"), body: t(text), icon: "bi-chat-dots-fill", appId: "org.appmage.Chat", category: "chat", data: { conversationId } });
    } catch (err) { this.log.warn("A change that did not arrive could not be told", { operation, error: err?.message }); }
  }

  /** A message that failed while nobody was looking is told once, in the notifications. */
  async _notifyNotSent({ conversationId, outbox }) {
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      if (!notifications?.addNotification) return;
      const [t, conv] = await Promise.all([serverText(this.appServer), this.storage.getConversation(conversationId)]);
      await notifications.addNotification({
        title: t("Message not sent: {name}", { name: conv?.title || "" }), body: t(outbox.reason.text, outbox.reason.values),
        icon: "bi-chat-dots-fill", appId: "org.appmage.Chat", category: "chat", data: { conversationId }
      });
    } catch (error) { this.log?.warn?.("The notice about an unsent message was not shown", { error: error?.message }); }
  }

  // --- SOURCES / ACCOUNTS ---

  /** The accounts with chats here. `connection` says how the provider's own connection stands ("connected", "disconnected", "logged_out"), where there is one; `deletedOnPhone` how many chats wait for the person's answer (answerDeletedChats). */
  async getSources() {
    const accounts = await this.appServer?.getService?.("UserAccountService"), deleted = await this.goneChats.waiting().catch(() => ({}));
    return (await this.storage.getSources()).map((source) => ({ ...source, deletedOnPhone: deleted[source.id] || 0, connection: accounts?.getAccount?.(source.accountId)?.connection?.state || null }));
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
      await this.storage.clearSyncedMessages(sourceId);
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

  /** The chat with this id; when it became part of another one, that one. */
  async getConversation(id) {
    const conv = await this.storage.getConversation(id);
    return conv?.mergedInto ? this.storage.getConversation(conv.mergedInto) : conv;
  }

  /**
   * The conversation with one person on one source: the one that is there, or a new one. On WhatsApp its address is the
   * person's full phone number, given or from their contact (docs/usage.md N1-N3); without one it is refused with a code.
   */
  async createDirectConversation({ contactId, phone, email, sourceId, title }) {
    const sources = await this.storage.getSources();
    const source = sourceId ? sources.find((s) => s.id === sourceId) : sources.find((s) => s.providerType === "whatsapp") || sources[0];
    const contact = contactId ? await this._contact(contactId) : null;
    const name = contact?.displayName || title || phone || email || "";
    let address = phone || email || contactId || `direct_${Date.now()}`, conv = null, shown = name;

    if (source?.providerType === "whatsapp") {
      const given = phone ? [phone] : (contact?.phones || []).map((p) => p.value || p.number).filter(Boolean);
      if (!given.length) return refusedChat("NO_NUMBER", "There is no phone number for {name}, so a WhatsApp chat can't be started.", { name });
      const region = await this._homeRegion(source.accountId);
      const numbers = given.map((n) => normalizePhoneIdentity(n, region)).filter((n) => n.kind === "phone");
      if (!numbers.length) return refusedChat("BAD_NUMBER", "{number} is not a complete phone number. Write it with its country code, like +44 20 7946 0958.", { number: given[0] });
      for (const n of numbers) conv ||= await this._directAt(source.id, whatsAppAddress(n.canonical));
      if (!conv) {
        let number = null;
        for (const n of numbers) {
          const found = await this._onWhatsApp(source.accountId, n.canonical);
          if (found === null) continue;
          number = n; address = found; break;
        }
        if (!number) return refusedChat("NOT_ON_WHATSAPP", "{number} is not on WhatsApp.", { number: numbers[0].canonical });
        // The service may know the number under another spelling than it is dialled.
        conv = await this._directAt(source.id, address);
        if (!contact && (!title || title === phone)) shown = number.canonical;
      }
    } else if (source) conv = await this.storage.getConversationByProviderId(source.id, address);

    // An existing conversation keeps its pin, archive and mute; only what was missing is added.
    if (conv) {
      const add = { ...(conv.localHidden ? { localHidden: false } : {}), ...(contactId && !conv.contactId ? { contactId } : {}) };
      if (Object.keys(add).length) conv = await this.storage.updateConversation(conv.id, add);
    } else {
      conv = await this.storage.upsertConversation({
        sourceId: source?.id || sourceId || "source_local_default",
        providerConversationId: address,
        kind: "direct",
        title: shown || "Direct Message",
        contactId: contactId || null,
        securityMode: "transport_encrypted"
      });
    }
    if (contactId && source?.providerType === "whatsapp") conv = await this._foldDeadChats(source.id, contactId, conv);

    this.appServer?.io?.emit("chat-conversation-created", conv);
    return conv;
  }

  async _contact(contactId) {
    const contacts = await this.appServer?.getService?.("UnifiedContactsService");
    return await contacts?.getContact?.(contactId) || null;
  }

  /** The country a number without a country code is in: that of the account's own number, else the system's. */
  async _homeRegion(accountId) {
    const accounts = await this.appServer?.getService?.("UserAccountService");
    const own = (await Promise.resolve(accounts?.listAccounts?.() || [])).find((a) => a?.id === accountId)?.username;
    const digits = String(own || "").split(/[@:]/u)[0].replace(/\D/gu, "");
    return homeRegion(digits ? `+${digits}` : null);
  }

  async _directAt(sourceId, address) {
    for (const each of await this.storage.addressesOf(sourceId, address)) {
      const conv = await this.storage.getConversationByProviderId(sourceId, each);
      if (conv) return conv;
    }
    return null;
  }

  /** The address WhatsApp has for a number; null when it has none. Without an answer in time the number itself. */
  async _onWhatsApp(accountId, number) {
    const plain = whatsAppAddress(number);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), 5000); timer.unref?.(); });
    const found = await Promise.race([this._askWhatsApp(accountId, "onWhatsApp", { phone: number }).catch(() => undefined), late]);
    clearTimeout(timer);
    if (found?.exists === false) return null;
    // No answer, or an empty one, says nothing about the number: the person goes on with it as written.
    if (!found) { this.log.info("Whether a number is on WhatsApp could not be checked", { accountId }); return plain; }
    return /^\d+@s\.whatsapp\.net$/u.test(found.jid || "") ? found.jid : plain;
  }

  /**
   * Asks an account's running bridge something that is only a check or a hint (Chat usage.md N5). The manager's own
   * methods start a bridge that isn't there; this never does. Undefined when none is running and connected to us.
   */
  async _askWhatsApp(accountId, method, params) {
    const manager = await this.appServer?.getService?.("WhatsAppBridgeManager");
    const client = manager?._bridges?.get(accountId)?.client;
    return client?.connected ? client.call(method, params) : undefined;
  }

  /** Is this number on WhatsApp, asked with the account the conversation belongs to, the account named, or the only one. */
  async verifyContact({ phone, conversationId = null, accountId = null }) {
    const sources = (await this.storage.getSources()).filter((s) => s.providerType === "whatsapp");
    const conv = conversationId ? await this._conversationNamed(conversationId) : null;
    const source = conversationId ? sources.find((s) => s.id === conv?.sourceId)
      : accountId ? sources.find((s) => s.accountId === accountId || s.id === accountId) : sources.length === 1 ? sources[0] : null;
    if (!source) {
      return !conversationId && !accountId && sources.length > 1 ? refusedChat("WHICH_ACCOUNT", "There are several WhatsApp accounts. Say which one to check with.")
        : refusedChat("NO_ACCOUNT", "There is no WhatsApp account here to check this number with.");
    }
    const number = normalizePhoneIdentity(phone, await this._homeRegion(source.accountId));
    if (number.kind !== "phone") return refusedChat("BAD_NUMBER", "{number} is not a complete phone number. Write it with its country code, like +44 20 7946 0958.", { number: phone });
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), 5000); timer.unref?.(); });
    const found = await Promise.race([this._askWhatsApp(source.accountId, "onWhatsApp", { phone: number.canonical }).catch(() => undefined), late]);
    clearTimeout(timer);
    if (typeof found?.exists !== "boolean") return refusedChat("NOT_CHECKED", "Whether this number is on WhatsApp could not be checked. You can still write to it.");
    return { success: true, exists: found.exists, jid: found.jid || null };
  }

  /** Shows the other person that something is being written, with the account the conversation belongs to. */
  async sendPresence({ conversationId, presence }) {
    const conv = await this._conversationNamed(conversationId);
    const source = conv && (await this.storage.getSources()).find((s) => s.id === conv.sourceId);
    if (source?.providerType !== "whatsapp" || !WHATSAPP_ADDRESS.test(conv.providerConversationId || "")) return refusedChat("NO_ACCOUNT", "This chat has no account that can show that you are writing.");
    const answer = await this._askWhatsApp(source.accountId, "sendPresence", { conversationId: conv.providerConversationId, presence }).catch(() => undefined);
    return answer ? { success: true } : refusedChat("OFFLINE", "There is no connection to the chat service. Try again when it is back.");
  }

  /** Conversations of this contact an earlier version made under a name or email, where nothing can arrive, become part of the real one. */
  async _foldDeadChats(sourceId, contactId, conv) {
    const dead = (await this.storage.getConversations({ contactId, sourceId, includeEmpty: true, limit: 1000 }))
      .filter((c) => c.id !== conv.id && c.contactId === contactId && c.sourceId === sourceId && (c.kind || "direct") === "direct" && !WHATSAPP_ADDRESS.test(c.providerConversationId || ""));
    for (const c of dead) await this._mergeDead(conv.id, c.id);
    return dead.length ? this.storage.getConversation(conv.id) : conv;
  }

  async _mergeDead(keeperId, loserId) {
    await this.storage.mergeConversations(keeperId, loserId);
    this.appServer?.io?.emit("chat-conversation-deleted", { conversationId: loserId });
  }

  /** WhatsApp conversations an earlier version made under a number as it was typed ("+91 98…") get their real address. */
  async _repairAddresses() {
    for (const source of (await this.storage.getSources()).filter((s) => s.providerType === "whatsapp")) {
      const region = await this._homeRegion(source.accountId);
      for (const c of await this.storage.getConversations({ sourceId: source.id, includeEmpty: true, limit: 100_000 })) {
        const typed = c.providerConversationId || "";
        if ((c.kind || "direct") !== "direct" || !/^\+?[\d\s().-]{6,}$/u.test(typed)) continue;
        const number = normalizePhoneIdentity(typed, region);
        if (number.kind !== "phone") continue;
        const real = await this._directAt(source.id, whatsAppAddress(number.canonical));
        if (real) await this._mergeDead(real.id, c.id);
        else await this.storage.updateConversation(c.id, { providerConversationId: whatsAppAddress(number.canonical) });
      }
    }
  }

  /**
   * A text to one contact on one source: their direct conversation there, or a new one made the
   * way the New chat dialog makes it. The Assistant's "contacts message" (2026-12-09 showcase s05).
   */
  async messageContact({ contactId, sourceId, text, phone = null, title = null }) {
    const whatsapp = (await this.storage.getSources()).find((s) => s.id === sourceId)?.providerType === "whatsapp";
    const existing = (await this.storage.getConversations({ contactId, sourceId }) || [])
      .find((c) => c.contactId === contactId && c.sourceId === sourceId && (c.kind || "direct") === "direct" && !c.isArchived && (!whatsapp || WHATSAPP_ADDRESS.test(c.providerConversationId)));
    const conversation = existing || await this.createDirectConversation({ contactId, phone, sourceId, title });
    if (!conversation?.id) return conversation;
    const sent = await this.sendMessage({ conversationId: conversation.id, text });
    return { ...(sent && typeof sent === "object" ? sent : {}), conversationId: conversation.id, createdConversation: !existing };
  }

  /** Makes a group on WhatsApp with these numbers in it (Chat usage.md N4). Nothing is shown here before WhatsApp made it. */
  async createGroup({ title, participants = [], sourceId }) {
    const sources = await this.storage.getSources();
    const source = sourceId ? sources.find((s) => s.id === sourceId) : sources.find((s) => s.providerType === "whatsapp");
    if (source?.providerType !== "whatsapp") return refusedChat("NO_GROUPS", "Groups can be made only with a WhatsApp account.");
    const subject = String(title || "").trim(), people = new Set();
    if (!subject) return refusedChat("NO_NAME", "Give the group a name.");
    const region = await this._homeRegion(source.accountId), numbers = participants.map((given) => ({ given, ...normalizePhoneIdentity(given, region) }));
    const wrong = numbers.find((n) => n.kind !== "phone");
    if (wrong) return refusedChat("BAD_NUMBER", "{number} is not a complete phone number. Write it with its country code, like +44 20 7946 0958.", { number: wrong.given });
    const wanted = [...new Set(numbers.map((n) => n.canonical))], found = await Promise.all(wanted.map((n) => this._onWhatsApp(source.accountId, n)));
    if (found.includes(null)) return refusedChat("NOT_ON_WHATSAPP", "{number} is not on WhatsApp.", { number: wanted[found.indexOf(null)] });
    for (const address of found) people.add(address);
    if (!people.size) return refusedChat("NO_PEOPLE", "Choose at least one person for the group.");

    let made = null, timer;
    try {
      const manager = await this.appServer?.getService?.("WhatsAppBridgeManager");
      if (!manager) throw new Error("WhatsApp bridge manager unavailable");
      const status = await manager.getStatus?.(source.accountId);
      if (status?.status && status.status !== "connected") return refusedChat("OFFLINE", "There is no connection to the chat service. Try again when it is back.");
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out")), this.groupDeadlineMs); timer.unref?.(); });
      made = await Promise.race([manager.createGroup(source.accountId, { subject, participants: [...people] }), late]);
    } catch (error) {
      this.log.warn("A WhatsApp group was not made", { error: error?.message });
      if (chatSendFailure(error).status === "waiting") return refusedChat("OFFLINE", "There is no connection to the chat service. Try again when it is back.");
    } finally { clearTimeout(timer); }
    // The bridge answers with a name of its own when it has no connection: that is no group.
    if (!/^\d[\d-]*@g\.us$/u.test(made?.id || "")) return refusedChat("UNKNOWN", "WhatsApp did not confirm the group. Look on your phone whether it is there before you make it again.");

    const conv = await this.storage.getConversationByProviderId(source.id, made.id)
      || await this.storage.upsertConversation({ sourceId: source.id, providerConversationId: made.id, kind: "group", title: subject, lastActivityAt: new Date().toISOString(), securityMode: "provider_e2ee" });
    this.appServer?.io?.emit("chat-conversation-created", conv);
    return conv;
  }

  /**
   * The messages of a chat up to now, as WhatsApp wants them named when the chat as a whole changes. A message somebody
   * else wrote in a group is left out: it would need its writer's address there, and the time is enough.
   */
  async _upToNow(conv) {
    const last = await this.storage.sqliteDb.get("SELECT provider_message_id AS id, is_from_self AS mine, sent_at AS at FROM messages WHERE conversation_id = ? AND provider_message_id IS NOT NULL ORDER BY sent_at DESC LIMIT 1", [conv.id]);
    const seconds = Math.floor(new Date(last?.at || conv.lastActivityAt || Date.now()).getTime() / 1000);
    const named = last && (last.mine || conv.kind !== "group");
    return { lastMessageTimestamp: seconds, ...(named ? { messages: [{ key: { remoteJid: conv.providerConversationId, id: last.id, fromMe: Boolean(last.mine) }, timestamp: seconds }] } : {}) };
  }

  /** The person wants to come back to this chat (Chat usage.md R2). The other people see nothing of it. */
  async markConversationUnread(conversationId) {
    const conv = await this._conversationNamed(conversationId);
    if (!conv) return refusedChat("NOT_FOUND", "This chat is not here any more.");
    if (conv.unreadCount || conv.markedUnread) return { success: true, conversation: conv };
    const conversation = await this.storage.updateConversation(conv.id, { unreadCount: -1 });
    this.appServer?.io?.emit("chat-conversation-updated", conversation);
    await this.mutationEngine?.enqueueMutation(conv.id, "mark_unread", { upTo: await this._upToNow(conv) });
    return { success: true, conversation };
  }

  /** The WhatsApp group with this id and its account, or the refusal. */
  async _groupNamed(conversationId) {
    const conv = await this._conversationNamed(conversationId);
    const source = conv && (await this.storage.getSources()).find((s) => s.id === conv.sourceId);
    if (source?.providerType !== "whatsapp" || !/@g\.us$/u.test(conv.providerConversationId || "")) return { refusal: refusedChat("NO_GROUP", "This chat is not a WhatsApp group.") };
    return { conv, source };
  }

  /** Asks WhatsApp something about a group (usage.md G1-G4), over a running connection only. Its refusal comes as an answer in words. */
  async _askGroup(conversationId, method, params, notAllowed) {
    const { refusal, conv, source } = await this._groupNamed(conversationId);
    if (refusal) return { refusal };
    const offline = () => ({ refusal: refusedChat("OFFLINE", "There is no connection to the chat service. Try again when it is back.") });
    let timer;
    try {
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out")), this.groupDeadlineMs); timer.unref?.(); });
      const answer = await Promise.race([this._askWhatsApp(source.accountId, method, { jid: conv.providerConversationId, ...params }), late]);
      return answer === undefined ? offline() : { answer, conv, source };
    } catch (error) {
      this.log.warn("WhatsApp did not do this with a group", { method, error: error?.message });
      if (chatSendFailure(error).status === "waiting") return offline();
      if (/forbidden|not-authorized|not-allowed|item-not-found/u.test(error?.message || "")) return { refusal: notAllowed };
      return { refusal: refusedChat("UNKNOWN", "WhatsApp did not confirm this. Look at the members of the group before you try again.") };
    } finally { clearTimeout(timer); }
  }

  /** Who is in a WhatsApp group now, with the names the person gave them. */
  async getGroupMembers({ conversationId }) {
    const { refusal, answer } = await this._askGroup(conversationId, "groupMembers", {}, refusedChat("NOT_IN_GROUP", "WhatsApp doesn't show who is in this group. You may not be in it any more."));
    if (refusal) return refusal;
    const names = new Map();
    const known = await (async () => (await this.appServer?.getService?.("UnifiedContactsService"))?.listContacts?.({ hasPhone: true, limit: 100_000 }))().catch(() => null);
    for (const contact of known?.contacts || []) {
      for (const phone of contact.phones || []) names.set(String(phone.valueNormalized || phone.value || "").replace(/\D/gu, ""), contactDisplayName(contact));
    }
    // `fromContacts`: the name is the person's own word for this number, not one the member gave themselves.
    const members = answer.members.map((m) => { const own = (m.phone && names.get(m.phone.replace(/\D/gu, ""))) || null; return { ...m, name: own || m.name || null, fromContacts: Boolean(own) }; });
    const label = (m) => m.name || m.phone || "";
    members.sort((a, b) => b.isSelf - a.isSelf || b.admin - a.admin || label(a).localeCompare(label(b)));
    return { success: true, members, isAdmin: members.some((m) => m.isSelf && m.admin) };
  }

  /** What WhatsApp answered for each person; `success` only when it took everyone. */
  _groupResults(answer, asked, words) {
    const answers = Array.isArray(answer) ? answer : [];
    const results = asked.map((who) => {
      // By address only: the order of the answers says nothing. One answer to one question needs no name.
      const own = answers.find((r) => r?.jid === who.address || r?.also?.includes(who.address)) || (asked.length === 1 && answers.length === 1 ? answers[0] : null);
      const status = String(own?.status || "");
      if (status === "200") return { ...who.shown, success: true };
      if (!status) return { ...who.shown, success: false, code: "UNKNOWN", error: "WhatsApp did not confirm this for {name}. Look at the members of the group before you try again.", values: { name: who.name } };
      return { ...who.shown, success: false, code: status, error: words[status] || words.other, values: { name: who.name } };
    });
    const refused = results.find((r) => !r.success);
    return refused ? { success: false, code: refused.code, error: refused.error, values: refused.values, results } : { success: true, results };
  }

  async addGroupMembers({ conversationId, phones }) {
    const { refusal: noGroup, source } = await this._groupNamed(conversationId);
    if (noGroup) return noGroup;
    const region = await this._homeRegion(source.accountId), numbers = phones.map((phone) => ({ phone, ...normalizePhoneIdentity(phone, region) }));
    const wrong = numbers.find((n) => n.kind !== "phone");
    if (wrong) return refusedChat("BAD_NUMBER", "{number} is not a complete phone number. Write it with its country code, like +44 20 7946 0958.", { number: wrong.phone });
    // All at once: each check has its own five seconds, and the change must not go out minutes later.
    const found = await Promise.all(numbers.map((n) => this._onWhatsApp(source.accountId, n.canonical))), asked = new Map();
    if (found.includes(null)) return refusedChat("NOT_ON_WHATSAPP", "{number} is not on WhatsApp.", { number: numbers[found.indexOf(null)].phone });
    found.forEach((address, i) => { if (!asked.has(address)) asked.set(address, { address, name: phones[i], shown: { phone: phones[i] } }); });
    const { refusal, answer } = await this._askGroup(conversationId, "groupParticipantsUpdate", { participants: [...asked.keys()], action: "add" }, GROUP_ADMINS_ONLY);
    return refusal || this._groupResults(answer, [...asked.values()], {
      403: "{name} allows only their contacts to add them to groups. Send them an invitation from your phone.", 404: "{name} is not on WhatsApp.",
      408: "{name} left this group a short time ago, so WhatsApp does not let them be added now.", 409: "{name} is already in the group.", 419: "The group is full, so {name} was not added.",
      other: "WhatsApp did not add {name}."
    });
  }

  /**
   * The person agreed to a name, so it must name this member and nobody else: the name from Contacts when no other member
   * has it, the number, or the id of one without a number. A name members gave themselves can be anyone's.
   */
  async removeGroupMember({ conversationId, memberId, name }) {
    const group = await this.getGroupMembers({ conversationId });
    if (!group.success) return group;
    const member = group.members.find((m) => m.id === memberId), digits = (text) => String(text || "").replace(/\D/gu, "");
    if (!member) return refusedChat("NOT_A_MEMBER", "{name} is not in the group any more.", { name });
    const said = String(name || "").trim().toLocaleLowerCase(), alone = member.fromContacts && group.members.filter((m) => m.name?.trim().toLocaleLowerCase() === said).length === 1;
    const fits = (alone && member.name.trim().toLocaleLowerCase() === said) || (member.phone ? /^[+\d\s().-]+$/u.test(said) && digits(said) === digits(member.phone) : said === memberId.toLocaleLowerCase());
    if (!fits) return refusedChat("OTHER_NAME", "{name} does not say for certain which member is meant. Look at the members of the group and use the phone number.", { name });
    const { refusal, answer } = await this._askGroup(conversationId, "groupParticipantsUpdate", { participants: [memberId], action: "remove" }, GROUP_ADMINS_ONLY);
    return refusal || this._groupResults(answer, [{ address: memberId, name: member.name || member.phone || memberId.split("@")[0], shown: { memberId } }], {
      403: GROUP_ADMINS_ONLY.error, 404: "{name} is not in the group any more.", other: "WhatsApp did not remove {name}."
    });
  }

  /** The chat and what was written in it stay here. */
  async leaveGroup({ conversationId }) {
    const { refusal } = await this._askGroup(conversationId, "groupLeave", {}, refusedChat("NOT_IN_GROUP", "WhatsApp did not take this. You may not be in the group any more."));
    return refusal || { success: true };
  }

  async markConversationRead(id) {
    const before = await this._conversationNamed(id);
    if (!before) return CHAT_GONE;
    const conversationId = before.id;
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
        messageKeys: unreadProviderRows.map(row => row.provider_message_id),
        // The mark set by hand is taken away on the phone too; reading messages alone doesn't do that.
        ...(before?.markedUnread ? { unmark: await this._upToNow(before) } : {})
      }).catch(() => {});
    }
    return conv;
  }

  async setConversationPinned(id, isPinned) {
    const conversationId = (await this._conversationNamed(id))?.id;
    if (!conversationId) return CHAT_GONE;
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

  async pinMessage(id, messageId, duration = 604800) {
    const msg = await this.storage.getMessage(messageId), conversationId = (await this._conversationNamed(id))?.id;
    if (!msg || msg.conversationId !== conversationId) return MESSAGE_GONE;
    if (msg.deletedAt) return refusedChat("DELETED", "This message was deleted");
    if (msg.outbox) return refusedChat("UNSENT", "This message is not sent yet.");
    await this.storage.pinMessage(conversationId, messageId, msg.providerMessageId, "me", new Date().toISOString(), new Date(Date.now() + duration * 1000).toISOString());
    this.appServer?.io?.emit("chat-pin-updated", { conversationId, messageId, pinned: true });
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "pin-message", { messageId, pinned: true, duration });
    }
    return { success: true };
  }

  async unpinMessage(id, messageId) {
    const conversationId = (await this._conversationNamed(id))?.id;
    if (!conversationId) return CHAT_GONE;
    await this.storage.unpinMessage(conversationId, messageId);
    this.appServer?.io?.emit("chat-pin-updated", { conversationId, messageId, pinned: false });
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "pin-message", { messageId, pinned: false });
    }
    return { success: true };
  }

  async setConversationArchived(id, isArchived) {
    const conversationId = (await this._conversationNamed(id))?.id;
    if (!conversationId) return CHAT_GONE;
    const conv = await this.storage.updateConversation(conversationId, { isArchived });
    this.appServer?.io?.emit("chat-conversation-updated", conv);
    if (this.mutationEngine) {
      await this.mutationEngine.enqueueMutation(conversationId, "archive", { isArchived: Boolean(isArchived) });
    }
    return conv;
  }

  /** Muted for a length ("8h", "1w", "always") or until a time; without either, always (Chat usage.md Q1). */
  async setConversationMuted(conversationId, isMuted, muteUntil = null, muteFor = null) {
    const named = await this._conversationNamed(conversationId);
    if (!named) return refusedChat("NOT_FOUND", "This chat is not here any more.");
    const until = !isMuted ? null : muteFor ? endOfMute(muteFor) : muteEnd(muteUntil);
    if (isMuted && !muteFor && muteUntil && !(Date.parse(until) > Date.now())) return refusedChat("BAD_TIME", "This time is over or can't be read. Choose a later one.");
    const conv = await this.storage.updateConversation(named.id, { isMuted: Boolean(isMuted), muteUntil: until });
    this.appServer?.io?.emit("chat-conversation-updated", conv);
    await this.mutationEngine?.enqueueMutation(conv.id, "mute", { isMuted: Boolean(isMuted), muteUntil: until });
    return conv;
  }

  async setConversationBlocked(id, isBlocked) {
    const conv = await this._conversationNamed(id), conversationId = conv?.id;
    if (!conv) return CHAT_GONE;
    if (conv.kind !== "direct") return refusedChat("NOT_DIRECT", "Only a chat with one person can be blocked.");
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

  /**
   * Fetches the file of one message that is only known by name so far (docs/usage.md M1-M2): the person opened it.
   * One download at a time for a message. Not fetched: a code and the reason in words.
   */
  requestMessageMedia(messageId) {
    this._mediaFetches ||= new Map();
    if (!this._mediaFetches.has(messageId)) this._mediaFetches.set(messageId, this._fetchMedia(messageId).finally(() => this._mediaFetches.delete(messageId)));
    return this._mediaFetches.get(messageId);
  }

  async _fetchMedia(messageId) {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) throw new Error("Message not found");
    const missing = msg.parts?.find((p) => MEDIA_PARTS.has(p.kind) && !p.blobId);
    if (!missing) return { fetched: false, reason: "no missing media part" };
    const conv = await this.storage.getConversation(msg.conversationId);
    const source = (await this.storage.getSources()).find(s => s.id === conv?.sourceId);
    const no = async (code, error) => {
      if (code !== "OFFLINE") await this.storage.updateMessagePartMediaState(missing.id, { mediaState: code === "GONE" ? "expired" : "retry_wait", errorCode: code }).catch(() => {});
      return { fetched: false, code, error };
    };
    if (source?.providerType !== "whatsapp" || !msg.providerMessageId) return no("GONE", "This file is not available any more. Ask for it to be sent again.");
    let timer;
    try {
      const manager = await this.appServer?.getService?.("WhatsAppBridgeManager");
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out")), this.mediaDeadlineMs); timer.unref?.(); });
      const media = await Promise.race([manager.downloadMessageMedia(source.accountId, { providerMessageId: msg.providerMessageId }), late]);
      const stored = await this.blobStore.storeBlob(media.filePath, { mimeType: media.mimeType, originalFilename: media.fileName });
      await this.storage.upsertBlob(stored);
      await this.storage.attachBlobToMessagePart(missing.id, stored.id, { ...(missing.metadata || {}), fileName: media.fileName, mimetype: media.mimeType, fileSize: media.size });
      await this.storage.updateMessagePartMediaState(missing.id, { mediaState: "available" }).catch(() => {});
      this.appServer?.io?.emit("chat-message-updated", await this.storage.getMessage(messageId));
      return { fetched: true };
    } catch (err) {
      this.log.warn("The file of a message was not fetched", { messageId, error: err.message });
      const status = Number(err?.output?.statusCode ?? err?.status) || 0;
      if (/not connected|Cannot reach/iu.test(err.message)) return no("OFFLINE", "There is no connection to the chat service. Try again when it is back.");
      if ([404, 410].includes(status) || /not available in the current|\b(404|410)\b/iu.test(err.message)) return no("GONE", "This file is not available any more. Ask for it to be sent again.");
      return no("FAILED", "The file could not be fetched. Try again.");
    } finally { clearTimeout(timer); }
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

  _refused(code, error, values = {}) { return { success: false, code, error, values }; }

  /** The conversation with this id, or the one it became part of; also by its provider's address when that names just one. */
  async _conversationNamed(id) {
    const conv = await this.getConversation(id);
    if (conv) return conv;
    const named = (await this.storage.getConversations({ limit: 100_000, includeEmpty: true })).filter((c) => c.providerConversationId === id);
    return named.length === 1 ? named[0] : null;
  }

  /**
   * The files of a message, each copied to Chat's own store first: what is sent is what was attached, also after the
   * original was moved, changed or deleted. Throws { code: "FILE_UNREADABLE", filename } for the first that can't be read.
   */
  async _storeAttachments(media) {
    const files = [];
    for (const m of media) {
      const given = m.filePath || m.path || null;
      const filename = m.filename || m.name || (given ? path.basename(given) : "file");
      const unreadable = (cause) => Object.assign(new Error("An attached file can't be read", { cause }), { code: "FILE_UNREADABLE", filename });
      // A file that is named is the one that was approved, whatever stored file is given with it. It is read once, here.
      let blobId = given ? null : m.blobId || null, size = m.size || 0;
      if (blobId) {
        const known = await this.storage.getBlob(blobId);
        await access(known?.storagePath || "").catch((cause) => { throw unreadable(cause); });
        size = known.size || size;
      } else {
        const content = given ? null : m.buffer || (m.dataUrl ? Buffer.from(String(m.dataUrl).split(",", 2)[1] || "", "base64") : null);
        if (!given && !content) throw unreadable();
        const about = { mimeType: m.mimeType, width: m.width, height: m.height };
        const stored = given ? await this.keepFile({ ...about, filePath: given, filename }).catch((cause) => { throw cause.unreadable ? unreadable(cause) : cause; }) // a full disk is not the file's fault
          : await this.blobStore.storeBlob(content, { ...about, originalFilename: filename });
        if (!given) await this.storage.upsertBlob(stored);
        blobId = stored.id; size = stored.size;
      }
      const family = String(m.mimeType || "").split("/")[0];
      files.push({ caption: m.caption || "", part: {
        id: crypto.randomUUID(), kind: m.kind || (["image", "video", "audio"].includes(family) ? family : "document"), blobId,
        metadata: { mimeType: m.mimeType, mimetype: m.mimeType, filename, originalFilename: filename, fileName: filename, size, fileSize: size, width: m.width, height: m.height, durationMs: m.durationMs }
      } });
    }
    return files;
  }

  /**
   * One press of Send as the messages it becomes. WhatsApp takes one file in a message: several files are several
   * messages, in order, the text being the caption of the first. The text goes as a message of its own before a sound,
   * which has no caption, and when it answers another message, because only a text carries the quote.
   */
  _messagesOfOneSend(text, files, { oneFileEach, isReply }) {
    const part = (textContent) => ({ id: crypto.randomUUID(), kind: "text", textContent });
    if (!files.length) return [[part(text)]];
    if (!oneFileEach) return [[...(text ? [part(text)] : []), ...files.map((f) => f.part)]];
    const alone = Boolean(text) && (isReply || ["audio", "voice"].includes(files[0].part.kind));
    return [...(alone ? [[part(text)]] : []), ...files.map((f, i) => {
      const caption = [i === 0 && !alone ? text : "", f.caption].filter(Boolean).join("\n");
      return [...(caption ? [part(caption)] : []), f.part];
    })];
  }

  /** A deleted chat is in the list again as soon as something is written in it. */
  async _showAgain(conv) {
    if (!conv.localHidden) return conv;
    const shown = await this.storage.updateConversation(conv.id, { localHidden: false });
    this.appServer?.io?.emit("chat-conversation-created", shown);
    return shown;
  }

  /**
   * Sends to exactly the conversation named (Chat usage.md S1-S6): stored first, then handed to the provider. `sendKey`
   * is one press of Send: asked again with the same key it answers for the same message. The answer says what is true:
   * success only once the provider took it, otherwise its status and reason, or why nothing was stored. `draftRevision`:
   * the draft this message was; it ends in the same step. Any other half-written text stays.
   */
  async sendMessage({ conversationId, text = "", media = [], replyToId = null, threadRootMessageId = null, sendKey = null, draftRevision = 0 }) {
    const conv = await this._conversationNamed(conversationId);
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);
    const source = (await this.storage.getSources()).find((s) => s.id === conv.sourceId);
    const local = !source || source.providerType === "local";
    if (!local && source.providerType !== "whatsapp") return this._refused("CANNOT_SEND", "Messages can't be sent in this conversation.");
    if (!String(text || "").trim() && !media?.length) return this._refused("EMPTY", "Write a message or attach a file first.");

    const key = sendKey || crypto.randomUUID();
    const again = await this.storage.getMessage(messageIdFor(conversationId, key, 0));
    if (again) return this.outbox.answer([again], this.outbox.lanes.get(again.conversationId) || Promise.resolve());

    let stored;
    try {
      const groups = this._messagesOfOneSend(text || "", await this._storeAttachments(media || []), { oneFileEach: !local, isReply: Boolean(replyToId) });
      const at = Date.now(), draftEnds = draftRevision ? ChatStorage.draftSent(conv.id, draftRevision) : [];
      const entries = groups.map((parts, i) => ({ parts, message: {
        id: messageIdFor(conversationId, key, i), conversationId: conv.id, sourceId: conv.sourceId, isFromSelf: true, senderIdentityId: "me", senderName: "Me",
        // WhatsApp files carry no quote.
        replyToMessageId: i === 0 && (local || parts.every((p) => p.kind === "text")) ? replyToId : null,
        threadRootMessageId, localState: local ? "local" : "waiting",
        sentAt: new Date(at + i).toISOString(), receivedAt: new Date(at + i).toISOString()
      } }));
      if (local) {
        // Nobody else is in a conversation that exists only here: the message is stored, not sent.
        const messages = await this.storage.saveNewMessages(entries, draftEnds);
        for (const message of messages) this.appServer?.io?.emit("chat-message-added", message);
        stored = { messages, done: Promise.resolve() };
      } else stored = await this.outbox.submit(entries, draftEnds);
    } catch (error) {
      this.log.warn("A message was not stored, so it was not sent", { code: error?.code, error: error?.message });
      if (error?.code === "FILE_UNREADABLE") return this._refused("FILE_UNREADABLE", "{file} can't be read, so nothing was sent.", { file: error.filename });
      return this._refused("NOT_STORED", "The message could not be saved on this computer, so it was not sent.");
    }
    await this._showAgain(conv).catch((error) => this.log.warn("A deleted chat could not be shown again", { error: error?.message }));
    if (draftRevision) void this._draftChanged(conv.id);
    return this.outbox.answer(stored.messages, stored.done);
  }

  /** What hands one stored message to its provider. Throws a coded reason when it can't be sent at all. */
  async _prepareSend(message) {
    const refuse = (code, filename) => { throw Object.assign(new Error(`Chat message can't be sent: ${code}`), { code, filename }); };
    const conv = await this.storage.getConversation(message.conversationId);
    const source = (await this.storage.getSources()).find((s) => s.id === conv?.sourceId);
    if (!source) refuse("ACCOUNT_REMOVED");
    if (source.providerType !== "whatsapp" || !WHATSAPP_ADDRESS.test(conv.providerConversationId || "")) refuse("CANNOT_SEND");
    const bridge = await this.appServer?.getService?.("WhatsAppBridgeManager");
    if (!bridge) throw new Error("WhatsApp bridge manager unavailable");

    const text = message.parts.find((p) => p.kind === "text")?.textContent || "";
    const files = message.parts.filter((p) => p.kind !== "text");
    if (files.length > 1) refuse("EARLIER_FILES");
    const [file] = files;
    const name = file?.metadata?.filename || file?.metadata?.originalFilename || "file";
    const filePath = file && (await this.storage.getBlob(file.blobId))?.storagePath;
    if (file) await access(filePath || "").catch(() => refuse("ATTACHMENT_MISSING", name));
    const quoted = message.replyToMessageId ? await this.storage.getMessage(message.replyToMessageId) : null;
    const to = { conversationId: conv.providerConversationId };
    return {
      deadlineMs: file ? 10 * 60_000 : 60_000,
      allocateId: async () => {
        await bridge.ensureBridge?.(source.accountId);
        return bridge.allocateMessageId(source.accountId);
      },
      send: (messageId) => file
        ? bridge.sendMedia(source.accountId, { ...to, type: file.kind === "file" ? "document" : file.kind, filePath, caption: text, fileName: name, mimetype: file.metadata?.mimeType, messageId })
        : bridge.sendMessage(source.accountId, { ...to, text, quotedMessageId: quoted?.providerMessageId || null, messageId })
    };
  }

  // --- MESSAGES THAT ARE NOT SENT YET ---

  /** The files a call sends, by the name they arrive with, their real size, and `from` when they had another name: those given, or those of a message that is sent again. */
  async filesThatGo({ media = null, messageId = null } = {}) {
    const kept = async (name, blobId) => {
      // A file that came without a name has the store's own as its first one: that says nothing to anybody.
      const blob = await this.storage.getBlob(blobId), first = blob?.originalFilename;
      const from = first && !(blob.sha256 && first.startsWith(blob.sha256)) ? first : null;
      return { name, sizeBytes: blob?.size ?? null, ...(from && from !== name ? { from } : {}) };
    };
    if (!messageId) return Promise.all((media || []).map(async (m) => {
      const given = m?.filePath || m?.path || null, name = m?.filename || m?.name || (given ? path.basename(given) : "file");
      if (given) return fileAt(given, name);
      if (m?.blobId) return kept(name, m.blobId);
      return { name, sizeBytes: m?.dataUrl ? Buffer.byteLength(String(m.dataUrl).split(",", 2)[1] || "", "base64") : m?.buffer?.length ?? null };
    }));
    const parts = ((await this.storage.getMessage(messageId))?.parts || []).filter((part) => part.blobId);
    return Promise.all(parts.map((part) => kept(part.metadata?.filename || "file", part.blobId)));
  }

  async getUnsentMessages(conversationId = null) { return this.outbox.list(conversationId); }
  async retryMessage(messageId, { sendAgain = false } = {}) { return this.outbox.retry(messageId, { sendAgain }); }
  async markMessageSent(messageId) { return this.outbox.markSent(messageId); }

  async editMessage(messageId, newText) {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) return MESSAGE_GONE;
    if (!msg.isFromSelf) return refusedChat("NOT_YOURS", "Only your own messages can be edited.");
    if (msg.deletedAt) return refusedChat("DELETED", "This message was deleted");
    if (!newText?.trim()) return refusedChat("EMPTY", "Write the new text, or delete the message.");
    // Nobody has an unsent message yet: only what will be sent changes.
    if (msg.outbox) {
      const res = await this.outbox.hold(messageId, async () => { await this.storage.replaceMessageText(messageId, newText, null); return { success: true }; }, { states: "'waiting', 'failed'" });
      return res.success ? this.storage.getMessage(messageId) : res;
    }

    // Only the text changes; photos, videos and files stay (Chat usage.md, Behaviour > Deletes and edits made
    // elsewhere: "Editing your own message in Chat"). saveMessage() would replace every part with the text alone.
    const updated = await this.storage.replaceMessageText(messageId, newText);

    this.appServer?.io?.emit("chat-message-updated", updated);

    if (this.mutationEngine) {
      this._changeMessage(msg, "edit", { messageId, newText }).catch(() => {});
    }
    return updated;
  }

  /** Passes a change of a message on. What names it at the chat service goes along: the person may take it out here first. */
  _changeMessage(msg, operation, payload) {
    return this.mutationEngine.enqueueMutation(msg.conversationId, operation, this._naming(msg, payload));
  }

  _naming(msg, payload) { return { messageId: msg.id, ...payload, sent: { providerMessageId: msg.providerMessageId, isFromSelf: msg.isFromSelf } }; }

  /** Takes a message out here for good: also its files, and history doesn't bring it back. `also`: steps that belong to it. */
  async _removeHere(msg, also = []) {
    const removed = await this.storage.removeMessage(msg.id, msg.providerMessageId ? [ChatStorage.removedMark(msg.conversationId, msg.providerMessageId, msg.sentAt), ...also] : []);
    if (!removed) return null;
    this.appServer?.io?.emit("chat-message-removed", { id: msg.id, conversationId: removed.conversationId });
    if (removed.conversation) this.appServer?.io?.emit("chat-conversation-updated", removed.conversation);
    await this._removeFiles(await this.storage.forgetUnusedFiles(ChatStorage.filesOf(msg.parts)));
    return removed;
  }

  async _removeFiles(files) {
    for (const file of files) await rm(file, { force: true }).catch((error) => this.log.warn("A file of a deleted message could not be removed", { error: error?.message }));
  }

  /** Empties a chat for the person, here and on their phone; the others keep their messages (Chat usage.md D5). */
  clearConversation(conversationId) { return this._clearFor(conversationId, { hide: false }); }
  /** The same, and the chat leaves the list until something new is written in it. */
  deleteConversation(conversationId) { return this._clearFor(conversationId, { hide: true }); }

  async _clearFor(conversationId, { hide }) {
    const conv = await this._conversationNamed(conversationId);
    if (!conv) return refusedChat("NOT_FOUND", "This chat is not here any more.");
    if ((await this.outbox.list(conv.id)).length) return refusedChat("UNSENT", "A message in this chat is not sent yet. Delete it or send it first.");
    // Stored in one step with the change here: whatever happens next, the phone is told.
    const forPhone = ChatStorage.mutationStep(ChatMutationEngine.mutation(conv.id, hide ? "delete_chat" : "clear_chat", { upTo: await this._upToNow(conv) }));
    const { conversation, files } = await this.storage.clearConversation(conv.id, { hide, also: [forPhone] });
    this.appServer?.io?.emit("chat-conversation-cleared", { conversationId: conv.id });
    if (hide) {
      this.appServer?.io?.emit("chat-conversation-deleted", { conversationId: conv.id });
      await this._draftChanged(conv.id);
    } else this.appServer?.io?.emit("chat-conversation-updated", conversation);
    this.mutationEngine?.triggerLane(conv.id);
    await this._removeFiles(files);
    return { success: true, conversationId: conv.id };
  }

  async deleteMessage(messageId, { onlyForMe = false } = {}) {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) return MESSAGE_GONE;
    // Nobody has an unsent message yet: it is taken back and leaves no trace.
    if (msg.outbox) {
      const res = await this.outbox.discard(messageId);
      if (!res.success) return res;
      this.appServer?.io?.emit("chat-message-removed", { id: messageId, conversationId: msg.conversationId });
      if (res.conversation) this.appServer?.io?.emit("chat-conversation-updated", res.conversation);
      return res;
    }
    if (onlyForMe) {
      const at = Math.floor(new Date(msg.sentAt).getTime() / 1000);
      await this._removeHere(msg, [ChatStorage.mutationStep(ChatMutationEngine.mutation(msg.conversationId, "delete_for_me", this._naming(msg, { at })))]);
      this.mutationEngine?.triggerLane(msg.conversationId);
      return { success: true, removed: messageId };
    }
    if (!msg.isFromSelf) return refusedChat("NOT_YOURS", "Only your own messages can be deleted for everyone.");

    const updated = await this.storage.updateMessage(messageId, {
      deletedAt: new Date().toISOString(),
      localState: "received"
    });

    this.appServer?.io?.emit("chat-message-updated", updated);

    if (this.mutationEngine) {
      this._changeMessage(msg, "delete", { messageId }).catch(() => {});
    }
    return updated;
  }

  // --- REACTIONS ---

  async addReaction(messageId, reactionText, identityId = "me") {
    const msg = await this.storage.getMessage(messageId);
    if (!msg) return MESSAGE_GONE;
    if (msg.deletedAt) return refusedChat("DELETED", "This message was deleted");
    if (msg.outbox) return refusedChat("UNSENT", "This message is not sent yet.");
    await this.storage.addReaction({
      messageId,
      identityId,
      reaction: reactionText
    });

    this.appServer?.io?.emit("chat-reaction-added", { messageId, reactionText, identityId });

    if (this.mutationEngine) {
      this._changeMessage(msg, "react", { messageId, reactionText }).catch(() => {});
    }
    return { success: true };
  }

  async removeReaction(messageId, reactionText, identityId = "me") {
    const msg = await this.storage.getMessage(messageId);
    if (!msg?.reactions?.some((r) => r.identityId === identityId && r.reaction === reactionText)) return refusedChat("NOT_FOUND", "This reaction is not here any more.");
    await this.storage.removeReaction(messageId, identityId, reactionText);
    this.appServer?.io?.emit("chat-reaction-removed", { messageId, reactionText, identityId });

    if (this.mutationEngine) {
      this._changeMessage(msg, "unreact", { messageId, reactionText }).catch(() => {});
    }
    return { success: true };
  }

  // --- VOICE MESSAGES ---

  /** The files of Chat for its pages: by the name of the messenger's own copy, or by the id a message has for its file, which only this service can turn into a file. */
  _serveFiles(fileServer) {
    const FILE_CACHE = "private, max-age=86400"; // as the account's other files (session/OwnFiles.js)
    if (!fileServer?.registerHandler) return;
    fileServer.registerHandler("/api/chat/media/:filename", { access: "session", bytes: "remote" }, async (req, res) => {
      const file = await this.blobStore.mediaFile(req.params?.filename);
      if (file) return res.set("Cache-Control", FILE_CACHE).sendFile(file);
      return res.status(404).send("Media file not found");
    });

    fileServer.registerHandler("/api/blobs/:id", { access: "session", bytes: "remote" }, async (req, res) => {
      const id = req.params?.id;
      if (!id) return res.status(400).send("Blob ID required");
      const blob = await this.storage.getBlob(id);
      if (blob && blob.storagePath) {
        if (await fileExistsSafe(blob.storagePath)) {
          return res.set("Cache-Control", FILE_CACHE).sendFile(blob.storagePath);
        }
      }
      return res.status(404).send("Blob not found");
    });
  }

  /** Makes a recording a file for the message box (Chat usage.md V1-V4). Sends nothing. */
  async saveVoiceNote({ data, durationMs = null, recordingId = null }) {
    const saved = await this._storeVoice(Buffer.from(String(data || ""), "base64"), durationMs);
    if (saved.success && recordingId) saved.file.recordingId = recordingId;
    // Its pieces stay until the page says that the message box has the file.
    if (saved.success && recordingId) await this.voicePieces.finished(recordingId, saved.file).catch((error) => this.log.warn("A finished recording was not noted", { error: error?.message }));
    return saved;
  }

  async _storeVoice(recording, durationMs) {
    if (!recording.length) return this._refused("EMPTY_RECORDING", "Nothing was recorded. Check the microphone and try again.");
    if (recording.length > VOICE_NOTE.maxBytes) return this._refused("TOO_LONG", "This recording is too long to send as a voice message.");
    try {
      await this.blobStore.init();
      const voice = await (this.toVoiceNote || toVoiceNote)(recording, this.blobStore.stagingDir);
      const name = `voice-${crypto.randomUUID().slice(0, 8)}.ogg`;
      const blob = await this.blobStore.storeBlob(voice, { mimeType: VOICE_NOTE.mimeType, originalFilename: name, durationMs });
      await this.storage.upsertBlob(blob);
      return { success: true, file: { blobId: blob.id, name, mimeType: VOICE_NOTE.mimeType, kind: "voice", durationMs } };
    } catch (error) {
      this.log.warn("A voice message was not stored", { code: error?.code, error: error?.message });
      return this._refused("NOT_STORED", "The recording could not be saved. It is still here: try again.");
    }
  }

  /** Keeps what was recorded since the last piece (V5). */
  async keepVoicePiece({ recordingId, conversationId, from, durationMs, data }) {
    try {
      const kept = await this.voicePieces.keep({ id: recordingId, conversationId, from, durationMs, data: Buffer.from(data, "base64") });
      return kept ? { success: true } : { success: false, fromStart: true };
    } catch (error) {
      this.log.warn("A piece of a recording was not kept; the page still has it", { code: error?.code, error: error?.message });
      return { success: false };
    }
  }

  /**
   * Puts recordings that were cut off into the message box of their chat (V5): of one conversation, or all. One to
   * which something was added a moment ago is still being made; it is looked at again.
   */
  async takeBackRecordings({ conversationId = null, notify = false } = {}) {
    let running = false;
    for (const left of await this.voicePieces.left()) {
      const conv = left.conversationId && await this._conversationNamed(left.conversationId);
      if ((conversationId && conv?.id !== conversationId) || this._takingBack.has(left.id)) continue;
      if (left.quietMs < this.voiceQuietMs) { running = true; continue; }
      this._takingBack.add(left.id);
      try {
        if (conv && await this._takeBack(left, conv.id) && notify) await this._notifyCutOff(conv);
        await this.voicePieces.end(left.id);
      } catch (error) {
        this.log.warn("A recording that was cut off could not be offered", { code: error?.code, error: error?.message });
        if (left.quietMs > 7 * 86_400_000) await this.voicePieces.end(left.id).catch(() => {});
      } finally { this._takingBack.delete(left.id); }
    }
    if (running && !this._stopped) {
      clearTimeout(this._recordingsTimer);
      this._recordingsTimer = setTimeout(() => void this.takeBackRecordings({ conversationId, notify }).catch(() => {}), this.voiceQuietMs);
      this._recordingsTimer.unref?.();
    }
  }

  /** True when the chat's message box got the recording now. */
  async _takeBack({ id, file }, conversationId) {
    if (!file) {
      const { data, durationMs } = await this.voicePieces.read(id), saved = await this._storeVoice(data, durationMs);
      if (!saved.success) { if (saved.code === "EMPTY_RECORDING") return false; throw new Error(saved.error); }
      file = { ...saved.file, cutOff: true, recordingId: id };
      await this.voicePieces.finished(id, file);
    }
    // Finished, and perhaps already in the box, sent or thrown away: only the note about it was left.
    if (!(await this.storage.getBlob(file.blobId)) || await this.storage.blobIsSent(file.blobId)) return false;
    for (let i = 0; i < 5; i++) {
      const draft = await this.storage.getDraft(conversationId), files = draft?.attachments || [];
      const shorter = files.filter((f) => f?.cutOff && f.recordingId === id && f.blobId !== file.blobId); // offered before; more of it is here now
      if (files.some((f) => f?.blobId === file.blobId || (f?.recordingId === id && !f.cutOff))) return false;
      if ((await this.saveDraft(conversationId, draft?.text || "", draft?.replyToMessageId || null, [...files.filter((f) => !shorter.includes(f)), file], draft?.revision || 0)).success) {
        for (const { blobId } of shorter) await this.discardVoiceNote({ blobId });
        return true;
      }
    }
    throw new Error("The draft changed each time");
  }

  async _notifyCutOff({ id, title }) {
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      if (!notifications?.addNotification) return;
      const t = await serverText(this.appServer);
      await notifications.addNotification({
        title: t("Voice message kept: {name}", { name: title || "" }), body: t("The recording was cut off. What was recorded until then is in the message box."),
        icon: "bi-chat-dots-fill", appId: "org.appmage.Chat", category: "chat", data: { conversationId: id }
      });
    } catch (error) { this.log?.warn?.("The notice about a recording was not shown", { error: error?.message }); }
  }

  /** A recording that was thrown away is deleted, unless a message or a half-written one still has it. */
  async discardVoiceNote({ blobId = null, recordingId = null }) {
    if (recordingId) await this.voicePieces.end(recordingId);
    if (!blobId) return { success: true, deleted: false };
    const blob = await this.storage.getBlob(blobId);
    if (blob?.mimeType !== VOICE_NOTE.mimeType) return { success: true, deleted: false };
    const { deleted, fileUnused } = await this.storage.deleteUnusedBlob(blobId);
    if (fileUnused && blob.storagePath) await rm(blob.storagePath, { force: true });
    return { success: true, deleted };
  }

  // --- DRAFTS ---

  /** What is half-written in a conversation, with the message it answers; null when nothing is. */
  async getDraft(conversationId) {
    const conv = await this._conversationNamed(conversationId);
    const draft = conv && await this.storage.getDraft(conv.id);
    if (!draft) return null;
    const answered = draft.replyToMessageId ? await this.storage.getMessage(draft.replyToMessageId) : null;
    return { ...draft, replyTo: answered && { id: answered.id, conversationId: answered.conversationId, senderName: answered.senderName, parts: answered.parts } };
  }

  /** Saves over the draft with this revision only: what another window, or a person, wrote since is returned instead. */
  async saveDraft(conversationId, text, replyToMessageId = null, attachments = [], revision = 0) {
    const conv = await this._conversationNamed(conversationId);
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);
    // What an app names is kept as it is now: the person may send the draft much later.
    const kept = !forAnApp() ? attachments : await Promise.all((attachments || []).map(async (item) => {
      const filePath = item?.filePath || item?.path;
      if (!filePath) return item;
      const stored = await this.keepFile({ ...item, filePath });
      return { ...item, path: undefined, filePath: undefined, filename: item.filename || path.basename(filePath), blobId: stored.id };
    }));
    // The whole recording is in the draft: the file of what was offered as cut off before goes.
    const whole = new Set((kept || []).filter((f) => f?.recordingId && !f.cutOff).map((f) => f.recordingId));
    const shorter = whole.size ? ((await this.storage.getDraft(conv.id))?.attachments || []).filter((f) => f?.cutOff && whole.has(f.recordingId)) : [];
    const res = await this.storage.replaceDraft({ conversationId: conv.id, text, replyToMessageId, attachments: kept, revision });
    const draft = await this.getDraft(conv.id);
    if (!res.conflict) for (const { blobId } of shorter) await this.discardVoiceNote({ blobId }).catch((error) => this.log.warn("The file of a cut off recording was left", { error: error?.message }));
    if (res.conflict) return { success: false, conflict: true, code: "DRAFT_CHANGED", error: "Something else is half-written in this conversation. To replace it, give its revision.", draft };
    this.appServer?.io?.emit("chat-draft-changed", { conversationId: conv.id, draft });
    return { success: true, conversationId: conv.id, revision: draft?.revision || 0, draft };
  }

  async _draftChanged(conversationId) {
    const draft = await this.getDraft(conversationId).catch(() => undefined);
    if (draft !== undefined) this.appServer?.io?.emit("chat-draft-changed", { conversationId, draft });
  }

  /** Two conversations of one person become one. What waits, or is half-written, in the one that goes is in the other after it. */
  async _merge(keeperId, loserId) {
    await this.storage.mergeConversations(keeperId, loserId);
    this.appServer?.io?.emit("chat-conversation-deleted", { conversationId: loserId, mergedInto: keeperId });
    await this._draftChanged(keeperId);
    void this.outbox.drain(keeperId);
  }

  /** Reads the file that an attachment names, once, and keeps a copy in our own store: what is sent later is this copy. */
  async keepFile({ filePath, mimeType, filename, width, height }) {
    const buffer = await usingPlaces(async (places) => (await places.file(filePath)).handle.readFile()).catch((error) => {
      throw Object.assign(new Error("The attached file could not be read"), { code: error.code || "ATTACHMENT_UNREADABLE", unreadable: true });
    });
    const stored = await this.blobStore.storeBlob(buffer, { mimeType, originalFilename: filename || path.basename(filePath), width, height });
    // The name it has here: a message can call it something else, and the question before it is sent then says both.
    stored.originalFilename = path.basename(filePath);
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
        muteUntil: data.muteUntil,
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
    if (data.muteUntil !== undefined) updates.muteUntil = muteEnd(data.muteUntil);
    if (data.isBlocked !== undefined) updates.isBlocked = Boolean(data.isBlocked);
    if (data.unreadCount !== undefined && data.unreadCount !== null) {
      // WhatsApp says -1 for a chat that was marked as unread on the phone; a real count says more.
      const count = Number(data.unreadCount) || 0;
      if (count >= 0) updates.unreadCount = count;
      else if (!conv.unreadCount) updates.unreadCount = -1;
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
    // Our own message comes back under the person's other address (@lid): it stays where it was written.
    if (rawMessage.isFromSelf && !isGroup) {
      const own = await this.storage.findMessageByProviderKey?.(rawMessage.providerMessageId || rawMessage.id, sourceId);
      if (own?.isFromSelf && own.conversationId !== conv?.id) return this._ownMessageSeen(own, rawMessage);
    }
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
        if (existing.isFromSelf || rawMessage.isFromSelf) return this._ownMessageSeen(existing, rawMessage);
        return existing;
      }
    }
    if (await this.storage.wasRemoved(conv.id, providerMsgId, rawMessage.timestamp, rawMessage.isHistory)) return null;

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
        textContent: null, // a caption is the message's text, stored above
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

    // A chat that was deleted is there again with a new message (Chat usage.md D6). History only brings what is newer
    // than a deleting made here (wasRemoved above); of one made on the phone nothing is known, so there it says nothing.
    if (!rawMessage.isHistory || (conv.localHidden && await this.storage.wasCleared(conv.id))) conv = await this._showAgain(conv);
    if (!rawMessage.isHistory) {
      await this.goneChats.back(conv.sourceId, conv.id).catch(() => {});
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
          const t = await serverText(this.appServer), [sign, word] = NOTICE_WORDS[rawMessage.mediaType] || ["", "New Message"];
          const senderLabel = conv.kind === "group"
            ? `${saved?.senderName || rawMessage.senderName || t("Someone")} · ${conv.title}`
            : (conv.title || rawMessage.senderName || t("New Message"));
          const preview = rawMessage.text || `${sign} ${t(word)}`.trim();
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
              { id: "markread", label: t("Mark as read"), rpc: "ChatRpc.markConversationRead", params: { conversationId: conv.id } }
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

  /** The provider shows us our own message: it was sent, whatever the attempt itself reported. */
  _ownMessageSeen(message, { status } = {}) {
    return this.outbox.arrived(message.id, { state: status === "read" || status === "delivered" ? status : "sent" });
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
    const referencedMessage = payload.messageId ? await this.storage.getMessage(payload.messageId) || payload.sent || null : localMessage;
    const messageKey = referencedMessage?.providerMessageId || null;

    switch (operation) {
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
        if (payload.unmark) await bridgeManager.chatModify(source.accountId, { conversationId: providerConversationId, mod: { markRead: true, lastMessages: payload.unmark } });
        if (!Array.isArray(payload.messageKeys) || payload.messageKeys.length === 0) return { status: "server_acknowledged" };
        return bridgeManager.readMessages(source.accountId, {
          keys: payload.messageKeys.map(id => ({ remoteJid: providerConversationId, id, fromMe: false }))
        });
      case "delete_for_me":
        // The phone keeps a photo it saved in its own gallery (deleteMedia).
        return bridgeManager.chatModify(source.accountId, { conversationId: providerConversationId, mod: { deleteForMe: { deleteMedia: false, key: { remoteJid: providerConversationId, id: messageKey, fromMe: Boolean(referencedMessage?.isFromSelf) }, timestamp: payload.at } } });
      case "clear_chat":
        return bridgeManager.chatModify(source.accountId, { conversationId: providerConversationId, mod: { clear: true, lastMessages: payload.upTo } });
      case "delete_chat":
        return bridgeManager.chatModify(source.accountId, { conversationId: providerConversationId, mod: { delete: true, lastMessages: payload.upTo } });
      case "mark_unread":
        return bridgeManager.chatModify(source.accountId, { conversationId: providerConversationId, mod: { markRead: false, lastMessages: payload.upTo } });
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
          mod: { mute: payload.isMuted ? muteForWhatsApp(payload.muteUntil) : null }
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

  async handleMessageStatusUpdated(accountId, { providerMessageId, status }) {
    if (!providerMessageId) return;
    try {
      const message = await this._findAccountMessage(accountId, providerMessageId);
      if (!message?.isFromSelf) return;
      if (status === "failed") await this.outbox.rejected(message);
      else await this.outbox.arrived(message.id, { state: status });
    } catch (err) {
      this.log?.warn?.("A delivery state was not applied", { error: err?.message });
    }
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
        await this._removeHere(row);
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
      if (conv) await this.goneChats.reported(conv.sourceId, conv.id);
    } catch (error) {
      this.log.warn("A chat deleted on the phone could not be taken out here", { error: error?.message });
    }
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
        await this._merge(pnConv.id, lidConv.id);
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

  /** WhatsApp said again where a message's file is, or that it has it no more. `error` belongs to the file, not to the message. */
  async handleMessageMediaUpdated(accountId, { providerMessageId, error }) {
    if (!providerMessageId) return;
    try {
      const row = await this.storage.sqliteDb.get("SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN chat_sources s ON s.id = c.source_id WHERE m.provider_message_id = ? AND s.account_id = ?", [providerMessageId, accountId]);
      if (!row) return;
      if (error) {
        const gone = [404, 410].includes(Number(error.output?.statusCode ?? error.status));
        for (const part of (await this.storage.getMessage(row.id)).parts.filter((p) => MEDIA_PARTS.has(p.kind) && !p.blobId)) {
          await this.storage.updateMessagePartMediaState(part.id, { mediaState: gone ? "expired" : "retry_wait", errorCode: gone ? "GONE" : "FAILED" });
        }
      }
      this.appServer?.io?.emit("chat-message-updated", await this.storage.getMessage(row.id));
    } catch (err) { this.log.warn("What WhatsApp said about a file was not stored", { providerMessageId, error: err.message }); }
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
    this._stopped = true; clearTimeout(this._recordingsTimer);
    if (this._accountSyncTimer) clearTimeout(this._accountSyncTimer);
    this._accountSyncTimer = null;
    for (const timer of this.typingMap.values()) clearTimeout(timer);
    this.typingMap.clear();
    this.online?.stop();
    await this._outbox?.settle();
    await this.mutationEngine?.stop?.();
    await this.storage?.sqliteDb?.close?.();
    if (typeof super.destroy === "function") await super.destroy();
  }
}
