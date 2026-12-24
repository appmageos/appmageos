import { BaseService, childEnvironment, idPath } from "../../../../user-session-server/src/runtime-kit/index.js";
import { OnlineGate, withDeadline } from "../helpers/online-gate.js";
import net from "net";
import { access, mkdir, readdir, stat, rm, unlink } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";
import os from "os";
import { spawn } from "child_process";
import { EventEmitter } from "events";
import { assertMachineFeature } from "../helpers/machine-policy.js";

class WhatsAppSocketClient extends EventEmitter {
  constructor(socketPath) {
    super();
    this.socketPath = socketPath;
    this.client = null;
    this.connected = false;
    this._pendingRequests = new Map();
    this._requestId = 1;
    this._buffer = "";
    this.on("error", () => {}); // Prevent EventEmitter unhandled error exception
  }

  async connect() {
    if (!(await fileExistsSafe(this.socketPath))) {
      throw new Error(`WhatsApp socket not found: ${this.socketPath}`);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        this.client = net.createConnection({ path: this.socketPath }, () => {
          this.connected = true;
          if (!settled) { settled = true; resolve(); }
        });

        this.client.on("data", (chunk) => {
          this._buffer += chunk.toString("utf8");
          const lines = this._buffer.split("\n");
          this._buffer = lines.pop();

          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.event) {
                this.emit(msg.event, msg.data);
              } else if (msg.id && this._pendingRequests.has(msg.id)) {
                const { resolve: reqResolve, reject: reqReject } = this._pendingRequests.get(msg.id);
                this._pendingRequests.delete(msg.id);
                if (msg.error) reqReject(new Error(msg.error));
                else reqResolve(msg.result);
              }
            } catch {}
          }
        });

        this.client.on("error", (err) => {
          this.connected = false;
          this.emit("error", err);
          if (!settled) { settled = true; reject(err); }
        });

        this.client.on("close", () => {
          this.connected = false;
          this.emit("close");
        });
      } catch (err) {
        this.connected = false;
        if (!settled) { settled = true; reject(err); }
      }
    });
  }

  async call(method, params = {}) {
    if (!this.client || this.client.destroyed || !this.connected) {
      try {
        await this.connect();
      } catch (err) {
        throw new Error(`Cannot reach WhatsApp daemon for method ${method}: ${err.message}`);
      }
    }
    const id = this._requestId++;
    return new Promise((resolve, reject) => {
      this._pendingRequests.set(id, { resolve, reject });
      const payload = JSON.stringify({ id, method, params }) + "\n";
      this.client.write(payload, (err) => {
        if (err) {
          this._pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  destroy() {
    if (this.client) {
      try {
        this.client.removeAllListeners();
        this.client.end();
        this.client.destroy();
      } catch {}
      this.client = null;
    }
  }
}

export default class WhatsAppBridgeManager extends BaseService {
  constructor(appServer) {
    super(appServer);
    this._bridges = new Map(); // accountId -> { client, process, socketPath }
    this._bridgeStarts = new Map();
    this._incomingQueues = new Map();
    this._accountsAwaitingHistory = new Set();
    this._locallyRemovedAccounts = new Set();
    // Only an account created by an explicit pairing request may insert a new
    // registry entry. This prevents late events from a removed bridge from
    // resurrecting an account after its local credentials were deleted.
    this._pairingAccounts = new Set();
    // Accounts that showed a QR code since they last connected. WhatsApp gives a code only to a link that doesn't exist
    // yet, so a connection after it is one a person has just linked; any other is the link that was there before.
    this._qrShown = new Set();
    this.unifiedChatService = null;
  }

  // Confirmed live 2026-09-02 as a real contributor to a ~15s stall on every
  // logout (which then blocks the NEXT login, since systemd won't start a
  // fresh user-session-server@1000.service until the old one's whole cgroup
  // -- not just its main PID -- is empty): this service previously had NO
  // destroy() at all. Each account's spawned bridge-server.js child (its
  // own bun process) was never explicitly told to exit, so it only died if
  // systemd's own cgroup-wide SIGTERM happened to reach it directly and it
  // handled that correctly -- it doesn't, so it lingered as an orphan until
  // systemd's stop-sigterm timeout finally force-killed the whole cgroup.
  // SIGTERM first, escalate to SIGKILL after a short grace, and actually
  // wait for the exit event so this returns only once the child is
  // confirmed gone rather than firing-and-hoping.
  async _killBridgeProcess(proc) {
    if (!proc || proc.killed || proc.exitCode !== null) return;
    await new Promise(resolve => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; resolve(); };
      proc.once("exit", finish);
      try { proc.kill("SIGTERM"); } catch { finish(); return; }
      setTimeout(() => {
        if (settled) return;
        try { proc.kill("SIGKILL"); } catch {}
        finish();
      }, 1500);
    });
  }

  /** Tell every running bridge whether the machine is online (pause or reconnect now). */
  async _relayNetwork(online) {
    await Promise.all(Array.from(this._bridges.entries()).map(([accountId, bridge]) => this._sendNetwork(accountId, bridge.client, online)));
  }

  async _sendNetwork(accountId, client, online) {
    try {
      await withDeadline(client.call("setNetwork", { online }), 5000, "setNetwork");
    } catch (err) {
      this.log.debug?.(`[WhatsAppBridgeManager] Network state not relayed to ${accountId}: ${err.message}`);
    }
  }

  async destroy() {
    this.online?.stop();
    await Promise.all(Array.from(this._bridges.values()).map(async bridge => {
      try { bridge.client?.destroy?.(); } catch {}
      await this._killBridgeProcess(bridge.process);
    }));
    this._bridges.clear();
  }

  async onServerStart() {
    this.online = new OnlineGate(this.appServer, {
      onOnline: () => this._relayNetwork(true),
      onOffline: () => this._relayNetwork(false),
      log: this.log,
    }).start();
    this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
    const userAccountService = await this.appServer?.getService?.("UserAccountService");
    const activeAccountIds = new Set();

    if (userAccountService) {
      const accounts = await Promise.resolve(userAccountService.listAccounts?.() || []).catch(() => []);
      for (const acc of (Array.isArray(accounts) ? accounts : [])) {
        if (acc?.providerId === "whatsapp" && acc?.health === "connected") {
          activeAccountIds.add(acc.id);
        }
      }
    }

    // The account registry is authoritative. Credential folders are private
    // implementation state, not accounts: rediscovering them resurrected
    // locally removed sessions and ran multiple bridges for the same number.

    for (const accountId of activeAccountIds) {
      this.log.info(`[WhatsAppBridgeManager] Boot auto-reconnect: resuming bridge for account ${accountId}`);
      this.ensureBridge(accountId).then(async bridge => {
        try {
          await bridge.client.call("connect");
          await this._syncInitialWhatsAppChats(accountId);
        } catch (err) {
          this.log.warn(`[WhatsAppBridgeManager] Auto-connect socket call failed for ${accountId}: ${err.message}`);
        }
      }).catch(err => {
        this.log.error(`[WhatsAppBridgeManager] Failed to spawn bridge daemon for ${accountId}: ${err.message}`);
      });
    }
  }

  async getChats(accountId) {
    try {
      const bridge = await this.ensureBridge(accountId);
      const res = await bridge.client.call("getChats");
      return res || [];
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] getChats failed for ${accountId}: ${err.message}`);
      return [];
    }
  }

  async _discoverLocalWhatsAppThreads(accountId) {
    try {
      const dataDir = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
      const waAuthDir = idPath(path.join(dataDir, "appmage", "whatsapp"), accountId);
      if (!(await fileExistsSafe(waAuthDir))) return;

      if (!this.unifiedChatService) {
        this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
      }
      if (!this.unifiedChatService) return;

      const contactsService = await this.appServer?.getService?.("UnifiedContactsService");
      const contactsMap = new Map();
      if (contactsService) {
        const allContacts = await contactsService.getContacts().catch(() => []);
        for (const c of allContacts) {
          if (c.displayName && c.phones) {
            for (const p of c.phones) {
              const num = (p.valueNormalized || p.value || "").replace(/[^0-9]/g, "");
              if (num) contactsMap.set(num, c.displayName);
            }
          }
        }
      }

      const files = await readdir(waAuthDir);
      for (const file of files) {
        let timestamp = null;
        try {
          const fileStat = await stat(path.join(waAuthDir, file));
          timestamp = stat.mtime.toISOString();
        } catch {}

        // Direct chats from lid mappings
        if (file.startsWith("lid-mapping-") && file.endsWith(".json") && !file.includes("_reverse")) {
          const rawNum = file.replace("lid-mapping-", "").replace(".json", "");
          const phone = `+${rawNum}`;
          const jid = `${rawNum}@s.whatsapp.net`;
          const displayName = contactsMap.get(rawNum) || phone;
          await this.unifiedChatService.ensureExternalConversation(accountId, {
            id: jid,
            name: displayName,
            phone,
            timestamp
          }).catch(() => {});
        }
        // Groups from sender keys
        if (file.startsWith("sender-key-") && file.includes("@g.us")) {
          const match = file.match(/sender-key-([^@]+@g\.us)/);
          if (match && match[1]) {
            const groupJid = match[1];
            await this.unifiedChatService.ensureExternalConversation(accountId, {
              id: groupJid,
              name: "WhatsApp Group",
              isGroup: true,
              timestamp
            }).catch(() => {});
          }
        }
      }
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] _discoverLocalWhatsAppThreads error: ${err.message}`);
    }
  }

  async _syncInitialWhatsAppChats(accountId) {
    try {
      if (!this.unifiedChatService) {
        this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
      }
      if (!this.unifiedChatService) return;

      // Reconcile the conversation LIST from the bridge's durable chat store
      // (a pure read). Message CONTENT is delivered by the event pipeline
      // (messaging-history.set embedded chat.messages + messages.upsert), not
      // pulled per-chat here -- that used to be ~1200 provider RPCs on open.
      const chats = await this.getChats(accountId);
      for (const chat of (Array.isArray(chats) ? chats : [])) {
        if (!chat.id || chat.id.includes("@broadcast") || chat.id.includes("@newsletter")) continue;
        await this.unifiedChatService.ensureExternalConversation(accountId, {
          id: chat.id,
          providerConversationIdAlt: chat.providerConversationIdAlt || null,
          name: chat.name,
          waContactName: chat.waContactName || null,
          pushName: chat.pushName || null,
          groupSubject: chat.groupSubject || null,
          verifiedBizName: chat.verifiedBizName || null,
          phone: chat.id.includes("@s.whatsapp.net") ? `+${chat.id.split("@")[0].split(":")[0]}` : null,
          isGroup: chat.isGroup || chat.id.includes("@g.us"),
          unreadCount: chat.unreadCount ?? 0,
          timestamp: chat.timestamp,
          isArchived: Boolean(chat.isArchived),
          isPinned: Boolean(chat.isPinned),
          pinnedRank: chat.pinnedRank || 0,
          isMuted: Boolean(chat.isMuted),
          muteUntil: chat.muteUntil || null,
          isBlocked: Boolean(chat.isBlocked),
          photoUrl: chat.photoUrl || null
        }).catch(() => {});
      }
      this.appServer?.io?.emit("chat-conversations-refresh", { accountId });
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] _syncInitialWhatsAppChats error for ${accountId}: ${err.message}`);
    }
  }

  async onServerStop() {
    this.log.info(`[WhatsAppBridgeManager] Server stop: terminating ${this._bridges.size} active bridge(s)`);
    for (const [accountId] of this._bridges) {
      await this.stopBridge(accountId);
    }
  }

  getSocketPath(accountId) {
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
    return idPath(path.join(runtimeDir, "appmage", "whatsapp"), accountId, ".sock");
  }

  async ensureBridge(accountId) {
    const existing = this._bridges.get(accountId);
    if (existing && (await fileExistsSafe(existing.socketPath))) return existing;
    if (existing) {
      existing.client?.destroy?.();
      this._bridges.delete(accountId);
    }
    if (this._bridgeStarts.has(accountId)) return this._bridgeStarts.get(accountId);
    const start = this._ensureBridge(accountId).finally(() => this._bridgeStarts.delete(accountId));
    this._bridgeStarts.set(accountId, start);
    return start;
  }

  async _ensureBridge(accountId) {

    const socketPath = this.getSocketPath(accountId);
    const socketDir = path.dirname(socketPath);
    if (!(await fileExistsSafe(socketDir))) {
      await mkdir(socketDir, { recursive: true, mode: 0o700 });
    }

    // Spawn isolated bridge process if not already running via systemd
    let bridgeProcess = null;
    if (!(await fileExistsSafe(socketPath)) && !this.appServer?.isTestEnvironment) {
      const candidatePaths = [
        path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../whatsapp-bridge/src/bridge-server.js"),
        path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../../apps/whatsapp-bridge/src/bridge-server.js"),
        "/usr/share/appmage/web-runtime/apps/whatsapp-bridge/src/bridge-server.js"
      ];
      let bridgeScript = null;
      for (const p of candidatePaths) {
        if (await fileExistsSafe(p)) {
          bridgeScript = p;
          break;
        }
      }

      let bridgeBinary = "node";
      const binCandidates = [
        process.env.APPMAGE_BUN_BIN,
        process.execPath,
        "/usr/bin/bun",
        "/usr/lib/appmage/runtime/bun-avx2",
        "/usr/lib/appmage/runtime/bun-baseline"
      ].filter(Boolean);
      for (const bin of binCandidates) {
        if (await fileExistsSafe(bin)) {
          bridgeBinary = bin;
          break;
        }
      }
      if (bridgeScript && (await fileExistsSafe(bridgeScript))) {
        this.log.info(`[WhatsAppBridgeManager] Spawning sandboxed daemon for account ${accountId} (script=${bridgeScript}) at ${socketPath}`);
        bridgeProcess = spawn(bridgeBinary, [bridgeScript, "--account", accountId, "--socket", socketPath], {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: childEnvironment({ NODE_ENV: "production" })
        });
        bridgeProcess.stderr?.on("data", (data) => {
          this.log.warn(`[WhatsAppBridgeManager:daemon:${accountId}] ${data.toString()}`);
        });
        bridgeProcess.on("error", (err) => {
          this.log.error(`[WhatsAppBridgeManager:daemon:${accountId}] Spawn error: ${err.message}`);
        });
        bridgeProcess.unref?.();
      }

      // Wait for socket readiness (up to 3 seconds)
      // Cold start (baileys import + auth-state load + provider-store open)
      // can take several seconds on a busy disk right after a sync.
      for (let i = 0; i < 100; i++) {
        if (await fileExistsSafe(socketPath)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      if (!(await fileExistsSafe(socketPath))) {
        try { bridgeProcess?.kill?.("SIGTERM"); } catch {}
        throw new Error(`WhatsApp daemon did not create its socket: ${socketPath}`);
      }
    }

    const client = new WhatsAppSocketClient(socketPath);
    try {
      if (await fileExistsSafe(socketPath)) {
        await client.connect();
        this.log.info(`[WhatsAppBridgeManager] Connected to socket: ${socketPath}`);
      }
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] Direct socket connection to ${socketPath} failed: ${err.message}`);
      // A daemon from the previous session may remove its socket after our
      // existence check. Treat that as stale runtime state and perform one
      // real spawn attempt instead of leaving the account falsely healthy.
      if (!bridgeProcess && !this.appServer?.isTestEnvironment) {
        client.destroy();
        try { if (await fileExistsSafe(socketPath)) await unlink(socketPath); } catch {}
        return this._ensureBridge(accountId);
      }
    }

    // A bridge started while offline waits for the network instead of retrying.
    if (this.online?.offline) await this._sendNetwork(accountId, client, false);

    // Attach event relays
    client.on("qr-update", (data) => {
      this.log.info(`[WhatsAppBridgeManager] QR update received for account ${accountId}`);
      this._qrShown.add(accountId);
      this.appServer?.io?.emit("whatsapp-qr-update", { accountId, ...data });
    });

    client.on("connection-state", (data) => {
      this.log.info(`[WhatsAppBridgeManager] Connection state transition for ${accountId}: status=${data.status}, user=${data.user?.phone || data.user?.id || 'none'}`);
      this.appServer?.io?.emit("whatsapp-connection-state", { accountId, ...data });
      if (data.status === "connected" && data.user) {
        this._accountsAwaitingHistory.add(accountId);
        this._handleBridgeConnected(accountId, data.user);
      } else if (data.status === "disconnected" || data.status === "logged_out") {
        this._accountsAwaitingHistory.delete(accountId);
        this._handleBridgeDisconnected(accountId, data);
      }
    });

    client.on("message-received", (rawMsg) => {
      this._enqueueForAccount(accountId, () => this._handleIncomingMessage(accountId, rawMsg));
    });

    client.on("message-status-updated", async (data) => {
      try {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        if (this.unifiedChatService) {
          await this.unifiedChatService.handleMessageStatusUpdated(accountId, data);
        }
      } catch {}
    });

    // Same per-account queue as message-received: an edit or delete that arrives right after its message is
    // applied after that message is stored, not dropped (Chat usage.md, Behaviour > Order).
    client.on("message-edited", (data) => {
      this._enqueueForAccount(accountId, async () => {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        await this.unifiedChatService?.handleMessageEdited(accountId, data);
      });
    });

    // Same per-account queue as message-received: an edit or delete that arrives right after its message is
    // applied after that message is stored, not dropped (Chat usage.md, Behaviour > Order).
    client.on("message-deleted", (data) => {
      this._enqueueForAccount(accountId, async () => {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        await this.unifiedChatService?.handleMessageDeleted(accountId, data);
      });
    });

    client.on("message-reaction", async (data) => {
      try {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        if (this.unifiedChatService) {
          await this.unifiedChatService.handleMessageReaction(accountId, data);
        }
      } catch {}
    });

    client.on("message-media-updated", async (data) => {
      try {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        if (this.unifiedChatService) {
          await this.unifiedChatService.handleMessageMediaUpdated(accountId, data);
        }
      } catch {}
    });

    client.on("presence-updated", (data) => {
      this.appServer?.io?.emit("chat-presence-updated", { accountId, ...data });
    });

    client.on("chat-received", async (chat) => {
      try {
        if (!this.unifiedChatService) {
          this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        }
        if (this.unifiedChatService) {
          await this.unifiedChatService.ensureExternalConversation(accountId, chat);
        }
      } catch (err) {
        this.log.warn(`[WhatsAppBridgeManager] Error handling chat-received for ${accountId}: ${err.message}`);
      }
    });

    client.on("chat-deleted", async (data) => {
      try {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        if (this.unifiedChatService) {
          await this.unifiedChatService.handleChatDeleted(accountId, data);
        }
      } catch {}
    });

    let photoContactsSyncTimer = null;
    client.on("contact-picture-updated", async (data) => {
      try {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        if (this.unifiedChatService) {
          await this.unifiedChatService.handleContactPictureUpdated(accountId, data);
        }
        if (!photoContactsSyncTimer) {
          photoContactsSyncTimer = setTimeout(async () => {
            photoContactsSyncTimer = null;
            const contactsService = await this.appServer?.getService?.("UnifiedContactsService");
            await contactsService?.syncSource?.(accountId).catch(() => {});
          }, 5 * 60_000);
          photoContactsSyncTimer?.unref?.();
        }
      } catch {}
    });

    client.on("identity-mapping-updated", async ({ lid, pn }) => {
      try {
        if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        await this.unifiedChatService?.handleIdentityMappingUpdated?.(accountId, { lid, pn });
      } catch (err) {
        this.log.warn(`[WhatsAppBridgeManager] Identity mapping update failed for ${accountId}: ${err.message}`);
      }
    });

    client.on("history-sync-progress", data => {
      this.appServer?.io?.emit("chat-history-sync-progress", { accountId, ...data });
      Promise.resolve(this.appServer?.getService?.("UnifiedChatService")).then(async service => {
        if (!service) return;
        await service.handleHistorySyncProgress?.(accountId, data);
      }).catch(() => {});
    });

    client.on("history-sync-status", data => {
      this.appServer?.io?.emit("chat-history-sync-status", { accountId, ...data });
      Promise.resolve().then(async () => {
        const service = await this.appServer?.getService?.("UnifiedChatService");
        await service?.handleHistorySyncProgress?.(accountId, data);
        // Only act on a genuine overall-complete signal from the bridge
        // (phase-aware: all observed message phases done + bootstrap
        // confirmed), not a single phase's isLatest.
        if (data.state === "complete") {
          await this._incomingQueues.get(accountId).catch(() => {});
          if (!this._historyCompleteFired?.has(accountId)) {
            (this._historyCompleteFired = this._historyCompleteFired || new Set()).add(accountId);
            this._accountsAwaitingHistory.delete(accountId);
            const contactsService = await this.appServer?.getService?.("UnifiedContactsService");
            const src = await service?._resolveWaSource?.(accountId);
            await contactsService?.syncSource?.(src?.id || accountId).catch(() => {});
            await service?.mergeDuplicateLidConversations?.(src?.id || accountId).catch(() => {});
            service?.refreshMissingAvatars?.(src?.id || accountId).catch(() => {});
            this.appServer?.io?.emit("chat-conversations-refresh", { accountId });
          }
        }
      }).catch(() => {});
    });

    client.on("group-participants-changed", (data) => {
      this.appServer?.io?.emit("chat-group-participants-changed", { accountId, ...data });
    });

    client.on("blocklist-updated", (data) => {
      this.appServer?.io?.emit("chat-blocklist-updated", { accountId, ...data });
      Promise.resolve(this.appServer?.getService?.("UnifiedChatService"))
        .then(service => service?.reconcileBlocklist?.(accountId, data.blocklist || []))
        .catch(() => {});
    });

    client.on("call-received", (data) => {
      this.appServer?.io?.emit("chat-call-received", { accountId, ...data });
    });

    let contactsUpdateDebounce = null;
    let lastSyncedCount = 0;
    let lastSyncTime = 0;
    client.on("contacts-updated", (data) => {
      if (this._accountsAwaitingHistory.has(accountId)) return;
      const count = data?.count || 0;
      const now = Date.now();
      if (count === lastSyncedCount && now - lastSyncTime < 10 * 60 * 1000) {
        return;
      }
      this.log.info(`[WhatsAppBridgeManager] Contacts updated push event received for account ${accountId} (count=${count})`);
      if (contactsUpdateDebounce) clearTimeout(contactsUpdateDebounce);
      contactsUpdateDebounce = setTimeout(() => {
        lastSyncedCount = count;
        lastSyncTime = Date.now();
        const unifiedContactsService = this.appServer?.getService?.("UnifiedContactsService");
        if (unifiedContactsService) {
          unifiedContactsService.syncSource(`source_${accountId}`).catch(err => {
            this.log.warn(`[WhatsAppBridgeManager] Background syncSource for ${accountId} failed: ${err.message}`);
          });
        }
      }, 10_000);
      contactsUpdateDebounce?.unref?.();
    });

    const bridgeEntry = { client, process: bridgeProcess, socketPath };
    this._bridges.set(accountId, bridgeEntry);
    return bridgeEntry;
  }

  async startPairing(accountId) {
    await assertMachineFeature("chatLinking");
    this._locallyRemovedAccounts.delete(accountId);
    this._pairingAccounts.add(accountId);
    try {
      const bridge = await this.ensureBridge(accountId);
      return await bridge.client.call("pair");
    } catch (error) {
      this._pairingAccounts.delete(accountId);
      throw error;
    }
  }

  async resetPairingLocally(accountId) {
    const bridge = await this.ensureBridge(accountId);
    return bridge.client.call("resetPairingLocally");
  }

  async getStatus(accountId) {
    try {
      const socketPath = this.getSocketPath(accountId);
      if (!(await fileExistsSafe(socketPath))) {
        return { accountId, status: "disconnected", isPaired: false };
      }
      const bridge = await this.ensureBridge(accountId);
      return await bridge.client.call("getStatus");
    } catch {
      return { accountId, status: "disconnected", isPaired: false };
    }
  }

  async logout(accountId) {
    try {
      const socketPath = this.getSocketPath(accountId);
      if (await fileExistsSafe(socketPath)) {
        const bridge = await this.ensureBridge(accountId);
        await bridge.client.call("logout").catch(() => {});
      }
    } catch {}
    await this.stopBridge(accountId);
    for (const dir of this._accountStateDirs(accountId)) {
      try { await rm(dir, { recursive: true, force: true }); } catch {}
    }
    // logout also removes the linked device -> the local chat data is stale.
    await this.removeAccount(accountId).catch(() => {});
  }

  async allocateMessageId(accountId) {
    try {
      const bridge = await this.ensureBridge(accountId);
      const res = await bridge.client.call("allocateMessageId", {});
      if (res?.messageId) return res.messageId;
    } catch {}
    const crypto = await import("crypto");
    return "3EB0" + crypto.randomBytes(18).toString("hex").toUpperCase();
  }

  async sendMessage(accountId, payload) {
    try {
      const bridge = await this.ensureBridge(accountId);
      return await bridge.client.call("sendMessage", payload);
    } catch (err) {
      if (this.appServer?.isTestEnvironment) {
        return {
          providerMessageId: `mock_wa_${Date.now()}`,
          status: "sent"
        };
      }
      throw err;
    }
  }

  async pinMessage(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("pinMessage", payload);
  }

  async sendMedia(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("sendMedia", payload);
  }

  async sendReaction(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("sendReaction", payload);
  }

  async editMessage(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("editMessage", payload);
  }

  async deleteMessage(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("deleteMessage", payload);
  }

  async readMessages(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("readMessages", payload);
  }

  async downloadMessageMedia(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return bridge.client.call("downloadMessageMedia", payload);
  }

  async sendPresence(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("sendPresence", payload);
  }

  async chatModify(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("chatModify", payload);
  }

  async updateBlockStatus(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("updateBlockStatus", payload);
  }

  async requestFullResync(accountId) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("requestFullResync", {});
  }

  async onWhatsApp(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("onWhatsApp", payload);
  }

  async createGroup(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("createGroup", payload);
  }

  async groupParticipantsUpdate(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("groupParticipantsUpdate", payload);
  }

  async groupUpdateSubject(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("groupUpdateSubject", payload);
  }

  async groupUpdateDescription(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("groupUpdateDescription", payload);
  }

  async groupInviteCode(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return await bridge.client.call("groupInviteCode", payload);
  }

  async getMessages(accountId, payload) {
    try {
      const bridge = await this.ensureBridge(accountId);
      return await bridge.client.call("getMessages", payload);
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] getMessages error for ${accountId}: ${err.message}`);
      return [];
    }
  }

  // See requestOlderHistory's own comment (bridge-server.js) -- this is the
  // real on-demand history fetch our own local-only pagination was missing.
  // Deliberately does NOT go through ensureBridge (same reasoning as
  // prioritizeConversationResend above): only useful if a live connection
  // already exists to actually ask WhatsApp with.
  async requestOlderHistory(accountId, payload) {
    const bridge = this._bridges.get(accountId);
    if (!bridge || !(await fileExistsSafe(bridge.socketPath))) return { requested: false };
    try {
      return await bridge.client.call("requestOlderHistory", payload);
    } catch {
      return { requested: false };
    }
  }

  // Deliberately does NOT go through ensureBridge -- that spawns a whole
  // new bridge process/WhatsApp connection if one isn't already running,
  // which would be a real cost to pay just because a conversation scrolled
  // into view or got opened. Only acts if a bridge is already alive; a
  // conversation with no bridge connected simply has nothing to
  // prioritize right now, which is fine (real content still arrives once
  // reconnected, in whatever order the trickle worker gets to it).
  async prioritizeConversationResend(accountId, jid) {
    const bridge = this._bridges.get(accountId);
    if (!bridge || !(await fileExistsSafe(bridge.socketPath))) return { moved: 0 };
    try {
      return await bridge.client.call("prioritizeConversation", { jid });
    } catch {
      return { moved: 0 };
    }
  }

  async getProfilePicture(accountId, payload) {
    try {
      const bridge = await this.ensureBridge(accountId);
      return await bridge.client.call("getProfilePicture", payload);
    } catch {
      return null;
    }
  }

  async getJidMap(accountId) {
    try {
      const bridge = this._bridges.get(accountId);
      if (!bridge || !(await fileExistsSafe(bridge.socketPath))) return {};
      return (await bridge.client.call("getJidMap")) || {};
    } catch {
      return {};
    }
  }

  async requestAvatar(accountId, payload) {
    try {
      const bridge = this._bridges.get(accountId);
      if (!bridge || !(await fileExistsSafe(bridge.socketPath))) return { queued: false };
      return await bridge.client.call("requestAvatar", payload);
    } catch {
      return { queued: false };
    }
  }

  async resolveDisplayName(accountId, payload) {
    try {
      const bridge = this._bridges.get(accountId);
      if (!bridge || !(await fileExistsSafe(bridge.socketPath))) return { name: null };
      return await bridge.client.call("resolveDisplayName", payload);
    } catch {
      return { name: null };
    }
  }

  async stopBridge(accountId) {
    const bridge = this._bridges.get(accountId);
    if (!bridge) return;

    try {
      await bridge.client.call("disconnect").catch(() => {});
    } catch {}

    bridge.client.destroy();
    if (bridge.process) {
      try { bridge.process.kill("SIGTERM"); } catch {}
    }
    this._bridges.delete(accountId);
  }

  // Every filesystem location a WhatsApp account's local state can live in.
  // The bridge engine keys its stateDir off os.homedir() while other code
  // used XDG_DATA_HOME -- so account removal must clean BOTH or auth dirs
  // are orphaned (confirmed live: stale wa_* dirs accumulate on re-pair).
  _accountStateDirs(accountId) {
    const dirs = new Set();
    for (const base of [os.homedir(), process.env.HOME, process.env.XDG_DATA_HOME].filter(Boolean)) {
      dirs.add(idPath(path.join(base, ".local", "share", "appmage", "whatsapp"), accountId));
      dirs.add(idPath(path.join(base, "appmage", "whatsapp"), accountId));
    }
    return [...dirs];
  }

  async removeAccount(accountId) {
    // Removing an OS account is local-only. Remote companion unlinking is a
    // separate explicit action because sock.logout() mutates WhatsApp state.
    const dirs = this._accountStateDirs(accountId); // throws on an id that is not a plain name, before anything is removed
    this._locallyRemovedAccounts.add(accountId);
    await this.stopBridge(accountId);
    for (const dir of dirs) {
      try { await rm(dir, { recursive: true, force: true }); } catch {}
    }
    const socketPath = this.getSocketPath(accountId);
    if (await fileExistsSafe(socketPath)) {
      try { await unlink(socketPath); } catch {}
    }
    // Purge this account's Unified Chat data (conversations/messages/aliases/
    // sync-state). Otherwise a re-pair layers on top of stale rows.
    await this._purgeChatData(accountId, "removeAccount");
  }

  /** Removes every Unified Chat source of this WhatsApp account (conversations, messages, aliases, sync state). */
  async _purgeChatData(accountId, reason) {
    let purged = 0;
    try {
      if (!this.unifiedChatService) this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
      const sources = await this.unifiedChatService?.storage?.getSources?.() || [];
      for (const s of sources) {
        if (s.accountId === accountId || s.id === accountId || s.id === `wa_${accountId}` || s.id === `source_${accountId}`) {
          await this.unifiedChatService.storage.purgeSource(s.id).then(() => { purged++; }).catch(err =>
            this.log.warn(`[WhatsAppBridgeManager] purgeSource ${s.id} failed: ${err.message}`));
          this.appServer?.io?.emit("chat-source-removed", { sourceId: s.id });
        }
      }
      this.appServer?.io?.emit("chat-conversations-refresh", { accountId });
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] chat purge on ${reason} failed: ${err.message}`);
    }
    return purged;
  }

  /**
   * The account now links a different WhatsApp number than before (a re-pair on the same OS account): nothing of
   * the previous number may show under the new one. Its chats and its WhatsApp contacts are removed before the new
   * number's chats are taken in, and the person is told why.
   */
  async _forgetPreviousIdentity(accountId) {
    const chats = await this._purgeChatData(accountId, "identity change");
    try {
      const contacts = await this.appServer?.getService?.("UnifiedContactsService");
      await contacts?.removeSource?.(`source_${accountId}`);
      this.appServer?.io?.emit("contacts-changed", { action: "source-removed", sourceId: `source_${accountId}` });
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] contacts purge on identity change failed: ${err.message}`);
    }
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      await notifications?.addNotification?.({
        title: "A different WhatsApp number is linked",
        text: "Chats and WhatsApp contacts from the number linked before were removed from this computer. They stay on that phone.",
        appName: "Chat", icon: "whatsapp"
      });
    } catch {}
    this.log.info(`[WhatsAppBridgeManager] ${accountId} linked a different number: removed ${chats} chat source(s) and its WhatsApp contacts from the previous one.`);
  }

  async getContacts(accountId) {
    try {
      const socketPath = this.getSocketPath(accountId);
      if (!(await fileExistsSafe(socketPath))) return [];
      const bridge = await this.ensureBridge(accountId);
      return await bridge.client.call("getContacts");
    } catch {
      return [];
    }
  }

  async _handleBridgeConnected(accountId, user) {
    try {
      if (this._locallyRemovedAccounts.has(accountId)) {
        await this.stopBridge(accountId);
        return;
      }
      const userAccountService = await this.appServer?.getService?.("UserAccountService");
      if (!userAccountService) return;
      let account = userAccountService.getAccount?.(accountId);
      if (!account && !this._pairingAccounts.has(accountId)) {
        this.log.warn(`[WhatsAppBridgeManager] Ignoring late connected event for unregistered account ${accountId}.`);
        this._locallyRemovedAccounts.add(accountId);
        await this.stopBridge(accountId);
        return;
      }
      const normalizePhone = value => String(value || "").split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
      const connectedPhone = normalizePhone(user.phone || user.id);
      // Chats go only with a link the person has just made, never at an ordinary connection or a restart: a saved number
      // that differs then is a wrong note, and is put right below.
      const justLinked = this._qrShown.has(accountId);
      const duplicates = !justLinked ? [] : (await Promise.resolve(userAccountService.listAccounts?.() || []))
        .filter(candidate => candidate?.providerId === "whatsapp" && candidate.id !== accountId && connectedPhone && normalizePhone(candidate.username) === connectedPhone);
      for (const duplicate of duplicates) {
        this.log.info(`[WhatsAppBridgeManager] Replacing stale local WhatsApp account ${duplicate.id} with ${accountId} for the same provider identity.`);
        await userAccountService.removeAccount(duplicate.id);
      }
      const previousPhone = normalizePhone(account?.username);
      if (justLinked && previousPhone && connectedPhone && previousPhone !== connectedPhone) {
        await this._forgetPreviousIdentity(accountId);
      }
      if (!account) {
        account = await userAccountService.addAccount({
          id: accountId,
          providerId: "whatsapp",
          label: user.name || "WhatsApp",
          username: user.phone || user.id,
          displayName: user.name || "WhatsApp User",
          health: "connected",
          services: {
            chat: { enabled: true, syncIntervalMinutes: 1 },
            contacts: { enabled: true, syncIntervalMinutes: 15 }
          },
          credentials: {
            accountId,
            paired: true,
            user
          }
        });
      } else {
        await userAccountService.setProviderIdentity(accountId, { username: user.phone || user.id, displayName: user.name || "WhatsApp User" });
      }
      this._qrShown.delete(accountId);
      this._pairingAccounts.delete(accountId);
      this.log.info(`[WhatsAppBridgeManager] Account ${accountId} persisted and connected successfully in UserAccountService.`);
      this.appServer?.io?.emit("online-accounts-changed", { accountId, action: "connected" });

      // Ingest real active WhatsApp chats
      const chats = await this.getChats(accountId);
      if (chats && chats.length > 0) {
        if (!this.unifiedChatService) {
          this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
        }
        if (this.unifiedChatService) {
          for (const ch of chats) {
            if (ch.id && !ch.id.includes(user.id || 'me')) {
              await this.unifiedChatService.ensureExternalConversation(accountId, ch).catch(() => {});
            }
          }
        }
      }
    } catch (err) {
      this.log.error(`[WhatsAppBridgeManager] Error handling bridge connection: ${err.message}`);
    }
  }

  async _handleBridgeDisconnected(accountId, data) {
    try {
      const userAccountService = await this.appServer?.getService?.("UserAccountService");
      if (!userAccountService) return;
      const account = userAccountService.getAccount?.(accountId);
      if (account) {
        const health = data.status === "logged_out" ? "action_required" : "disconnected";
        const statusMessage = data.error || (data.status === "logged_out" ? "Session logged out" : "Bridge disconnected");
        // Each failed reconnect reports "disconnected" again: write the accounts file and tell the
        // UI only when something changed.
        if (account.health === health && account.statusMessage === statusMessage) return;
        account.health = health;
        account.statusMessage = statusMessage;
        await userAccountService._saveAccounts?.();
        this.log.warn(`[WhatsAppBridgeManager] Account ${accountId} state updated to health=${account.health}`);
        this.appServer?.io?.emit("online-accounts-changed", { accountId, action: "state_changed", health: account.health });
      }
    } catch (err) {
      this.log.error(`[WhatsAppBridgeManager] Error handling bridge disconnection: ${err.message}`);
    }
  }

  /** Runs provider events of one account strictly in arrival order. */
  _enqueueForAccount(accountId, task) {
    const previous = this._incomingQueues.get(accountId) || Promise.resolve();
    const next = previous
      .then(task)
      .catch(err => this.log.warn(`[WhatsAppBridgeManager] Provider event failed for ${accountId}: ${err.message}`));
    this._incomingQueues.set(accountId, next);
    next.finally(() => {
      if (this._incomingQueues.get(accountId) === next) this._incomingQueues.delete(accountId);
    });
    return next;
  }

  async _handleIncomingMessage(accountId, rawMsg) {
    try {
      if (!this.unifiedChatService) {
        this.unifiedChatService = await this.appServer?.getService?.("UnifiedChatService");
      }
      if (this.unifiedChatService) {
        await this.unifiedChatService.ingestRawChat(accountId, rawMsg);
      }
    } catch (err) {
      this.log?.warn?.(`[WhatsAppBridgeManager] Error ingesting message: ${err.message}`);
    }
  }
}
