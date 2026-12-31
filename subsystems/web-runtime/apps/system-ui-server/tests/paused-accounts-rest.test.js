// Pause stops an account's mail and calendars from syncing by themselves (its contacts did stop already).
import { test } from "node:test";
import assert from "node:assert/strict";
import UnifiedMailService from "../src/server/services/UnifiedMailService.js";
import UnifiedCalendarService from "../src/server/services/UnifiedCalendarService.js";

test("the mail and calendars of a paused account rest", async () => {
  const synced = [], accounts = [{ id: "a", providerId: "google", services: {} }, { id: "b", providerId: "google", services: {}, paused: true }];
  const mail = Object.assign(Object.create(UnifiedMailService.prototype), { _getMailAccounts: async () => accounts, _syncOne: async ({ id }) => { synced.push(`mail ${id}`); return { success: true }; }, flushOutbox: async () => {} });
  await mail._syncAll(false);
  const calendar = Object.assign(Object.create(UnifiedCalendarService.prototype), { appServer: { getService: async () => ({ listAccounts: () => accounts }) },
    _processMutationQueue: async () => {}, _broadcast() {}, _syncAccountCalendars: async ({ id }) => { synced.push(`calendar ${id}`); } });
  await calendar._runAccountSync();
  assert.deepEqual(synced, ["mail a", "calendar a"]);
});
