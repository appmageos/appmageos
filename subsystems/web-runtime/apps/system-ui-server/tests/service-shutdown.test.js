// At the end of a session ServiceRegistry calls destroy() on every service: each one then stops its timers, finishes
// what it writes and closes its database. A database left open also keeps its worker, so the process never ends.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BaseService } from "../../user-session-server/src/runtime-kit/index.js";
import { MailStorage } from "../src/server/mail/MailStorage.js";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";
import UnifiedContactsService from "../src/server/services/UnifiedContactsService.js";
import UnifiedChatService from "../src/server/services/UnifiedChatService.js";

const appServer = () => ({ isTestEnvironment: true, io: { emit() {}, on() {} }, getService: async () => null });

test("a service that only says what to do when the server stops gets that at the end of the session", async () => {
  let stopped = 0;
  class Plain extends BaseService { async onServerStop() { stopped += 1; } }
  await new Plain(appServer()).destroy();
  assert.equal(stopped, 1);
  await new (class extends BaseService {})(appServer()).destroy();
});

test("Mail, Calendar, Contacts and Chat close their database at the end of the session", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "shutdown-")), before = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dir;
  try {
    const mail = new UnifiedMailService(appServer()); mail.storage = new MailStorage({ baseDir: path.join(dir, "mail") });
    const services = { mail, calendar: new UnifiedCalendarService(appServer(), { baseDir: path.join(dir, "calendar") }), contacts: new UnifiedContactsService(appServer()), chat: new UnifiedChatService(appServer()) };
    for (const [name, service] of Object.entries(services)) {
      await service.initialize(); await service.onServerStart?.();
      const database = service.storage.sqliteDb || service.storage.db;
      const { worker } = database.sqlite;
      assert.ok(worker, `${name} is open`);
      const ended = new Promise((resolve) => worker.once("exit", () => resolve(true)));
      await service.destroy();
      const closed = await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 1000, false))]);
      if (!closed) await database.close();
      assert.ok(closed, `${name} closed its database`);
    }
  } finally {
    if (before === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = before;
    await rm(dir, { recursive: true, force: true });
  }
});
