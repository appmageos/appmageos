// Standalone Baileys probe: reuses the paired auth state and dumps the RAW
// structure of what WhatsApp sends -- specifically every field on chats /
// contacts / messages so we can see exactly where business names live.
// Run in the dev VM:  bun scripts/wa-baileys-probe.mjs <authDir>
import { makeWASocket, useMultiFileAuthState, Browsers, fetchLatestBaileysVersion } from "@whiskeysockets/baileys";
import fs from "fs";

const authDir = process.argv[2];
if (!authDir || !fs.existsSync(authDir)) { console.error("usage: bun wa-baileys-probe.mjs <authDir>"); process.exit(1); }
const OUT = "/tmp/wa-baileys-probe.jsonl";
fs.writeFileSync(OUT, "");
const log = (o) => fs.appendFileSync(OUT, JSON.stringify(o) + "\n");

const silent = { level: "silent", trace(){}, debug(){}, info(){}, warn(){}, error(){}, fatal(){}, child(){ return silent; } };
const { state, saveCreds } = await useMultiFileAuthState(authDir);
const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

const sock = makeWASocket({
  auth: state,
  version,
  logger: silent,
  printQRInTerminal: false,
  browser: ["AppMageOS", "Chrome", "22.04.4"],
  syncFullHistory: true,
  markOnlineOnConnect: false,
});
sock.ev.on("creds.update", saveCreds);

// Businesses we care about (from the user's screenshot). Fill in JIDs as we learn them.
const WATCH_NAMES = ["lazypay", "amazon", "netflix", "flipkart"];
const nameHit = (s) => s && WATCH_NAMES.some(w => String(s).toLowerCase().includes(w));

let chatsSeen = 0, contactsSeen = 0, msgsSeen = 0;

sock.ev.on("connection.update", (u) => {
  log({ ev: "connection.update", connection: u.connection, qr: !!u.qr, code: u.lastDisconnect?.error?.output?.statusCode });
  if (u.connection === "open") log({ ev: "OPEN", me: sock.user });
});

sock.ev.on("messaging-history.set", ({ chats, contacts, messages, syncType, progress, isLatest, peerDataRequestSessionId }) => {
  log({ ev: "history.set.meta", syncType, progress, isLatest, chats: chats?.length||0, contacts: contacts?.length||0, messages: messages?.length||0 });
  // Full dump of the first few chats + any that look like a watched business.
  for (const c of (chats||[])) {
    const interesting = chatsSeen < 5 || nameHit(c.name) || nameHit(c.displayName) || c.id?.endsWith("@lid");
    if (interesting && chatsSeen < 400) {
      log({ ev: "chat", keys: Object.keys(c), sample: {
        id: c.id, name: c.name, displayName: c.displayName, username: c.username,
        pnJid: c.pnJid, lidJid: c.lidJid, pinned: c.pinned, archived: c.archived,
        conversationTimestamp: c.conversationTimestamp,
        tcToken: !!c.tcToken, notSpam: c.notSpam, msgCount: c.messages?.length||0
      }});
    }
    chatsSeen++;
  }
  for (const ct of (contacts||[])) {
    const interesting = contactsSeen < 5 || nameHit(ct.name) || nameHit(ct.notify) || nameHit(ct.verifiedName);
    if (interesting && contactsSeen < 400) {
      log({ ev: "contact", keys: Object.keys(ct), sample: {
        id: ct.id, name: ct.name, notify: ct.notify, verifiedName: ct.verifiedName,
        imgUrl: ct.imgUrl, status: ct.status, lid: ct.lid
      }});
    }
    contactsSeen++;
  }
  for (const m of (messages||[])) {
    if (msgsSeen < 8 || m.verifiedBizName || nameHit(m.pushName)) {
      log({ ev: "histmsg", keys: Object.keys(m), sample: {
        remoteJid: m.key?.remoteJid, remoteJidAlt: m.key?.remoteJidAlt,
        participant: m.key?.participant, participantAlt: m.key?.participantAlt,
        fromMe: m.key?.fromMe, pushName: m.pushName, verifiedBizName: m.verifiedBizName,
        messageType: m.message ? Object.keys(m.message) : null, ts: Number(m.messageTimestamp),
        bizPrivacyStatus: m.bizPrivacyStatus
      }});
    }
    msgsSeen++;
  }
});

