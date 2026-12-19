#!/usr/bin/env node
const print = (...args) => process.stdout.write(args.map(a => typeof a === "string" ? a : JSON.stringify(a, null, 2)).join(" ") + "\n");
const printError = (...args) => process.stderr.write(args.map(a => typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a, null, 2))).join(" ") + "\n");


/**
 * Standalone Baileys CLI Client for AppMageOS WhatsApp Verification
 *
 * Usage:
 *   node src/cli.js [--auth-dir <dir>] [command] [args...]
 *
 * Commands:
 *   live             - Stream all incoming & historical Baileys events in real-time
 *   status           - Print connection state, user info, and socket metadata
 *   chats            - List all synced chats with timestamp, unread count, and names
 *   contacts         - List all resolved contacts with names, numbers, and LIDs
 *   messages <jid>   - Show all messages for a specific JID (phone, group, or LID)
 *   sync-dump        - Wait for initial history sync and dump full message counts
 */

import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve auth dir and socket path
let authDir = process.env.WA_AUTH_DIR;
let socketPath = process.env.WA_SOCKET_PATH || "/run/user/1000/appmage/whatsapp/wa_mt7rks3v.sock";
const args = process.argv.slice(2);
let command = "status";
let targetJid = null;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--auth-dir" && args[i + 1]) {
    authDir = args[i + 1];
    i++;
  } else if (args[i] === "--socket" && args[i + 1]) {
    socketPath = args[i + 1];
    i++;
  } else if (!args[i].startsWith("--")) {
    if (!command || command === "status") {
      command = args[i];
    } else if (!targetJid) {
      targetJid = args[i];
    }
  }
}

async function runIpc() {
  print(`\x1b[36m============================================================\x1b[0m`);
  print(`\x1b[1m\x1b[32m  AppMageOS WhatsApp Daemon IPC Client\x1b[0m`);
  print(`  Socket:  \x1b[33m${socketPath}\x1b[0m`);
  print(`  Command: \x1b[35m${command}\x1b[0m ${targetJid ? `(\x1b[36m${targetJid}\x1b[0m)` : ""}`);
  print(`\x1b[36m============================================================\x1b[0m\n`);

  const net = await import("node:net");
  const client = net.createConnection({ path: socketPath }, async () => {
    print(`\x1b[32m✔ Connected to WhatsApp bridge daemon\x1b[0m\n`);
    
    let reqId = 1;
    function rpc(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = reqId++;
        const payload = JSON.stringify({ id, method, params }) + "\n";
        const handler = (chunk) => {
          const lines = chunk.toString().split("\n");
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.id === id) {
                client.removeListener("data", handler);
                if (msg.error) reject(new Error(msg.error));
                else resolve(msg.result);
              }
            } catch {}
          }
        };
        client.on("data", handler);
        client.write(payload);
      });
    }

    try {
      if (command === "status") {
        const st = await rpc("getStatus");
        print(`Status: \x1b[32m${st.status}\x1b[0m`);
        print(`User:   \x1b[1m${st.user?.name || "WhatsApp User"}\x1b[0m (${st.user?.phone || st.user?.id})`);
        print(`QR:     ${st.qrCode ? "Active" : "None"}`);
      } else if (command === "connect") {
        print(`Sending connect command to WhatsApp daemon...`);
        const res = await rpc("connect");
        print(`Connect response:`, res);
      } else if (command === "chats") {
        const chats = await rpc("getChats");
        print(`\x1b[1m=== Synced Chats (${chats.length} chats) ===\x1b[0m`);
        for (const ch of chats) {
          print(`• \x1b[32m${ch.name}\x1b[0m (\x1b[90m${ch.id}\x1b[0m) | Unread: ${ch.unreadCount || 0} | Time: ${ch.timestamp || "N/A"}`);
        }
      } else if (command === "contacts") {
        const contacts = await rpc("getContacts");
        print(`\x1b[1m=== Synced Contacts (${contacts.length} contacts) ===\x1b[0m`);
        for (const c of contacts) {
          print(`• \x1b[33m${c.name}\x1b[0m (${c.phone || c.id}) -> LID: ${c.id}`);
        }
      } else if (command === "messages") {
        const msgs = await rpc("getMessages", { conversationId: targetJid || "", limit: 100 });
        print(`\x1b[1m=== Messages for ${targetJid} (${msgs.length} messages) ===\x1b[0m`);
        for (const m of msgs) {
          print(` [${m.timestamp}] \x1b[32m${m.senderName}\x1b[0m: ${m.mediaType ? `[${m.mediaType}]` : ""} ${m.text || "(no text)"}`);
        }
      } else if (command === "live") {
        print(`Listening for real-time daemon events... (Ctrl+C to stop)`);
        client.on("data", (chunk) => {
          for (const line of chunk.toString().split("\n")) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line);
              if (msg.event) {
                print(`[\x1b[35m${msg.event}\x1b[0m]`, JSON.stringify(msg.data).slice(0, 120));
              }
            } catch {}
          }
        });
        return; // keep open
      }
    } catch (err) {
      printError(`\x1b[31m[RPC Error]:\x1b[0m`, err.message);
    }
    client.end();
    process.exit(0);
  });

  client.on("error", (err) => {
    printError(`\x1b[31m[Socket Error]:\x1b[0m`, err.message);
    process.exit(1);
  });
}

