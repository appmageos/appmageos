// Sync across the person's computers on one AppMage Account (browser bookmarks, open
// tabs, history when allowed, portable settings by category, copied text when allowed). Data is
// encrypted on the computer; the key is only for the person: the Assistant never sees the sync
// code, types it, starts over, or allows another computer to have the key.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import * as ask from "../helpers/settings-questions.js";

const KIND = z.enum(["bookmarks", "tabs", "history"]);
const bookmark = z.object({ id: z.string().min(1).max(128), data: z.object({ title: z.string().max(500).optional(), url: z.string().max(4096), folder: z.string().max(200).optional(), icon: z.string().max(64).nullable().optional() }).passthrough() });
const tab = z.object({ title: z.string().max(500).optional(), url: z.string().max(4096) }).passthrough();

export default class AccountSyncRpc extends BaseRpc {
  service() {
    return this.appServer.getService("AccountSyncService");
  }

  async guard(callback) {
    try {
      return await callback();
    } catch (error) {
      return { ok: false, code: error.code || "SYNC_FAILED", error: error.message };
    }
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", everyday: true,
    description: "Sync across the person's computers on their AppMage Account: on or off, which kinds (bookmarks, open tabs, history, settings, copied text) and settings categories, when each last synced, the last problem and what to do next.",
    intents: ["is sync on", "are my bookmarks syncing", "when did my browser last sync", "sync status"],
    schema: z.object({}).optional(),
  })
  async status() {
    return this.guard(async () => (await this.service()).status());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AccountSyncRpc.status",
    description: "Turn sync on or off, or choose what syncs: bookmarks, open tabs, history, settings (with categories such as appearance, keyboard, desktop, accessibility, notifications, language), Store apps, online accounts, saved Wi-Fi and copied text (text only, a few minutes). Synced data is encrypted on this computer before it goes to the account.",
    intents: ["turn on sync", "sync my bookmarks", "stop syncing my history", "turn off browser sync", "sync my history too", "sync my settings", "stop syncing my keyboard shortcuts", "share my clipboard with my other computer", "copy and paste between my computers"],
    schema: z.object({
      on: z.boolean().optional().describe("Sync on or off"),
      kinds: z.object({ bookmarks: z.boolean().optional(), tabs: z.boolean().optional(), history: z.boolean().optional(), settings: z.boolean().optional(), clipboard: z.boolean().optional(),
        apps: z.boolean().optional(), accounts: z.boolean().optional(), wifi: z.boolean().optional() }).strict().optional().describe("Which kinds sync (apps: Store app list; accounts: online accounts; wifi: saved networks)"),
      categories: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,20}$/u), z.boolean()).optional().describe("Settings categories on or off, e.g. {\"keyboard\": false}"),
      auto: z.object({ apps: z.boolean().optional() }).strict().optional().describe("Install the person's apps automatically on this computer (joining Wi-Fi automatically is the person's, in Settings)"),
      chosen: z.boolean().optional().describe("The person has picked what syncs (the screen after sign-in)"),
    }).strict(),
  })
  async set(input = {}) {
    return this.guard(async () => (await this.service()).setSync(input || {}));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AccountSyncRpc.status",
    description: "Sync now: take what changed on the person's other computers and send what changed here, for every kind that's on.",
    intents: ["sync now", "sync my browser now", "get my bookmarks from my other computer"],
    schema: z.object({}).optional(),
  })
  async syncNow() {
    return this.guard(async () => (await this.service()).syncNow());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "outward", check: "AccountSyncRpc.status",
    description: "Install the person's Store apps from their other computers on this one (all offered apps, or the given app ids). Apps that ask for permissions still wait for the person.",
    intents: ["install my apps from my other computer", "get my apps on this computer"],
    schema: z.object({ appIds: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u)).max(200).optional() }).strict().optional(),
  })
  async installSyncedApps(input = {}) {
    return this.guard(async () => (await this.service()).installSyncedApps(input || {}));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", everyday: true,
    description: "The computers that sync with the person's account (name, computer or phone, last seen; this one marked).",
    intents: ["which computers sync", "computers I sync to", "where is my data synced"],
    schema: z.object({}).optional(),
  })
  async computers() {
    return this.guard(async () => (await this.service()).computers());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.removeComputer }, risk: "outward", check: "AccountSyncRpc.computers",
    description: "Remove a computer from sync: a new sync key goes to the remaining computers, and the removed one can no longer read what syncs. The person's own decision.",
    schema: z.object({ computerId: z.string().min(1).max(64), reason: z.enum(["removed", "lost"]).optional() }).strict(),
  })
  async removeComputer(input) {
    return this.guard(async () => (await this.service()).removeComputer(input));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", agent: false, closed: "question", risk: "local-write",
    description: "The person says they saved the recovery code for the current sync key. One-way for that key; afterwards showing the code needs their password.",
    schema: z.object({}).strict().optional(),
  })
  async acknowledgeRecoveryCode() {
    return this.guard(async () => (await this.service()).acknowledgeRecovery());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.wifiAutoJoin }, risk: "local-write", check: "AccountSyncRpc.status",
    description: "Join the person's synced Wi-Fi networks automatically on this computer (visible, non-hidden networks only). The person's own consent.",
    schema: z.object({ on: z.boolean() }).strict(),
  })
  async setWifiAutoJoin({ on }) {
    return this.guard(async () => (await this.service()).setWifiAutoJoin({ on }));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.joinSyncedWifi }, risk: "outward", check: "AccountSyncRpc.status",
    description: "Join one saved Wi-Fi network from the person's other computers with its synced password. The person's own consent, per network.",
    schema: z.object({ ssid: z.string().min(1).max(64) }).strict(),
  })
  async joinSyncedWifi({ ssid }) {
    return this.guard(async () => (await this.service()).joinSyncedWifi({ ssid }));
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The tabs open on the person's other computers (by computer), from browser sync. Open one with the browser's open-URL command.",
    intents: ["tabs from my other computer", "what tabs do I have open on my laptop", "open the tab I had on my other machine", "tabs on my desktop"],
    schema: z.object({}).optional(),
  })
  async otherTabs() {
    return this.guard(async () => (await this.service()).otherTabs());
  }

  @rpcMethod({ paths: { "items[].data.folder": "none" }, destinations: { "items[].data.url": "none", "items[].url": "none" }, permission: "system-only", agent: false, risk: "local-write",
    description: "The Browser's sync step for one kind: hands what it holds now, gets back what it should hold (for tabs: every computer's).",
    schema: z.object({
      kind: KIND,
      items: z.union([z.array(bookmark).max(5000), z.array(tab).max(500), z.array(z.object({ id: z.string().min(1).max(128), data: z.object({ url: z.string().max(4096) }).passthrough() })).max(1000)]).nullable().optional(),
      deleted: z.array(z.object({ id: z.string().min(1).max(128), at: z.number().nonnegative() }).strict()).max(5000).optional().describe("What the person deleted here, with the time; what is only missing in items stays"),
      cleared: z.array(z.object({ from: z.number().nonnegative(), at: z.number().nonnegative() }).strict()).max(100).optional().describe("History deleted here: visits from one time to another"),
    }).strict(),
  })
  async reconcile({ kind, items = null, deleted, cleared }) {
    return this.guard(async () => (await this.service()).reconcile(kind, items, { deleted, cleared }));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", agent: false, closed: "secret", risk: "read", sensitive: true,
    description: "The recovery (sync) code: unlocks sync on a new computer with no other device. For the person's own eyes only; once they saved it, it needs their login password.",
    schema: z.object({ password: z.string().max(1024).optional() }).strict().optional(),
  })
  async syncCode(input = {}) {
    return this.guard(async () => (await this.service()).syncCode({ password: input?.password }));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", agent: false, closed: "secret", risk: "local-write",
    description: "Use the sync code from another of the person's computers on this one.",
    schema: z.object({ code: z.string().min(10).max(120) }).strict(),
  })
  async useSyncCode({ code }) {
    return this.guard(async () => (await this.service()).useSyncCode(code));
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "read",
    description: "Open Settings at Online Accounts, where the person allows another computer to sync.",
    schema: z.object({}).optional(),
  })
  async openSettings() {
    return this.guard(async () => (await this.service()).openSettings());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.requestKey }, risk: "outward", check: "AccountSyncRpc.status",
    description: "Ask the person's other computers for the sync key: they show this computer's check code and the person allows it there.",
    schema: z.object({}).optional(),
  })
  async requestKey() {
    return this.guard(async () => (await this.service()).requestKey());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "The person's other computers asking for the sync key, each with the check code it shows.",
    schema: z.object({}).optional(),
  })
  async keyRequests() {
    return this.guard(async () => (await this.service()).keyRequests());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.approveKeyRequest }, risk: "outward", check: "AccountSyncRpc.keyRequests",
    description: "The person allows another of their computers to sync, after checking it shows the same code: the key is sealed to that computer only.",
    schema: z.object({ computerId: z.string().min(1).max(64), requestId: z.string().min(1).max(32) }).strict(),
  })
  async approveKeyRequest(input) {
    return this.guard(async () => (await this.service()).approveKeyRequest(input));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.declineKeyRequest }, risk: "outward", check: "AccountSyncRpc.keyRequests",
    description: "The person refuses another computer's request for the sync key.",
    schema: z.object({ computerId: z.string().min(1).max(64) }).strict(),
  })
  async declineKeyRequest(input) {
    return this.guard(async () => (await this.service()).declineKeyRequest(input));
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.checkKeyGrant }, risk: "local-write", check: "AccountSyncRpc.status",
    description: "Check whether another computer has allowed this one, and take the sync key if so.",
    schema: z.object({}).optional(),
  })
  async checkKeyGrant() {
    return this.guard(async () => (await this.service()).checkKeyGrant());
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", asksPerson: { says: ask.startOver }, risk: "outward", check: "AccountSyncRpc.status",
    description: "Start sync over with a new key: what was synced is forgotten at the account and the other computers need the new sync code.",
    schema: z.object({}).optional(),
  })
  async startOver() {
    return this.guard(async () => (await this.service()).startOver());
  }
}
