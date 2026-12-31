// A messenger for Chat's live test: it stands where the WhatsApp bridge of one account stands, at that account's own
// socket, and answers as the bridge does. Chat's adapter finds the socket there and so never starts the real bridge: nothing
// reaches WhatsApp and nobody is written to. The two people it knows and their numbers are made up.
// Before the test ends the account is removed (close()), while this still listens: without it the real bridge would start.
import net from "node:net";
import { randomBytes } from "node:crypto";
import { chmod, chown, lstat, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";

export const NOT_CONNECTED = "WhatsApp bridge not connected (state: disconnected)";
export const ANNA = Object.freeze({ phone: "+12025550121", name: "Anna Test" });
export const BERT = Object.freeze({ phone: "+12025550122", name: "Bert Test" });
/** A number that is not at the messenger. */
export const NOBODY = "+12025550129";
const ME = Object.freeze({ phone: "+12025550120", name: "Live Test" });
const digits = (phone) => String(phone).replace(/\D/gu, "");
export const address = (person) => `${digits(person.phone || person)}@s.whatsapp.net`;

/** What the bridge does for Chat; each gets the call's parameters. tests/messenger-server.test.js holds it to the real one's names. */
export function answers(state, emit) {
  const online = () => { if (state.status !== "connected") throw new Error(NOT_CONNECTED); };
  const group = (jid) => { const found = state.groups.get(jid); if (!found?.members.has(address(ME))) throw new Error("item-not-found"); return found; };
  const now = () => ({ accountId: state.accountId, status: state.status, qrCode: null, qrDataUrl: null, user: state.user, isPaired: Boolean(state.user), newLink: state.newLink, historySync: state.history });
  const took = (params) => { online(); return { providerMessageId: params.messageId, conversationId: params.conversationId, timestamp: new Date().toISOString(), status: "sent" }; };
  const done = () => { online(); return { success: true }; };
  return {
    pair: () => { state.status = "connecting"; return now(); },
    connect: now, getStatus: now, disconnect: now, resetPairingLocally: now,
    linkSettled: () => { state.newLink = false; return { success: true }; },
    logout: () => { state.status = "logged_out"; return { success: true }; },
    setNetwork: () => ({ success: true }),
    allocateMessageId: () => ({ messageId: `3EB0${randomBytes(9).toString("hex").toUpperCase()}` }),
    sendMessage: took, sendMedia: took,
    sendReaction: done, pinMessage: done, editMessage: done, deleteMessage: done, readMessages: done, sendPresence: done, chatModify: done,
    updateBlockStatus: ({ jid, action }) => { online(); state.blocked[action === "block" ? "add" : "delete"](jid); return { success: true, status: "server_acknowledged" }; },
    onWhatsApp: ({ phone }) => { online(); const jid = address(phone); return { jid, exists: state.people.has(jid) }; },
    createGroup: ({ subject, participants }) => {
      online();
      const id = `1203630${Date.now()}@g.us`;
      state.groups.set(id, { subject, members: new Map([[address(ME), { admin: true }], ...participants.map((jid) => [jid, { admin: false }])]) });
      return { id, subject };
    },
    groupMembers: ({ jid }) => {
      online();
      const found = group(jid);
      return { id: jid, subject: found.subject, members: [...found.members].map(([id, { admin }]) => ({ id, phone: `+${digits(id.split("@")[0])}`, name: state.people.get(id)?.name || null, admin, isSelf: id === address(ME) })) };
    },
    groupParticipantsUpdate: ({ jid, participants, action }) => {
      online();
      const { members } = group(jid);
      return participants.map((id) => {
        const there = members.has(id), status = action === "add" ? (there ? "409" : "200") : there ? "200" : "404";
        if (status === "200") action === "add" ? members.set(id, { admin: false }) : members.delete(id);
        return { jid: id, status, also: [] };
      });
    },
    groupLeave: ({ jid }) => { online(); group(jid).members.delete(address(ME)); return { success: true }; },
    downloadMessageMedia: ({ providerMessageId }) => {
      online();
      const file = state.files.get(providerMessageId);
      if (!file) throw new Error("Message media is not available in the current WhatsApp cache");
      return file;
    },
    // The history comes again: Chat takes the messages of its own store away only after this says "complete".
    requestFullResync: () => {
      online();
      state.history = { state: "syncing", lastEventAt: null };
      setTimeout(() => { state.history = { state: "complete", lastEventAt: Date.now() }; }, 300);
      setTimeout(() => { for (const message of state.written) emit("message-received", message); }, 3000);
      return { accepted: true, paired: true, status: state.status };
    },
    getContacts: () => [],
    getChats: () => [...state.chats.values()],
    getMessages: () => [], getJidMap: () => ({}), getProfilePicture: () => null, requestAvatar: () => ({ queued: false }), resolveDisplayName: () => ({ name: null }),
    prioritizeConversation: () => ({ moved: 0 }), requestOlderHistory: () => ({ requested: false }),
    groupUpdateSubject: done, groupUpdateDescription: done, groupInviteCode: () => null, replayRawHistory: () => ({ replayed: 0 }), resyncAppState: () => ({ success: true }),
  };
}

/**
 * @param {{ uid: number|string, accountId: string, runtime?: string }} options the session it is for, and a new account's id
 */
export async function startMessenger({ uid, accountId, runtime = `/run/user/${uid}` }) {
  if (!/^wa_live[a-z0-9]+$/u.test(accountId)) throw new Error("The account of a live test is named wa_live…");
  const folder = path.join(runtime, "appmage", "whatsapp"), socket = path.join(folder, `${accountId}.sock`);
  const owner = await lstat(runtime);
  if (owner.uid !== Number(uid)) throw new Error("This is not the session's own folder");
  for (const dir of [path.dirname(folder), folder]) await mkdir(dir, { mode: 0o700 }).then(() => chown(dir, owner.uid, owner.gid), (error) => { if (error.code !== "EEXIST") throw error; });
  const others = (await readdir(folder)).filter((name) => name.endsWith(".sock"));
  if (others.length) throw new Error("A real WhatsApp bridge is on this machine: this never runs beside one");

  const state = { accountId, status: "disconnected", user: null, newLink: true, history: { state: "complete", lastEventAt: Date.now() },
    people: new Map([ME, ANNA, BERT].map((person) => [address(person), person])), groups: new Map(), chats: new Map(), files: new Map(), blocked: new Set(), written: [] };
  const calls = [], failing = new Map(), clients = new Set();
  const emit = (event, data) => { for (const client of clients) client.write(`${JSON.stringify({ event, data })}\n`); };
  const known = answers(state, emit);
  const answer = async ({ id, method, params }) => {
    calls.push({ method, params: params || {}, at: Date.now() });
    try {
      if (!Object.hasOwn(known, method)) throw new Error(`Unknown method: ${method}`);
      if (failing.has(method)) throw new Error(failing.get(method));
      return { id, result: await known[method](params || {}) };
    } catch (error) { return { id, error: error.message }; }
  };
  const server = net.createServer((client) => {
    clients.add(client);
    let rest = "";
    client.setEncoding("utf8");
    client.on("data", async (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) if (line.trim()) client.write(`${JSON.stringify(await answer(JSON.parse(line)))}\n`);
    });
    for (const end of ["close", "error"]) client.on(end, () => clients.delete(client));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  await chown(socket, owner.uid, owner.gid);
  await chmod(socket, 0o600);

  let number = 0;
  return {
    accountId, state, calls, me: ME,
    /** The calls of one method so far. */
    asked: (method) => calls.filter((call) => call.method === method).map((call) => call.params),
    /** The phone has confirmed the link. */
    link() {
      Object.assign(state, { status: "connected", user: { id: address(ME), phone: ME.phone, name: ME.name } });
      emit("connection-state", { status: "connected", user: state.user, newLink: state.newLink });
    },
    /** The messenger is out of reach, and back. */
    offline() { state.status = "disconnected"; emit("connection-state", { status: "disconnected" }); },
    online() { state.status = "connected"; emit("connection-state", { status: "connected", user: state.user }); },
    /** `method` fails with this text until it is told null. */
    fail(method, text) { if (text === null) failing.delete(method); else failing.set(method, text); },
    /** Somebody writes: to the person, or in a group. @returns the message's id at the messenger */
    writes(person, text, { to = null, file = null } = {}) {
      const id = `LIVE${String(++number).padStart(6, "0")}${randomBytes(4).toString("hex").toUpperCase()}`;
      const message = { id, providerMessageId: id, conversationId: to || address(person), providerConversationId: to || address(person), senderId: address(person), senderPhone: person.phone, senderName: person.name, pushName: person.name,
        text, timestamp: new Date().toISOString(), isFromSelf: false, ...(file ? { mediaType: file.kind, mimetype: file.mimeType, fileName: file.fileName, fileSize: file.size } : {}) };
      if (file) state.files.set(id, { filePath: file.filePath, mimeType: file.mimeType, fileName: file.fileName, size: file.size });
      state.written.push(message);
      emit("message-received", message);
      return id;
    },
    /** A chat the phone has, and one that was deleted there. */
    chat(person) { const id = address(person); state.chats.set(id, { id, name: person.name, unreadCount: 0, timestamp: new Date().toISOString() }); emit("chat-received", { id, name: person.name, pushName: person.name }); return id; },
    deleted(id) { state.chats.delete(id); emit("chat-deleted", { conversationId: id }); },
    status(providerMessageId, status) { emit("message-status-updated", { providerMessageId, status }); },
    async close() {
      for (const client of clients) client.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rm(socket, { force: true });
    },
  };
}
