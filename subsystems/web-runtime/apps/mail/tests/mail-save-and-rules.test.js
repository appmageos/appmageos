// The commands behind "Save Mail as File" and "Rules…" (docs/usage.md M15 and "Save Mail as File"), run as the Assistant runs them.
import test from "node:test";
import assert from "node:assert/strict";
import { OsMailApp } from "../src/client/components/OsMailApp.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { draftServer, openScreen } from "./helpers/composer-screen.js";

const MAIL = { id: "a", threadId: "t-a", accountId: "acc_1", subject: "About a", flags: {}, from: { name: "Bob", address: "bob@example.org" }, to: [{ address: "me@example.com" }], textBody: "Text", attachments: [] };

/** Mail's commands over the real store; `answer` stands for the server. */
async function withApp(run, answer = () => undefined) {
  const server = draftServer(), storage = globalThis.localStorage, kept = new Map();
  const style = Object.getOwnPropertyDescriptor(OsMailApp.prototype, "applyStyles");
  globalThis.localStorage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  Object.defineProperty(OsMailApp.prototype, "applyStyles", { configurable: true, value() {} });
  const screen = await openScreen(async (method, args) => {
    const own = await answer(method, args);
    if (own !== undefined) return own;
    if (method === "MailRpc.getMessage") return structuredClone(MAIL);
    if (["MailRpc.getThread", "MailRpc.getMessages"].includes(method)) return [structuredClone(MAIL)];
    return server.answer(method, args);
  });
  let app;
  try {
    await screen.store.closeComposer({ save: false });
    app = new OsMailApp({ appClient: null });
    Object.assign(app, { store: screen.store, composerModal: screen.composer, _mailLoaded: true });
    const controller = Object.create(UiController.prototype);
    Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "mail", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: "mail", generation: 1 }; } });
    app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady();
    await run({ app, screen, store: screen.store });
  } finally {
    if (app) { app.store = null; app.composerModal = null; app.destroy(); }
    screen.leave();
    if (style) Object.defineProperty(OsMailApp.prototype, "applyStyles", style); else delete OsMailApp.prototype.applyStyles;
    globalThis.localStorage = storage;
  }
}

test("mail.message.save saves the open mail and says where; a file that couldn't be written is a failure", async () => {
  let place = { path: "/home/me/Downloads/About a.eml" };
  await withApp(async ({ app, screen, store }) => {
    await assert.rejects(app.saveMail({}), "no mail is open");
    store.setState({ selectedMessageId: "a", selectedMessage: structuredClone(MAIL) });
    assert.equal((await app.saveMail({})).result.path, place.path);
    assert.equal(screen.called("MailRpc.saveMail").at(-1).messageId, "a");
    place = null;
    await assert.rejects(app.saveMail({}), { code: "CONTROL_NOT_ACTIONABLE" });
  }, (method) => { if (method !== "MailRpc.saveMail") return undefined; if (!place) throw new Error("No space"); return place; });
});

test("mail.rules.open opens the rules, for the sender of the open mail when asked; without an open mail it says so", () => withApp(async ({ app, store }) => {
  const opened = [];
  app.rulesDialog = { isOpen: false, destroy() {}, async open(rule) { opened.push(rule); this.isOpen = true; } };
  await assert.rejects(app.openRules({ fromOpenMail: true }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.deepEqual(opened, []);
  assert.equal((await app.openRules({})).verification.passed, true);
  store.setState({ selectedMessageId: "a", selectedMessage: structuredClone(MAIL) }); await app.openRules({ fromOpenMail: true });
  assert.deepEqual(opened, [null, { match: { from: "bob@example.org" } }]);
}));
