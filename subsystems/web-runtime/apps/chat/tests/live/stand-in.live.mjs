// Two made-up people and a group's worth of messages on a stand-in messenger, for the requests to the Assistant.
import { LiveApp } from "./live-app.mjs";
import { ANNA, BERT, address, startMessenger } from "./messenger-server.mjs";
import { hold } from "./stand-in.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Chat", name: "Chat" });
const ID = `wa_live${Date.now().toString(36)}`;
const chat = (method, params = {}) => app.rpc(`ChatRpc.${method}`, params);
const account = async () => { const all = await app.rpc("AccountRpc.listAccounts"); return (all.accounts || all).find((item) => item.id === ID) || null; };
const source = async () => (await chat("getSources")).find((item) => item.accountId === ID) || null;
try {
  if ((await chat("getSources")).some((item) => item.providerType !== "local")) throw new Error("There is a chat account on this machine");
  const wa = await startMessenger({ uid: app.uid, accountId: ID });
  app.cleanup(async () => { if (await account()) throw new Error("The test's account is still there"); await wa.close(); });
  app.cleanup(async () => { if (await account()) await app.rpc("AccountRpc.removeAccount", { accountId: ID }); await app.until(async () => !(await account()) && !(await source()), "The test's account is left"); });
  await app.rpc("AccountRpc.startWhatsAppPairing", { accountId: ID });
  wa.link();
  const { id } = await app.until(source, "The account is not in Chat");
  wa.chat(ANNA); wa.chat(BERT);
  const mine = async (person) => (await chat("getConversations", { sourceId: id, limit: 100 })).find((item) => item.providerConversationId === address(person)) || null;
  wa.writes(ANNA, "The dinner is at eight"); wa.writes(BERT, "Good morning");
  const anna = await app.until(() => mine(ANNA), "Anna's chat did not come");
  await app.until(() => mine(BERT), "Bert's chat did not come");
  await chat("sendMessage", { conversationId: anna.id, text: "I bring the bread" });
  await hold({
    news: async () => { wa.writes(BERT, "Are you there?"); await app.until(async () => (await mine(BERT)).unreadCount > 0, "It is not counted"); },
    unsent: async () => {
      wa.fail("sendMessage", "WhatsApp bridge not connected (state: disconnected)");
      await chat("sendMessage", { conversationId: anna.id, text: "This one waits" }).catch(() => {});
      await app.until(async () => (await chat("getUnsentMessages")).length > 0, "Nothing waits");
    },
  });
} finally { await app.finish(); }
