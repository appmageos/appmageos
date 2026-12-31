// An address book account on a test server in a container of this computer, for the requests to the Assistant: a person
// deleted there and changed here, and an account that lost many people at once. Other online contacts are never touched:
// with one connected it does not start.
import { LiveApp } from "./live-app.mjs";
import { leftOver, startDavServer } from "./dav-server.mjs";
import { hold } from "./stand-in.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Contacts", name: "Contacts" });
app.target = null;
const rpc = (method, params) => app.rpc(method, params);
const card = (name, uid) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${name}`, `N:${name.split(" ").reverse().join(";")};;;`, "TEL;TYPE=CELL:+12025550160", "END:VCARD"];
const remove = async (accountId) => {
  const { unsent } = await rpc("AccountRpc.accountRemoval", { accountId }).catch(() => ({ unsent: { count: 0, unknown: [] } }));
  return rpc("AccountRpc.removeAccount", { accountId, ...(unsent.unknown.length ? { loseUnsent: "unknown" } : unsent.count ? { loseUnsent: unsent.count } : {}) });
};

try {
  for (const { id } of (await rpc("AccountRpc.listAccounts")).filter(leftOver)) await remove(id);
  if ((await rpc("AccountRpc.listAccounts")).some((item) => item.services?.contacts?.enabled)) throw new Error("Another online account with contacts is connected here, and Sync would reach it too");
  const dav = await startDavServer({ users: ["anna"] });
  app.cleanup(() => dav.close());
  const { cards } = dav.users.anna;
  for (const name of ["Kai Berg", "Lena Holm", "Max Lund"]) await cards.put(name.replace(" ", "-"), card(name, name.replace(" ", "-")));
  const account = await rpc("AccountRpc.addAccount", dav.users.anna.account);
  app.cleanup(() => remove(account.id));
  const sync = () => rpc("ContactsRpc.syncNow", { accountId: account.id });
  const all = async () => { const found = await rpc("ContactsRpc.listContacts", {}); return Array.isArray(found) ? found : found.contacts; };
  const here = async (name) => (await all()).find((item) => item.displayName === name);
  await sync();
  await app.until(() => here("Kai Berg"), "The account's people did not come", 60_000);
  let round = 0;
  await hold({
    changed: async () => {
      const name = "Nora Falk";
      if (!(await cards.find(`FN:${name}`))) await cards.put(`nora-${Date.now()}`, card(name, `nora-${Date.now()}`));
      await sync();
      const nora = await app.until(async () => { const now = await here(name); return now && !now.change && now; }, `${name} did not come from the account`, 60_000);
      await cards.remove((await cards.find(`FN:${name}`)).href);
      await rpc("ContactsRpc.updateContact", { contactId: nora.id, phones: [{ value: "+12025550161" }] });
      await sync().catch(() => {});
      await app.until(async () => (await here(name))?.change?.choices?.length, "Contacts does not ask", 60_000);
    },
    gone: async () => {
      round += 1;
      const names = Array.from({ length: 14 }, (_, index) => `Guest ${round}-${index + 1}`), hrefs = [];
      for (const name of names) hrefs.push(await cards.put(name.replace(" ", "-"), card(name, `${name.replace(" ", "-")}-${Date.now()}`)));
      await sync();
      await app.until(async () => (await all()).filter((item) => item.displayName.startsWith(`Guest ${round}-`)).length === names.length, "The people did not come from the account", 60_000);
      for (const href of hrefs) await cards.remove(href);
      await sync().catch(() => {});
    },
  });
} finally { await app.finish(); }