sock.ev.on("contacts.upsert", (cs) => { for (const c of cs) if (contactsSeen<600 && (nameHit(c.name)||nameHit(c.notify)||nameHit(c.verifiedName)||contactsSeen<3)) { log({ ev: "contacts.upsert", sample: { id:c.id, name:c.name, notify:c.notify, verifiedName:c.verifiedName, imgUrl:c.imgUrl } }); contactsSeen++; } });
sock.ev.on("contacts.update", (cs) => { for (const c of cs) log({ ev: "contacts.update", sample: { id:c.id, name:c.name, notify:c.notify, verifiedName:c.verifiedName, imgUrl:c.imgUrl } }); });
sock.ev.on("chats.upsert", (cs) => { for (const c of cs) log({ ev: "chats.upsert", sample: { id:c.id, name:c.name, displayName:c.displayName } }); });
sock.ev.on("chats.update", (cs) => { for (const c of cs) log({ ev: "chats.update", sample: { id:c.id, name:c.name, displayName:c.displayName, pinned:c.pinned } }); });
sock.ev.on("lid-mapping.update", (m) => log({ ev: "lid-mapping.update", ...m }));
sock.ev.on("messaging-history.status", (s) => log({ ev: "history.status", syncType: s.syncType, status: s.status }));
sock.ev.on("messages.upsert", ({ messages, type }) => { for (const m of messages) log({ ev: "messages.upsert", type, sample: { remoteJid: m.key?.remoteJid, remoteJidAlt: m.key?.remoteJidAlt, participant: m.key?.participant, pushName: m.pushName, verifiedBizName: m.verifiedBizName, msgType: m.message ? Object.keys(m.message) : null } }); });

// Probe helpers after connect.
sock.ev.on("connection.update", async (u) => {
  if (u.connection !== "open") return;
  await new Promise(r => setTimeout(r, 20000));
  // Try onWhatsApp + business profile + pfp for a few known businesses if we have jids
  const cand = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8").split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  const bizJids = [...new Set(cand.filter(e => e.ev === "chat" && nameHit(e.sample?.name)).map(e => e.sample.id))].slice(0, 6);
  log({ ev: "PROBE.bizJids", bizJids });
  for (const jid of bizJids) {
    try { const bp = await sock.getBusinessProfile(jid); log({ ev: "getBusinessProfile", jid, bp }); } catch (e) { log({ ev: "getBusinessProfile.err", jid, e: String(e) }); }
    try { const pfp = await sock.profilePictureUrl(jid, "image"); log({ ev: "profilePictureUrl", jid, pfp }); } catch (e) { log({ ev: "profilePictureUrl.err", jid, e: e?.output?.statusCode || String(e) }); }
  }
  // the person to probe: WA_PROBE_NUMBER (digits); phone numbers never go into the repo (TASK-793)
  const probe = (process.env.WA_PROBE_NUMBER ?? "").replace(/\D/g, "");
  for (const jid of probe ? [`${probe}@s.whatsapp.net`, `${probe}:0@s.whatsapp.net`] : []) {
    try { const r = await sock.onWhatsApp(jid); log({ ev: "onWhatsApp", jid, r }); } catch (e) { log({ ev: "onWhatsApp.err", jid, e: String(e) }); }
    try { const pfp = await sock.profilePictureUrl(jid, "image"); log({ ev: "probe.pfp", jid, pfp }); } catch (e) { log({ ev: "probe.pfp.err", jid, e: e?.output?.statusCode || String(e) }); }
  }
  log({ ev: "PROBE.done", chatsSeen, contactsSeen, msgsSeen });
  await new Promise(r => setTimeout(r, 3000));
  process.exit(0);
});

setTimeout(() => { log({ ev: "TIMEOUT" }); process.exit(0); }, 180000);
