import crypto from "crypto";

/**
 * Creates a mock Baileys WAMessage object with realistic protobuf fields
 */
export function createMockWAMessage({
  id = crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase(),
  remoteJid = "919876543210@s.whatsapp.net",
  fromMe = false,
  participant = undefined,
  timestamp = Math.floor(Date.now() / 1000),
  pushName = "Test Contact",
  verifiedBizName = undefined,
  type = "text",
  text = "Hello from AppMageOS!",
  caption = undefined,
  mimetype = undefined,
  directPath = undefined,
  mediaKey = undefined,
  fileSha256 = undefined,
  fileEncSha256 = undefined,
  fileLength = undefined,
  seconds = undefined,
  jpegThumbnail = undefined,
  waveform = undefined,
  fileName = undefined,
  viewOnce = false,
  ephemeral = false
} = {}) {
  const key = {
    remoteJid,
    fromMe,
    id,
    ...(participant ? { participant } : {})
  };

  let message = {};

  if (type === "text") {
    message = {
      conversation: text
    };
  } else if (type === "image") {
    const rawMediaKey = mediaKey || crypto.randomBytes(32);
    const rawSha256 = fileSha256 || crypto.randomBytes(32);
    const rawEncSha256 = fileEncSha256 || crypto.randomBytes(32);
    message = {
      imageMessage: {
        url: `https://mmg.whatsapp.net/mms/image/${rawEncSha256.toString("hex")}`,
        mimetype: mimetype || "image/jpeg",
        caption: caption || text || "",
        fileSha256: rawSha256,
        fileLength: fileLength || 102400,
        height: 1080,
        width: 1920,
        mediaKey: rawMediaKey,
        fileEncSha256: rawEncSha256,
        directPath: directPath || `/v/t62.7118-24/${rawEncSha256.toString("hex")}.enc`,
        mediaKeyTimestamp: timestamp,
        jpegThumbnail: jpegThumbnail || Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      }
    };
  } else if (type === "video") {
    const rawMediaKey = mediaKey || crypto.randomBytes(32);
    const rawSha256 = fileSha256 || crypto.randomBytes(32);
    const rawEncSha256 = fileEncSha256 || crypto.randomBytes(32);
    message = {
      videoMessage: {
        url: `https://mmg.whatsapp.net/mms/video/${rawEncSha256.toString("hex")}`,
        mimetype: mimetype || "video/mp4",
        caption: caption || text || "",
        fileSha256: rawSha256,
        fileLength: fileLength || 5242880,
        seconds: seconds || 45,
        mediaKey: rawMediaKey,
        fileEncSha256: rawEncSha256,
        directPath: directPath || `/v/t62.7118-24/${rawEncSha256.toString("hex")}.enc`,
        mediaKeyTimestamp: timestamp,
        jpegThumbnail: jpegThumbnail || Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      }
    };
  } else if (type === "audio" || type === "voice") {
    const rawMediaKey = mediaKey || crypto.randomBytes(32);
    const rawSha256 = fileSha256 || crypto.randomBytes(32);
    const rawEncSha256 = fileEncSha256 || crypto.randomBytes(32);
    message = {
      audioMessage: {
        url: `https://mmg.whatsapp.net/mms/audio/${rawEncSha256.toString("hex")}`,
        mimetype: mimetype || "audio/ogg; codecs=opus",
        fileSha256: rawSha256,
        fileLength: fileLength || 45000,
        seconds: seconds || 12,
        ptt: type === "voice",
        mediaKey: rawMediaKey,
        fileEncSha256: rawEncSha256,
        directPath: directPath || `/v/t62.7118-24/${rawEncSha256.toString("hex")}.enc`,
        mediaKeyTimestamp: timestamp,
        waveform: waveform || new Uint8Array([10, 20, 40, 80, 100, 75, 50, 25, 10])
      }
    };
  } else if (type === "document") {
    const rawMediaKey = mediaKey || crypto.randomBytes(32);
    const rawSha256 = fileSha256 || crypto.randomBytes(32);
    const rawEncSha256 = fileEncSha256 || crypto.randomBytes(32);
    message = {
      documentMessage: {
        url: `https://mmg.whatsapp.net/mms/document/${rawEncSha256.toString("hex")}`,
        mimetype: mimetype || "application/pdf",
        title: fileName || "Invoice.pdf",
        fileName: fileName || "Invoice.pdf",
        fileSha256: rawSha256,
        fileLength: fileLength || 204800,
        pageCount: 3,
        mediaKey: rawMediaKey,
        fileEncSha256: rawEncSha256,
        directPath: directPath || `/v/t62.7118-24/${rawEncSha256.toString("hex")}.enc`,
        mediaKeyTimestamp: timestamp
      }
    };
  }

  if (viewOnce) {
    message = {
      viewOnceMessageV2: {
        message
      }
    };
  }

  if (ephemeral) {
    message = {
      ephemeralMessage: {
        message
      }
    };
  }

  return {
    key,
    messageTimestamp: timestamp,
    pushName,
    ...(verifiedBizName ? { verifiedBizName } : {}),
    message
  };
}

/**
 * Creates a multi-chunk history payload
 */
export function createMockHistoryChunk({
  syncType = "INITIAL_BOOTSTRAP",
  chunkOrder = 1,
  progress = 50,
  isLatest = false,
  contactsCount = 10,
  chatsCount = 5,
  messagesCount = 20
} = {}) {
  const contacts = [];
  for (let i = 1; i <= contactsCount; i++) {
    contacts.push({
      id: `9198765432${String(i).padStart(2, "0")}@s.whatsapp.net`,
      name: `Contact ${i}`,
      notify: `NotifyName ${i}`
    });
  }

  const chats = [];
  for (let i = 1; i <= chatsCount; i++) {
    chats.push({
      id: `9198765432${String(i).padStart(2, "0")}@s.whatsapp.net`,
      conversationTimestamp: Math.floor(Date.now() / 1000) - (i * 3600),
      unreadCount: i % 2 === 0 ? 1 : 0
    });
  }

  const messages = [];
  for (let i = 1; i <= messagesCount; i++) {
    messages.push(createMockWAMessage({
      id: `HIST_MSG_${chunkOrder}_${i}`,
      remoteJid: chats[i % chats.length].id,
      text: `Historical message ${i} in chunk ${chunkOrder}`,
      type: i % 4 === 0 ? "image" : (i % 5 === 0 ? "video" : "text")
    }));
  }

  const lidPnMappings = [
    { lid: "100200300@lid", pn: "919876543201@s.whatsapp.net" },
    { lid: "400500600@lid", pn: "919876543202@s.whatsapp.net" }
  ];

  return {
    contacts,
    chats,
    messages,
    lidPnMappings,
    syncType,
    chunkOrder,
    progress,
    isLatest
  };
}
