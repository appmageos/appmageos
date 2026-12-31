import { networkProblem } from "../helpers/network-problem.js";

/**
 * "Sync" of one online account: asks the services that hold its mail, contacts and calendars to sync it now, and says
 * what became of each. A sync that goes on longer than a person waits is answered as "running"; it isn't ended.
 */
const PATIENCE_MS = 20_000;

const SERVICES = {
  mail: { can: (p) => p.openMailbox || p.fetchMessages, name: "UnifiedMailService",
    sync: async (service, id) => { const r = await service.syncNow(id); return r?.status === "running" ? "running" : r?.success === true; } },
  contacts: { can: (p) => p.fetchContacts, name: "UnifiedContactsService",
    sync: async (service, id) => { const r = await service.syncSource(id, { force: true }); return r?.coalesced ? "running" : r?.success === true; } },
  // One round for all accounts; only this account's part of the answer counts here.
  calendar: { can: (p) => p.fetchCalendars && p.fetchCalendarEvents, name: "UnifiedCalendarService",
    sync: async (service, id) => {
      const mine = (round) => round?.accounts?.find((a) => a.accountId === id);
      let round = await service.syncAllAccounts();
      // A round that was already going on may have begun while this account was paused: then the next one counts.
      if (round?.coalesced && !mine(round)) round = await service.syncAllAccounts();
      return round?.coalesced && !mine(round) ? "running" : mine(round)?.ok === true;
    } },
};

/** { success, status?: "running", reason?: "paused" | "nothing" | "failed" | a network problem, services: { mail: "done" | "running" | "failed", … } } */
export async function syncAccountNow({ account, provider, appServer, connectivity, log, only = null, patienceMs = PATIENCE_MS }) {
  if (account.paused) return { success: false, reason: "paused", services: {} };
  if (connectivity?.state === "unavailable" || connectivity?.state === "blocked") return { success: false, reason: networkProblem(connectivity), services: {} };
  const names = Object.keys(SERVICES).filter((name) => (!only || only === name)
    && provider?.supportedServices?.includes(name) && SERVICES[name].can(provider) && account.services?.[name]?.enabled !== false);
  if (!names.length) return { success: false, reason: "nothing", services: {} };

  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve("running"), patienceMs); });
  const one = async (name) => {
    try {
      const service = await appServer?.getService?.(SERVICES[name].name);
      if (!service) throw new Error(`${SERVICES[name].name} isn't there`);
      const outcome = await SERVICES[name].sync(service, account.id);
      return outcome === "running" ? outcome : outcome ? "done" : "failed";
    } catch (error) {
      log?.warn?.("An account's sync failed", { accountId: account.id, service: name, error: error?.message });
      return "failed";
    }
  };
  const outcomes = await Promise.all(names.map((name) => Promise.race([one(name), late]))).finally(() => clearTimeout(timer));
  const services = Object.fromEntries(names.map((name, i) => [name, outcomes[i]]));
  if (outcomes.includes("failed")) return { success: false, reason: "failed", services };
  return outcomes.includes("running") ? { success: true, status: "running", services } : { success: true, services };
}
