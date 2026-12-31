// The search of everything (OmniSearch) also finds the person's own things of a private kind, such as what they copied.
// Each provider says which kinds its results show (`static holds = ["clipboard"]`), or why none
// (`static holds = { none: "<reason>" }`). For the Assistant, a provider of a kind its conversation was not asked for is
// not searched, and the answer says which kinds were left out. It never says whether something matched: that would
// answer the question too. The person's own search is not touched. A provider that says nothing counts as every kind,
// and the agent catalogue refuses it.
import { PRIVATE_KINDS } from "./PrivateReads.js";
import { readerOf } from "./PrivateNotifications.js";

/** What is wrong with a provider's `holds`, or "". */
export function holdsProblem(holds) {
  if (Array.isArray(holds)) return holds.length && holds.every((kind) => PRIVATE_KINDS.includes(kind)) ? "" : `holds names the kinds it shows: ${PRIVATE_KINDS.join(", ")}`;
  return typeof holds?.none === "string" && holds.none.trim().length > 10 ? "" : 'holds is missing: the private kinds its results show, or { none: "<why none>" }';
}

/** The private kinds a provider's results show. */
export const kindsOfProvider = (provider) => {
  const { holds } = provider.constructor;
  if (holdsProblem(holds)) return PRIVATE_KINDS;
  return Array.isArray(holds) ? holds : [];
};

/** A provider's results, each with the private kinds it shows (`private`, empty for none), for whoever passes them on. */
export const markedResults = (provider, items) => items.map((item) => ({ ...item, private: [...kindsOfProvider(provider)] }));

/**
 * The first `limit` results. One of a private kind takes no place of another: a list that is told without it would
 * otherwise be one shorter, which says that something matched. The private ones are counted for themselves.
 */
export function firstResults(items, limit) {
  let open = 0, own = 0;
  return items.filter((item) => (item.private?.length ? open < limit && ++own <= limit : ++open <= limit));
}

/** Every private kind these providers may show. */
export const kindsOfProviders = (providers) => [...new Set(providers.flatMap(kindsOfProvider))];

/** The providers this caller's answer may come from: { allowed, left }. `left` is null, or { leftOut: ["clipboard"], note }. */
export function providersFor(providers, { context = {}, readsOf = () => null } = {}) {
  const reader = readerOf(context, readsOf);
  if (!reader) return { allowed: providers, left: null };
  const leftOut = new Set();
  const allowed = providers.filter((provider) => {
    const kinds = kindsOfProvider(provider).filter((kind) => reader.steers(kind));
    for (const kind of kinds) leftOut.add(kind);
    return !kinds.length;
  });
  if (!leftOut.size) return { allowed, left: null };
  return { allowed, left: { leftOut: [...leftOut], note: "These were not searched, because the person did not ask for them. If what you look for may be there, say so and ask whether to look." } };
}