if (fs.existsSync(socketPath)) {
  runIpc().catch(err => {
    printError(`[IPC Error]:`, err);
    process.exit(1);
  });
} else {
  runDirect().catch(err => {
    printError(`[Direct Error]:`, err);
    process.exit(1);
  });
}

async function runDirect() {
  if (!authDir) {
    const candidateDirs = [
      // The caller's data home (the session's XDG_DATA_HOME from the resolver; user-home-persistence.md 1b).
      path.join(path.isAbsolute(process.env.XDG_DATA_HOME || "") ? process.env.XDG_DATA_HOME : path.join(process.env.HOME || "/root", ".local", "share"), "appmage", "whatsapp", "wa_mt7rks3v"),
      path.join(__dirname, "..", ".runtime", "auth")
    ];
    for (const d of candidateDirs) {
      if (fs.existsSync(path.join(d, "creds.json"))) {
        authDir = d;
        break;
      }
    }
  }

  if (!authDir || !fs.existsSync(path.join(authDir, "creds.json"))) {
    printError(`\x1b[31m[Error] WhatsApp auth directory not found or creds.json missing!\x1b[0m`);
    process.exit(1);
  }

  print(`\x1b[36m============================================================\x1b[0m`);
  print(`\x1b[1m\x1b[32m  AppMageOS Baileys Direct Verification Client\x1b[0m`);
  print(`  Auth Directory: \x1b[33m${authDir}\x1b[0m`);
  print(`  Command:        \x1b[35m${command}\x1b[0m ${targetJid ? `(\x1b[36m${targetJid}\x1b[0m)` : ""}`);
  print(`\x1b[36m============================================================\x1b[0m\n`);

  const baileys = await import("@whiskeysockets/baileys");
  const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion
  } = baileys;

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version, isLatest } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307], isLatest: true }));

  print(`\x1b[34m[Baileys]\x1b[0m WhatsApp Web Version: ${version.join(".")} (latest=${isLatest})`);

  // In-memory inspection stores
  const chatsMap = new Map();
  const contactsMap = new Map();
  const messagesMap = new Map(); // jid -> array of msgs
  let historySyncCount = 0;
  let totalHistoryMessages = 0;

  const pino = (await import("pino")).default;
  const logger = pino({ level: "silent" });

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    logger,
    printQRInTerminal: true,
    browser: ["AppMageOS", "Desktop", "1.0.0"],
    syncFullHistory: true,
    markOnlineOnConnect: true,
    generateHighQualityLinkPreview: true,
    getMessage: async (key) => {
      const list = messagesMap.get(key.remoteJid) || [];
      const m = list.find(x => x.key?.id === key.id);
      return m?.message || undefined;
    }
  });

  sock.ev.on("creds.update", saveCreds);

  // Helper to record messages
  function recordMessage(msg, origin = "unknown") {
    if (!msg || !msg.key?.remoteJid) return;
    const jid = msg.key.remoteJid;
    if (jid.includes("@broadcast") || jid.includes("@newsletter")) return;

    if (!messagesMap.has(jid)) messagesMap.set(jid, []);
    const list = messagesMap.get(jid);
    const existingIdx = list.findIndex(m => m.key?.id === msg.key?.id);
    if (existingIdx !== -1) {
      list[existingIdx] = msg;
    } else {
      list.push(msg);
    }

    let m = msg.message;
    while (m?.ephemeralMessage || m?.viewOnceMessage || m?.viewOnceMessageV2 || m?.documentWithCaptionMessage) {
      m = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.viewOnceMessageV2?.message || m.documentWithCaptionMessage?.message || m;
    }

    const text = m?.conversation || m?.extendedTextMessage?.text || m?.imageMessage?.caption || m?.videoMessage?.caption || "";
    const isMedia = !!(m?.imageMessage || m?.videoMessage || m?.audioMessage || m?.documentMessage || m?.stickerMessage);
    const mediaType = m?.imageMessage ? "IMAGE" : (m?.videoMessage ? "VIDEO" : (m?.audioMessage ? "AUDIO" : (m?.documentMessage ? "DOC" : (m?.stickerMessage ? "STICKER" : "TEXT"))));

    if (command === "live") {
      const time = msg.messageTimestamp ? new Date(Number(msg.messageTimestamp) * 1000).toLocaleTimeString() : "N/A";
      const from = msg.key.fromMe ? "\x1b[32mMe\x1b[0m" : `\x1b[33m${msg.pushName || jid.split("@")[0]}\x1b[0m`;
      print(`[\x1b[36m${origin}\x1b[0m] [\x1b[90m${time}\x1b[0m] [\x1b[35m${mediaType}\x1b[0m] ${from} -> \x1b[36m${jid}\x1b[0m: ${text ? text.slice(0, 60) : "(media)"}`);
    }
  }

  // 1. Connection events
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      print(`\x1b[33m[QR Code Required]\x1b[0m Scan QR in terminal:`);
    }
    if (connection === "open") {
      print(`\n\x1b[32m✔ [Connected successfully]\x1b[0m User: \x1b[1m${sock.user?.name || "WhatsApp User"}\x1b[0m (ID: ${sock.user?.id})`);
      
      if (command === "status") {
        print(`\n--- Status Report ---`);
        print(`ID: ${sock.user?.id}`);
        print(`Name: ${sock.user?.name}`);
        print(`Phone: ${sock.user?.id?.split(":")[0]}`);
        print(`AuthState Directory: ${authDir}`);
        process.exit(0);
      }
    }
    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      print(`\x1b[31m[Disconnected]\x1b[0m Code: ${statusCode} Reason: ${lastDisconnect?.error?.message}`);
      if (statusCode === DisconnectReason.loggedOut) {
        print(`Logged out from WhatsApp.`);
        process.exit(1);
      }
    }
  });

  // 2. Messaging history set (FULL historical sync chunk from WhatsApp phone)
  sock.ev.on("messaging-history.set", async ({ contacts, chats, messages, isLatest, progress, syncType }) => {
    historySyncCount++;
    const msgCount = Array.isArray(messages) ? messages.length : 0;
    totalHistoryMessages += msgCount;

    print(`\n\x1b[35m[History Sync #${historySyncCount}]\x1b[0m Type: \x1b[1m${syncType || "RECENT"}\x1b[0m, isLatest: ${isLatest}, Progress: ${progress || "N/A"}%`);
    print(`  -> Received \x1b[32m${chats?.length || 0}\x1b[0m chats, \x1b[32m${contacts?.length || 0}\x1b[0m contacts, \x1b[32m${msgCount}\x1b[0m messages`);

    if (Array.isArray(contacts)) {
      for (const c of contacts) {
        if (c.id) contactsMap.set(c.id, c);
      }
    }

    if (Array.isArray(chats)) {
      for (const ch of chats) {
        if (ch.id) chatsMap.set(ch.id, ch);
      }
    }

    if (Array.isArray(messages)) {
      for (const m of messages) {
        recordMessage(m, `History-${syncType || "Chunk"}`);
      }
    }

    if (command === "sync-dump") {
      print(`\n--- Cumulative Store Totals ---`);
      print(`Total Chats: ${chatsMap.size}`);
      print(`Total Contacts: ${contactsMap.size}`);
      print(`Total Unique JIDs with Messages: ${messagesMap.size}`);
      print(`Total Messages Cached: ${totalHistoryMessages}`);
      for (const [jid, list] of messagesMap.entries()) {
        const c = contactsMap.get(jid) || chatsMap.get(jid);
        const name = c?.name || c?.subject || c?.pushName || jid;
        print(`  - \x1b[36m${name}\x1b[0m (\x1b[90m${jid}\x1b[0m): \x1b[1m${list.length}\x1b[0m messages`);
      }
    }
  });

  // 3. Realtime messages
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (Array.isArray(messages)) {
      for (const m of messages) {
        recordMessage(m, `Upsert-${type}`);
      }
    }
  });

  // 4. Contacts & Chats updates
  sock.ev.on("contacts.set", ({ contacts }) => {
    if (Array.isArray(contacts)) {
      contacts.forEach(c => c.id && contactsMap.set(c.id, c));
      print(`\x1b[34m[contacts.set]\x1b[0m Synced ${contacts.length} contacts`);
    }
  });

  sock.ev.on("contacts.upsert", (contacts) => {
    if (Array.isArray(contacts)) {
      contacts.forEach(c => c.id && contactsMap.set(c.id, c));
    }
  });

  sock.ev.on("chats.set", ({ chats }) => {
    if (Array.isArray(chats)) {
      chats.forEach(ch => ch.id && chatsMap.set(ch.id, ch));
      print(`\x1b[34m[chats.set]\x1b[0m Synced ${chats.length} chats`);
    }
  });

  sock.ev.on("chats.upsert", (chats) => {
    if (Array.isArray(chats)) {
      chats.forEach(ch => ch.id && chatsMap.set(ch.id, ch));
    }
  });

  // Interactive CLI commands execution after 5s initial buffer
  setTimeout(async () => {
    if (command === "chats") {
      print(`\n\x1b[1m=== Synced Chats List (${chatsMap.size} chats) ===\x1b[0m`);
      const sorted = Array.from(chatsMap.values()).sort((a, b) => {
        const ta = Number(a.conversationTimestamp || 0);
        const tb = Number(b.conversationTimestamp || 0);
        return tb - ta;
      });
      for (const ch of sorted) {
        const msgList = messagesMap.get(ch.id) || [];
        const isGroup = ch.id.includes("@g.us");
        const time = ch.conversationTimestamp ? new Date(Number(ch.conversationTimestamp) * 1000).toLocaleString() : "No time";
        print(`• \x1b[32m${ch.name || (isGroup ? "Group" : "Chat")}\x1b[0m (\x1b[90m${ch.id}\x1b[0m)`);
        print(`    Last active: ${time} | Unread: ${ch.unreadCount || 0} | Cached messages: ${msgList.length}`);
      }
      process.exit(0);
    }

    if (command === "contacts") {
      print(`\n\x1b[1m=== Synced Contacts List (${contactsMap.size} contacts) ===\x1b[0m`);
      for (const c of contactsMap.values()) {
        print(`• \x1b[33m${c.name || c.notify || c.verifiedName || "User"}\x1b[0m -> JID: ${c.id}`);
      }
      process.exit(0);
    }

    if (command === "messages" && targetJid) {
      print(`\n\x1b[1m=== Messages for ${targetJid} ===\x1b[0m`);
      let list = messagesMap.get(targetJid) || [];
      if (list.length === 0) {
        // Search by substring or name
        for (const [jid, msgs] of messagesMap.entries()) {
          const c = contactsMap.get(jid) || chatsMap.get(jid);
          const name = c?.name || c?.notify || "";
          if (jid.includes(targetJid) || name.toLowerCase().includes(targetJid.toLowerCase())) {
            print(`\x1b[36mFound matching chat: ${name} (${jid})\x1b[0m`);
            list = msgs;
            break;
          }
        }
      }

      print(`Total messages found: ${list.length}`);
      for (const m of list) {
        const time = m.messageTimestamp ? new Date(Number(m.messageTimestamp) * 1000).toLocaleString() : "N/A";
        let sub = m.message;
        while (sub?.ephemeralMessage || sub?.viewOnceMessage || sub?.viewOnceMessageV2 || sub?.documentWithCaptionMessage) {
          sub = sub.ephemeralMessage?.message || sub.viewOnceMessage?.message || sub.viewOnceMessageV2?.message || sub.documentWithCaptionMessage?.message || sub;
        }
        const text = sub?.conversation || sub?.extendedTextMessage?.text || sub?.imageMessage?.caption || sub?.videoMessage?.caption || "(no text)";
        const media = sub?.imageMessage ? "[IMAGE]" : (sub?.videoMessage ? "[VIDEO]" : (sub?.audioMessage ? "[AUDIO]" : (sub?.documentMessage ? "[DOC]" : "")));
        const sender = m.key.fromMe ? "Me" : (m.pushName || "Contact");
        print(` [${time}] \x1b[32m${sender}\x1b[0m: ${media} ${text}`);
      }
      process.exit(0);
    }
  }, 6000);
}
