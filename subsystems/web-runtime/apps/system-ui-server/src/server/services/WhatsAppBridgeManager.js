import { BaseService, childEnvironment, idPath } from "../../../../user-session-server/src/runtime-kit/index.js";
import { OnlineGate, withDeadline } from "../helpers/online-gate.js";
import { serverText } from "../desktop/serverText.js";
import { endBridgeProcesses } from "../helpers/bridge-process.js";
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

/** The digits of a phone number or a WhatsApp address, without the device that may stand behind it. */
const digits = (value) => String(value || "").split("@")[0].split(":")[0].replace(/[^0-9]/g, "");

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
        const socket = this.client = net.createConnection({ path: this.socketPath }, () => {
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
          this._unanswered(socket);
          if (this.client !== socket) return;
          this.connected = false;
          this.emit("close");
        });
      } catch (err) {
        this.connected = false;
        if (!settled) { settled = true; reject(err); }
      }
    });
  }

  /** `number`: whose account this is for. A bridge linked with another number refuses it. */
  async call(method, params = {}, { number } = {}) {
    if (!this.client || this.client.destroyed || !this.connected) {
      try {
        await this.connect();
      } catch (err) {
        throw new Error(`Cannot reach WhatsApp daemon for method ${method}: ${err.message}`);
      }
    }
    const id = this._requestId++;
    return new Promise((resolve, reject) => {
      this._pendingRequests.set(id, { resolve, reject, socket: this.client });
      const payload = JSON.stringify({ id, method, params, number }) + "\n";
      this.client.write(payload, (err) => {
        if (err) {
          this._pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  /** Nobody answers these any more. They were handed over, so what they asked for may have happened: the error must not read as "not connected", or a message would be sent twice. */
  _unanswered(socket) {
    for (const [id, request] of this._pendingRequests) {
      if (request.socket !== socket) continue;
      this._pendingRequests.delete(id);
      request.reject(new Error("The WhatsApp bridge ended before it answered"));
    }
  }

  destroy() {
    this.connected = false;
    if (this.client) {
      this._unanswered(this.client);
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
    this.bridgeScript = null; // a test's stand-in for the bridge program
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
    this._numberUnchecked = new Set(); // connected, but not yet compared with the number that was saved
    this._lastReport = new Map(); // accountId -> what its bridge said last of the connection
    this._numberKnown = new Set(); // connected in this session, so the saved number is right
    this._setAside = new Set(); // not used until the next session start, or a new link: see _putAside
    this._connectedTurn = Promise.resolve();
    this._bridgeStops = new Map(); // accountId -> its bridge being ended
    this.stopMs = 3000; // for a bridge to say goodbye to WhatsApp
    this._ending = false;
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
    this._ending = true;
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
    this._ending = true;
    await Promise.all([...new Set([...this._bridges.keys(), ...this._bridgeStarts.keys()])].map((accountId) => this.stopBridge(accountId)));
  }

  getSocketPath(accountId) {
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
    return idPath(path.join(runtimeDir, "appmage", "whatsapp"), accountId, ".sock");
  }

  async ensureBridge(accountId) {
    if (this._setAside.has(accountId)) throw new Error("WhatsApp bridge not connected (state: set aside until the next start)");
    this._refuseStopped(accountId);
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

  /** Stopping one is news to the accounts, and that asks for every bridge: it must not bring back the one being stopped. */
  _refuseStopped(accountId) {
    if (this._ending || this._bridgeStops.has(accountId) || this._locallyRemovedAccounts.has(accountId)) throw new Error("WhatsApp bridge not connected (state: stopped)");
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
        this.bridgeScript,
        path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../whatsapp-bridge/src/bridge-server.js"),
        path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../../apps/whatsapp-bridge/src/bridge-server.js"),
        "/usr/share/appmage/web-runtime/apps/whatsapp-bridge/src/bridge-server.js"
      ].filter(Boolean);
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
        if (this._ending || this._bridgeStops.has(accountId) || await fileExistsSafe(socketPath)) break;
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
        this._refuseStopped(accountId); // it may have been stopped or removed meanwhile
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
      this._lastReport.set(accountId, data.status);
      if (data.newLink) this._qrShown.add(accountId); // also one shown to a session server before this one
      if (data.status === "connected" && data.user) this._numberUnchecked.add(accountId); // before anybody hears of it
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
    // One left by an earlier session server is connected already and doesn't say so again.
    if (!bridgeProcess) void withDeadline(client.call("getStatus"), 5000, "the state of a WhatsApp bridge").then((now) => {
      if (now?.status === "connected" && now.user && !this._numberKnown.has(accountId) && !this._numberUnchecked.has(accountId)) {
        if (now.newLink) this._qrShown.add(accountId);
        return this._handleBridgeConnected(accountId, now.user);
      }
    }).catch(() => {});
    return bridgeEntry;
  }

  async startPairing(accountId) {
    await assertMachineFeature("chatLinking");
    this._locallyRemovedAccounts.delete(accountId);
    this._setAside.delete(accountId);
    this._pairingAccounts.add(accountId);
    try {
      await this._bridgeStops.get(accountId); // the next one starts when the last one is gone
      const bridge = await this.ensureBridge(accountId);
      return await bridge.client.call("pair");
    } catch (error) {
      this._pairingAccounts.delete(accountId);
      throw error;
    }
  }

  async resetPairingLocally(accountId) {
    this._setAside.delete(accountId);
    await this._bridgeStops.get(accountId);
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
        await withDeadline(bridge.client.call("logout"), 15_000, "unlinking from WhatsApp").catch(() => {});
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

  /**
   * What goes out. Between "connected" and the check whose number it is, nothing does: what is here may still be another
   * number's. The bridge may be connected before it is known here, so it gets the number along and refuses it for any
   * other. The error is that of a bridge without a connection, so a message waits.
   */
  async _send(accountId, method, payload) {
    if (this._numberUnchecked.has(accountId)) throw new Error("WhatsApp bridge not connected (state: checking the number)");
    const users = await this.appServer?.getService?.("UserAccountService");
    const number = digits(users?.getAccount?.(accountId)?.username);
    const bridge = await this.ensureBridge(accountId);
    return bridge.client.call(method, payload, { number: number || undefined });
  }

  async sendMessage(accountId, payload) {
    try {
      return await this._send(accountId, "sendMessage", payload);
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
    return await this._send(accountId, "pinMessage", payload);
  }

  async sendMedia(accountId, payload) {
    return await this._send(accountId, "sendMedia", payload);
  }

  async sendReaction(accountId, payload) {
    return await this._send(accountId, "sendReaction", payload);
  }

  async editMessage(accountId, payload) {
    return await this._send(accountId, "editMessage", payload);
  }

  async deleteMessage(accountId, payload) {
    return await this._send(accountId, "deleteMessage", payload);
  }

  async readMessages(accountId, payload) {
    return await this._send(accountId, "readMessages", payload);
  }

  async downloadMessageMedia(accountId, payload) {
    const bridge = await this.ensureBridge(accountId);
    return bridge.client.call("downloadMessageMedia", payload);
  }

  async sendPresence(accountId, payload) {
    return await this._send(accountId, "sendPresence", payload);
  }

  async chatModify(accountId, payload) {
    return await this._send(accountId, "chatModify", payload);
  }

  async updateBlockStatus(accountId, payload) {
    return await this._send(accountId, "updateBlockStatus", payload);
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
    return await this._send(accountId, "createGroup", payload);
  }

  async groupParticipantsUpdate(accountId, payload) {
    return await this._send(accountId, "groupParticipantsUpdate", payload);
  }

  async groupUpdateSubject(accountId, payload) {
    return await this._send(accountId, "groupUpdateSubject", payload);
  }

  async groupUpdateDescription(accountId, payload) {
    return await this._send(accountId, "groupUpdateDescription", payload);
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

  /** Ends an account's bridge, also one that doesn't answer any more. Never waits longer than its few deadlines: others wait for it. */
  async stopBridge(accountId) {
    if (this._bridgeStops.has(accountId)) return this._bridgeStops.get(accountId);
    const start = this._bridgeStarts.get(accountId);
    if (!start && !this._bridges.has(accountId)) return;
    const stop = this._endBridge(accountId, start).finally(() => this._bridgeStops.delete(accountId));
    this._bridgeStops.set(accountId, stop);
    return stop;
  }

  async _endBridge(accountId, start) {
    // One that is still starting ends too: the start sees this stop and gives up. One that hangs there is ended by its process below.
    if (start) await withDeadline(start, this.stopMs, "the start of the WhatsApp bridge").catch(() => {});
    const bridge = this._bridges.get(accountId), socketPath = bridge?.socketPath || this.getSocketPath(accountId);
    if (bridge) try {
      await withDeadline(bridge.client.call("disconnect"), this.stopMs, "stopping the WhatsApp bridge");
    } catch (error) {
      this.log.warn("[WhatsAppBridgeManager] A bridge did not answer when it was stopped; its process is ended", { accountId, error: error.message });
    }
    this._bridges.delete(accountId);
    bridge?.client.destroy();
    // Found by its socket: one left by an earlier session server is no child of this one.
    const { ended, left } = await endBridgeProcesses(socketPath);
    if (left.length) this.log.error("[WhatsAppBridgeManager] The process of a WhatsApp bridge could not be ended", { accountId, pids: left });
    else if (ended.length) await unlink(socketPath).catch(() => {});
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
    // What can't be removed now is noted and goes at the next start.
    const chat = this.unifiedChatService || await this.appServer?.getService?.("UnifiedChatService");
    await chat?.forgetAccount?.(accountId);
  }

  /**
   * A person linked this account with a different WhatsApp number: nothing of the previous number may show under the new
   * one. Its WhatsApp contacts and its chats are removed before the new number's chats are taken in, and the person is
   * told why. Throws when the chats could not be removed; they are noted, so the next session start finishes it.
   */
  async _forgetPreviousIdentity(accountId) {
    try {
      const contacts = await this.appServer?.getService?.("UnifiedContactsService");
      await contacts?.removeSource?.(`source_${accountId}`);
      this.appServer?.io?.emit("contacts-changed", { action: "source-removed", sourceId: `source_${accountId}` });
    } catch (err) {
      this.log.warn(`[WhatsAppBridgeManager] contacts purge on identity change failed: ${err.message}`);
    }
    let chats = 0, failed = null;
    // In turn with what the new connection brings.
    await this._enqueueForAccount(accountId, async () => { try { chats = await (await this._chat()).forgetAccount(accountId); } catch (error) { failed = error; } });
    if (failed) throw failed;
    await this._tell("A different WhatsApp number is linked", "Chats and WhatsApp contacts from the number linked before were removed from this computer. They stay on that phone.");
    this.log.info(`[WhatsAppBridgeManager] ${accountId} linked a different number: removed ${chats} chat source(s) and its WhatsApp contacts from the previous one.`);
  }

  async _chat() {
    this.unifiedChatService ||= await this.appServer?.getService?.("UnifiedChatService");
    if (!this.unifiedChatService) throw new Error("Chat is not running");
    return this.unifiedChatService;
  }

  /** `title` and `text` in English, as they stand in the dictionaries. */
  async _tell(title, text) {
    try {
      const notifications = await this.appServer?.getService?.("OSNotificationService");
      const t = await serverText(this.appServer);
      await notifications?.addNotification?.({ title: t(title), body: t(text), icon: "bi-chat-dots-fill", appId: "org.appmage.Chat", category: "chat" });
    } catch {}
  }

  /**
   * Stops this account until the next session start or a new link. Merely stopped, it would come back at the next change
   * of any account, fail again, and so connect to WhatsApp over and over.
   */
  async _putAside(accountId) {
    this._setAside.add(accountId);
    await this.stopBridge(accountId);
  }

  /** Whether events of this account count: it is in the list or being linked, and nobody is removing it. */
  async isLinked(accountId) {
    if (this._locallyRemovedAccounts.has(accountId)) return false;
    return this._pairingAccounts.has(accountId) || Boolean((await this.appServer?.getService?.("UserAccountService"))?.getAccount?.(accountId));
  }

  /**
   * The same number has a new account: its chats go on there before the old account is removed.
   * @returns {Promise<boolean>} false when they could not be moved: the old account then stays, with them, and it is tried again after the next session start
   */
  async _continueChats(fromAccountId, toAccountId) {
    await this._putAside(fromAccountId);
    let failed = null;
    // In turn with what the new connection brings.
    await this._enqueueForAccount(toAccountId, async () => {
      try {
        await this._incomingQueues.get(fromAccountId);
        await (await this._chat()).continueAccount(fromAccountId, toAccountId);
      } catch (error) { failed = error; }
    });
    if (failed) this.log.warn("[WhatsAppBridgeManager] The chats of a number linked again could not go to its new account; the old one stays", { from: fromAccountId, to: toAccountId, error: failed.message });
    return !failed;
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

  /** One at a time for all accounts: two with the same number may connect at the same moment, and each would replace the other. */
  async _handleBridgeConnected(accountId, user) {
    this._numberUnchecked.add(accountId);
    const turn = this._connectedTurn.then(() => this._settleConnected(accountId, user));
    this._connectedTurn = turn.catch(() => {});
    void this._knownNumber(accountId, user).catch(() => {});
    try {
      if (await turn) await this._takeInChats(accountId, user);
    } catch (err) {
      this.log.error(`[WhatsAppBridgeManager] Error handling bridge connection: ${err.message}`);
    }
  }

  /** The number that was here before, and no new link: nothing has to be settled first, so its messages don't wait for the turn of other accounts. */
  async _knownNumber(accountId, user) {
    const users = await this.appServer?.getService?.("UserAccountService");
    const number = digits(user.phone || user.id);
    if (!number || this._qrShown.has(accountId) || number !== digits(users?.getAccount?.(accountId)?.username)) return;
    if (this._numberUnchecked.delete(accountId)) await this.unifiedChatService?.outbox?.flush?.({ now: true });
  }

  /**
   * Whose number is it, and what is here of it? Reads the accounts anew: the turn before may have removed one.
   * @returns {Promise<boolean>} whether the account is in use
   */
  async _settleConnected(accountId, user) {
    if (this._setAside.has(accountId)) return false;
    const users = await this.appServer?.getService?.("UserAccountService");
    if (!users) return false;
    if (!(await this.isLinked(accountId))) {
      this.log.warn(`[WhatsAppBridgeManager] Ignoring late connected event for unregistered account ${accountId}.`);
      // Missing in the list is not removed (removeAccount notes that): the list may not have been readable just now.
      await this.stopBridge(accountId);
      return false;
    }
    const number = digits(user.phone || user.id), account = users.getAccount?.(accountId), before = digits(account?.username);
    const username = user.phone || user.id, displayName = user.name || "WhatsApp User";
    // Chats go only with a link the person has just made, or to finish what such a link began. At any other connection a
    // saved number that differs is a wrong note, and is put right.
    const justLinked = this._qrShown.has(accountId);
    if (before && !number && justLinked) {
      this.log.warn("[WhatsAppBridgeManager] A new link doesn't say its number yet, so nothing is sent from it", { accountId });
      return false;
    }
    if (before && number && before !== number && (justLinked || await this._isBeingForgotten(accountId))) {
      try { await this._forgetPreviousIdentity(accountId); } catch (error) {
        // Its chats would stand under the new number, and its unsent messages go out from it.
        this.log.error("[WhatsAppBridgeManager] The chats of the number linked before could not be removed, so the new number is not used yet", { accountId, error: error.message });
        await this._putAside(accountId);
        await this._tell("The new WhatsApp number can't be used yet", "Chats from the number linked before could not be removed from this computer. Until they are, nothing is sent or received. It is tried again when you next sign in.");
        return false;
      }
    }
    // A connection that names no number, or no name (the bridge then says "WhatsApp User"), doesn't take away the one known.
    if (account) await users.setProviderIdentity(accountId, { username: number && username, displayName: displayName !== "WhatsApp User" && displayName,
      connected: (this._lastReport.get(accountId) || "connected") === "connected" }); // it may have been cut off while it waited for its turn
    else await users.addAccount({
      id: accountId, providerId: "whatsapp", label: user.name || "WhatsApp", username, displayName, health: "connected",
      services: { chat: { enabled: true, syncIntervalMinutes: 1 }, contacts: { enabled: true, syncIntervalMinutes: 15 } },
      credentials: { accountId, paired: true, user }
    });
    this._pairingAccounts.delete(accountId);
    this._numberUnchecked.delete(accountId);
    if (number) { // else the next connection that names one is still the first of this link
      this._qrShown.delete(accountId);
      this._numberKnown.add(accountId);
    }
    // The account is in the list before chats go to it. Without a new link, only an account that has shown its number in
    // this session is taken for the same one: a number saved earlier may be wrong.
    const same = (await Promise.resolve(users.listAccounts?.() || [])).filter((other) => other?.providerId === "whatsapp" && other.id !== accountId
      && number && digits(other.username) === number && (justLinked || this._numberKnown.has(other.id)));
    for (const other of same) {
      this.log.info(`[WhatsAppBridgeManager] Replacing stale local WhatsApp account ${other.id} with ${accountId} for the same provider identity.`);
      if (await this._continueChats(other.id, accountId)) await users.removeAccount(other.id);
    }
    this.log.info(`[WhatsAppBridgeManager] Account ${accountId} persisted and connected successfully in UserAccountService.`);
    // A bridge that doesn't hear this says "new link" again at the next start; the number is then the saved one, and nothing goes.
    if (number && justLinked) void this._bridges.get(accountId)?.client.call("linkSettled").catch(() => {});
    this.appServer?.io?.emit("online-accounts-changed", { accountId, action: "connected" });
    return true;
  }

  async _isBeingForgotten(accountId) {
    return Boolean((await (await this._chat()).removedAccounts?.list())?.includes(accountId));
  }

  /** The chats the phone has, once the account is settled. */
  async _takeInChats(accountId, user) {
    const chats = await this.getChats(accountId);
    if (!chats?.length) return;
    const chat = await this._chat();
    for (const ch of chats) if (ch.id && !ch.id.includes(user.id || "me")) await chat.ensureExternalConversation(accountId, ch).catch(() => {});
  }

  async _handleBridgeDisconnected(accountId, data) {
    try {
      const userAccountService = await this.appServer?.getService?.("UserAccountService");
      if (!userAccountService) return;
      if (!userAccountService.getAccount?.(accountId)) return;
      // Not `health`: that decides which accounts connect at a start. Both events below also make Chat ask every bridge to
      // connect, so each report is passed on as before, also when it says nothing new.
      await userAccountService.setConnection?.(accountId, data.status);
      this.appServer?.io?.emit("online-accounts-changed", { accountId, action: "state_changed", connection: data.status });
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
