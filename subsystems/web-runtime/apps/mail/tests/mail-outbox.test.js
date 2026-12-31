// Mail usage.md W5-W7 in the app: what a person sees and can do with a mail that has not gone.
import test from "node:test";
import assert from "node:assert/strict";
import { draftServer, openScreen } from "./helpers/composer-screen.js";
import { MailMessageList, outboxCard } from "../src/client/components/MailMessageList.js";
import { MailStateStore } from "../src/client/MailStateStore.js";

globalThis.translationManager ??= { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (whole, name) => values?.[name] ?? whole) };

const waiting = { id: "out_1", status: "waiting", createdAt: "2026-12-20T10:00:00Z", reason: { code: "OFFLINE", text: "The mail server can't be reached. It is sent as soon as there is a connection.", values: {} }, draft: { subject: "<b>Plan</b>", to: [{ name: "Ana", address: "ana@example.com" }], cc: [{ address: "cy@example.com" }] } };
const store = (answer) => {
  const calls = [];
  const s = new MailStateStore({ rpc: async (method, args) => { calls.push([method.split(".")[1], args]); return answer(method.split(".")[1], args); } });
  return { s, calls };
};

test("W6: a mail that did not go closes the composer, says once why, and a second Send can't follow", async () => {
  const server = draftServer();
  server.onSend = () => { server.outbox = [{ ...waiting }]; return { success: false, queued: true, outboxId: "out_1", status: "waiting", reason: waiting.reason }; };
  const screen = await openScreen(server.answer, { accountId: "acc_1", to: [{ name: "Ana", address: "ana@example.com" }], cc: [], bcc: [], subject: "Plan" });
  try {
    await Promise.all([screen.composer.send(), screen.composer.send()]);
    await screen.settle(5);
    const state = screen.store.getState();
    assert.equal(server.sent.length, 1);
    assert.equal(server.sent[0].revision, 1, "the server is told which text of the draft is sent");
    assert.equal(state.composer.isOpen, false);
    assert.match(state.actionReport.notice, /not sent yet.*Outbox.*can't be reached/u);
    assert.equal(state.outboxCount, 1);
  } finally { screen.leave(); }
});

test("W6: the Outbox is known at start and when it is opened, without any other list in it", async () => {
  const { s, calls } = store((name) => name === "getOutbox" ? [waiting] : name === "getMessages" ? [{ id: "m1" }] : {});
  await s.loadInitialData();
  assert.equal(s.getState().outboxCount, 1);
  calls.length = 0;
  s.setState({ activeFolder: "outbox" });
  await s.refreshMessages();
  assert.deepEqual(calls.map(([m]) => m), ["getOutbox"]);
  assert.deepEqual(s.getState().messages, []);
  s.destroy();
});

test("W6: a waiting mail shows everybody it goes to, its reason and its actions; one being sent has none", () => {
  const html = outboxCard(waiting);
  assert.match(html, /To: Ana, cy@example\.com/u);
  assert.match(html, /can(?:'|&#39;|&#039;)t be reached/u);
  assert.doesNotMatch(html, /<b>Plan/u);
  assert.deepEqual([...html.matchAll(/data-outbox-action="(\w+)"/gu)].map(m => m[1]), ["send", "edit", "delete"]);
  assert.match(outboxCard({ ...waiting, status: "uncertain" }), /data-outbox-action="sent"/u);
  assert.doesNotMatch(outboxCard({ ...waiting, status: "sending" }), /data-outbox-action/u);
});

test("W7: a mail that may have arrived is sent again only after the person says so; Edit opens it as a draft", async () => {
  const doubtful = { ...waiting, status: "uncertain" };
  const { s, calls } = store((name) => name === "getOutbox" ? [doubtful] : name === "editOutbox" ? { success: true, draftId: "draft_9" } : name === "getMessage" ? { id: "draft_9", revision: 1, accountId: "acc_1", subject: "Plan", to: doubtful.draft.to, flags: { draft: true } } : { success: true });
  s.setState({ outboxMessages: [doubtful], activeFolder: "outbox" });
  const list = Object.create(MailMessageList.prototype);
  list.store = s;
  let answer = false;
  s.confirm = async () => answer;
  const made = () => calls.filter(([m]) => /Outbox/u.test(m) && m !== "getOutbox");
  for (const action of ["send", "edit", "delete"]) await list.outboxAction(action, "out_1");
  assert.deepEqual(made(), [], "nothing happens to it when the person says no");
  answer = true;
  await list.outboxAction("send", "out_1");
  await list.outboxAction("sent", "out_1");
  await list.outboxAction("edit", "out_1");
  assert.deepEqual(made(), [["retryOutbox", { id: "out_1", sendAgain: true }], ["markOutboxSent", { id: "out_1" }], ["editOutbox", { id: "out_1" }]]);
  assert.equal(s.getState().composer.draft.draftId, "draft_9");
  s.destroy();
});

test("W6: an action the server refuses is said in plain words and the list stays true", async () => {
  const { s } = store((name) => { if (name === "getOutbox") return [waiting]; throw new Error("SQLITE_IOERR at 0x1"); });
  await s.discardOutbox("out_1");
  assert.equal(s.getState().actionReport.notice, "That did not work. The mail is still in the Outbox.");
  assert.equal(s.getState().outboxCount, 1);
  s.destroy();
});
