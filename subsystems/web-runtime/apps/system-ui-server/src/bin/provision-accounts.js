// Credential accounts in an `os-cfg accounts provision` plan (2026-12-04): SIP VoIP lines such as
// Telnyx carry a username, password and number instead of one API key. Added through
// AccountRpc.addAccount exactly as the Settings form does: every field in credentials, the
// non-secret ones also in config (where services read them). Never printed.

const SECRET_FIELD = /key|secret|token|password|credential|passphrase/i;

function accountsOf(list) {
  return Array.isArray(list) ? list : list?.accounts || [];
}

/** The account a plan entry describes, if it already exists: same provider, server and user
 * (an account without a username, such as Backblaze B2, by its label). */
function findExisting(accounts, entry) {
  const want = entry.credentials || {};
  // An account without a user name may list it as "" (Online Accounts does for B2).
  const user = (value) => (value === undefined || value === null || value === "" ? undefined : value);
  return accountsOf(accounts).find((a) => a.providerId === entry.provider
    && user(a.config?.username ?? a.username) === user(want.username)
    && (!want.server || a.config?.server === want.server)
    && (user(want.username) !== undefined || !entry.label || a.label === entry.label));
}

/**
 * Saves a plan's Assistant settings. Those that decide what the Assistant may do without asking are the person's own choice
 * in a window (UserAiSettingsStore.SETTINGS_THAT_LOOSEN): they go in a call of their own, so that a refusal of them leaves
 * the others saved, and is reported.
 */
export async function provisionAssistantSettings(settings, callRpc) {
  const { loosensTheRules } = await import("../server/ai/UserAiSettingsStore.js");
  const parts = [[], []], done = [];
  for (const entry of Object.entries(settings)) parts[loosensTheRules(Object.fromEntries([entry])) ? 1 : 0].push(entry);
  const [free, own] = parts.map((entries) => ({ keys: entries.map(([name]) => name), settings: Object.fromEntries(entries) }));
  if (free.keys.length) { await callRpc("AiAgentRpc.saveAgentSettings", { settings: free.settings, scope: "user" }); done.push({ name: "assistant", keys: free.keys }); }
  if (own.keys.length) {
    try { await callRpc("AiAgentRpc.saveAgentSettings", { settings: own.settings, scope: "user" }); done.push({ name: "assistant", keys: own.keys }); }
    catch (error) {
      if (error?.code !== "PAGE_ONLY") throw error;
      done.push({ name: "assistant", keys: own.keys, action: "skipped", reason: "only the person chooses these, in Settings > AI Agent" });
    }
  }
  return done;
}

export async function provisionCredentialAccount(entry, callRpc) {
  const credentials = { ...(entry.credentials || {}) };
  const existing = findExisting(await callRpc("AccountRpc.listAccounts", {}), entry);
  if (existing) return { provider: entry.provider, action: "unchanged", accountId: existing.id };
  const config = {};
  for (const [name, value] of Object.entries(credentials)) {
    if (name === "providerPreset" || SECRET_FIELD.test(name)) continue;
    if (value !== undefined && value !== "") config[name] = value;
  }
  const r = await callRpc("AccountRpc.addAccount", {
    providerId: entry.provider,
    ...(entry.label ? { label: entry.label } : {}),
    ...(credentials.username ? { username: credentials.username } : {}),
    credentials,
    config,
  });
  const account = r?.account || r;
  return { provider: entry.provider, action: "created", accountId: account?.id, health: account?.health };
}

/**
 * A cloud storage account's Cloud Drive (2026-12-09), so one provisioning run gives the account
 * and its drive in Files on any machine: `cloudDrive: {label}` on the plan entry. Created
 * through StorageRpc.createDrive, as Settings > Cloud Drives does, for the provisioning user;
 * a drive with the same label on the same account is left as it is.
 */
export async function provisionCloudDrive(entry, accountId, callRpc, uid) {
  const want = entry.cloudDrive;
  if (!want || !accountId) return null;
  const label = String(want.label || "Cloud Drive").slice(0, 80);
  const drives = await callRpc("StorageRpc.listDrives", {});
  const existing = (Array.isArray(drives) ? drives : []).find((d) => d.accountId === accountId && d.label === label);
  if (existing) return { drive: label, action: "unchanged", driveId: existing.driveId, state: existing.serviceState };
  const payload = { label, accountId, ...(Number.isInteger(uid) && uid > 0 ? { assignedUid: uid } : {}), ...(want.cacheMode ? { cacheMode: want.cacheMode } : {}) };
  const r = await callRpc("StorageRpc.createDrive", payload);
  return { drive: label, action: "created", driveId: r?.driveId, state: r?.serviceState };
}
