// Leaving a mailing list in the Mail window (docs/usage.md M13): the address is shown first, and without a yes nothing happens.
import test from "node:test";
import assert from "node:assert/strict";
import { askToUnsubscribe } from "../src/client/unsubscribe.js";

const ADDRESS = "https://list.example.com/u?id=1";
async function press(way, { yes = true, answer = {}, address = ADDRESS } = {}) {
  const asked = [], calls = [], notices = [], former = globalThis.translationManager;
  globalThis.translationManager = undefined;
  const store = { notice: (text) => notices.push(text), loadThread: async () => {}, rpc: async (method, args) => { calls.push([method, args]); if (answer instanceof Error) throw answer; return answer; } };
  try {
    const done = await askToUnsubscribe({ store, message: { id: "m1", from: { name: "News" }, unsubscribe: { way, address, done: false } }, confirm: async (text) => { asked.push(text); return yes; } });
    return { done, asked, calls, notices };
  } finally { globalThis.translationManager = former; }
}

for (const [way, address] of [["web", ADDRESS], ["mail", "leave@example.com"], ["page", ADDRESS]]) {
  test(`${way}: the question shows sender and address; without a yes nothing is asked`, async () => {
    const { done, asked, calls } = await press(way, { yes: false, address });
    assert.equal(done, false);
    assert.ok(asked[0].includes("News") && asked[0].includes(address));
    assert.deepEqual(calls, []);
  });
}

test("after a yes exactly the shown address goes to the service", async () => {
  const { calls, notices } = await press("web", { answer: { success: true, way: "web" } });
  assert.deepEqual(calls, [["MailRpc.unsubscribe", { messageId: "m1", address: ADDRESS }]]);
  assert.match(notices[0], /has taken your request/u);
});

test("a page opens in the browser, and nothing is called done", async () => {
  const { calls, notices } = await press("page", { answer: { success: true, way: "page", open: ADDRESS } });
  assert.deepEqual([calls[1], notices], [["DesktopAppRegistryRpc.openUrl", { url: ADDRESS }], []]);
});

test("a refusal is said in plain words; a raw error is not shown", async () => {
  assert.match((await press("web", { answer: Object.assign(new Error("The list did not accept this. You can use the link in the mail instead."), { code: "MAIL_UNSUBSCRIBE_REFUSED" }) })).notices[0], /link in the mail/u);
  assert.equal((await press("web", { answer: new Error("ECONNRESET") })).notices[0], "That did not work. Try again.");
});
