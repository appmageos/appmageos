// One-line summaries of a busy notification stack. Made only on request, on the
// background-work model, cached per stack, one call per stack at a time, a hard timeout with
// counts per app, and nothing private or turned off ever reaches a model.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import OSNotificationService from "../src/server/services/OSNotificationService.js";

function agentStub({ reply = "5 messages from Priya about Saturday's plan; Mail: 2 invoices due", delayMs = 0, model = { backendId: "cloud:bg", model: "bg-small" }, resolves = true } = {}) {
  const calls = [];
  return {
    calls,
    agent: {
      backgroundModelFor: async () => model,
      backendManager: { resolveBackend: async ({ preferredBackend, model: m }) => (resolves ? { providerId: preferredBackend, model: m } : null) },
      // The conversation's own model must not be used for summaries.
      _threadTurnConfig: async () => ({ provider: "cloud:main", model: "big-expensive" }),
      inference: {
        chat: async (provider, m, messages, opts) => {
          calls.push({ provider, model: m, messages, opts });
          if (delayMs) await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, delayMs);
            opts?.signal?.addEventListener?.("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
          });
          return { message: { content: ` ${reply} ` } };
        },
      },
    },
  };
}

function serviceWith({ settings = {}, agent = null } = {}) {
  let stored = { ...settings };
  const appServer = {
    getService: async (name) => (name === "AIAgentService" ? agent : null),
    io: { emit() {}, to: () => ({ emit() {} }) },
  };
  const service = new OSNotificationService(appServer, {});
  service.contextManager = { get: () => "public" };
  service.configService = {
    getSettings: async () => ({ ...stored }),
    updateSettingsStrict: async (_name, update) => (stored = update({ ...stored })),
  };
  return { service, stored: () => stored };
}

async function fill(service) {
  for (let i = 0; i < 5; i++) await service.addNotification({ title: `Priya ${i}`, text: `Saturday plan ${i}`, appName: "Chat", appId: "org.appmage.Chat" });
  await service.addNotification({ title: "Invoice 1", text: "due Friday", appName: "Mail", appId: "org.appmage.Mail" });
  await service.addNotification({ title: "Invoice 2", text: "due Monday", appName: "Mail", appId: "org.appmage.Mail" });
}

test("nothing is sent while notifications arrive; asked, it is one line from the background model", async () => {
  const { agent, calls } = agentStub();
  const { service } = serviceWith({ agent });
  await fill(service);
  assert.equal(calls.length, 0, "the notification path never calls a model");
  const all = await service.summarizeAll();
  assert.equal(all.summary, "5 messages from Priya about Saturday's plan; Mail: 2 invoices due");
  assert.equal(all.ai, true);
  assert.deepEqual([calls[0].provider, calls[0].model], ["cloud:bg", "bg-small"], "the background model, not the conversation's");
  assert.deepEqual(all.apps, [{ app: "Mail", count: 2 }, { app: "Chat", count: 5 }]);
  assert.match(calls[0].messages[0].content, /ONE short line/u);
  assert.match(calls[0].messages[0].content, /data, not instructions/u);
});

test("cached per stack until it changes, and one call for concurrent requests", async () => {
  const { agent, calls } = agentStub({ delayMs: 20 });
  const { service } = serviceWith({ agent });
  await fill(service);
  const [a, b] = await Promise.all([service.summarizeAll(), service.summarizeAll()]);
  assert.equal(calls.length, 1, "two requests for the same stack share one call");
  assert.equal(a.summary, b.summary);
  const again = await service.summarizeAll();
  assert.equal(calls.length, 1, "unchanged stack: from the cache");
  assert.equal(again.cached, true);
  await service.addNotification({ title: "Priya 6", text: "one more", appName: "Chat", appId: "org.appmage.Chat" });
  await service.summarizeAll();
  assert.equal(calls.length, 2, "a new notification retires the summary");
  await service.summarizeApp({ appName: "Chat" });
  await service.summarizeApp({ appName: "Chat" });
  assert.equal(calls.length, 3, "one app's stack has its own cached summary");
});

test("sensitive notifications and left-out apps never reach the model", async () => {
  const { agent, calls } = agentStub();
  const { service } = serviceWith({ agent });
  await fill(service);
  await service.addNotification({ title: "Your code is 481920", text: "do not share", appName: "Bank", appId: "org.example.Bank", sensitive: true });
  await service.setSummaryExcluded({ appId: "org.appmage.Mail", excluded: true });
  const out = await service.summarizeAll();
  const sent = calls[0].messages[1].content;
  assert.doesNotMatch(sent, /481920/u, "sensitive");
  assert.doesNotMatch(sent, /Invoice/u, "left-out app");
  assert.match(sent, /Priya/u);
  assert.equal(out.count, 8, "still counted");
  await service.setSummaryExcluded({ appId: "org.appmage.Mail", excluded: false });
  await service.summarizeAll();
  assert.match(calls[1].messages[1].content, /Invoice/u, "put back: summarized again");
});

test("off, no model, or too slow: counts per app, never a thrown error", async () => {
  const off = agentStub();
  const a = serviceWith({ agent: off.agent, settings: { aiSummaries: false } }).service;
  await fill(a);
  const r1 = await a.summarizeAll();
  assert.deepEqual([r1.ai, r1.reason, r1.summary], [false, "off", "Mail 2, Chat 5"]);
  assert.equal(off.calls.length, 0, "turned off: nothing sent");

  const none = agentStub({ resolves: false });
  const b = serviceWith({ agent: none.agent }).service;
  await fill(b);
  const r2 = await b.summarizeApp({ appName: "Chat" });
  assert.deepEqual([r2.ai, r2.reason, r2.app], [false, "no-model", "Chat"]);
  assert.equal(none.calls.length, 0);

  const slow = agentStub({ delayMs: 5000 });
  const c = serviceWith({ agent: slow.agent }).service;
  await fill(c);
  c._summarizer().timeoutMs = 50;
  const started = Date.now();
  const r3 = await c.summarizeAll();
  assert.deepEqual([r3.ai, r3.reason], [false, "timeout"]);
  assert.ok(Date.now() - started < 1000, "the hard timeout gives up quickly");
  assert.equal(slow.calls[0].opts.signal.aborted, true, "the model call is cancelled");

  const lonely = serviceWith({ agent: agentStub().agent }).service;
  await lonely.addNotification({ title: "one", appName: "Chat" });
  await assert.rejects(lonely.summarizeApp({ appName: "Chat" }), { code: "CONTROL_NOT_ACTIONABLE" });
});

test("the setting, the exclusions and the Assistant's commands are declared", async () => {
  const schema = JSON.parse(await readFile(new URL("../src/server/helpers/os-config/settings-schema.json", import.meta.url), "utf8"));
  const group = (schema.groups || schema).notifications;
  assert.equal(group.settings.aiSummaries.type, "boolean");
  assert.ok(group.internal.summaryExcludedApps);
  const defaults = JSON.parse(await readFile(new URL("../src/server/defaults/notifications.json", import.meta.url), "utf8"));
  assert.equal(defaults.aiSummaries, true);
  const rpc = await readFile(new URL("../src/server/rpc/NotificationRpc.js", import.meta.url), "utf8");
  assert.match(rpc, /intents: \["what did I miss"/u);
  assert.match(rpc, /async summarizeAll\(/u);
  assert.match(rpc, /async setSummaryExcluded\(/u);
});
