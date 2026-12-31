// What a search box reports to a program that reads its state (the Assistant, os-cfg). The box searches as the person
// and shows them everything, but results of a private kind (what they copied) are left out here. The kinds left out are
// those the search may show, whether something matched or not: saying that something matched would answer the question too.

/** The results a program may hear of. One that doesn't say what it shows (`private`, from OmniSearchService) is left out. */
export const reportedResults = (results) => (results || []).filter((item) => Array.isArray(item?.private) && !item.private.length);

/** `kinds`: the private kinds the search may show, from its answer. */
export function leftOutOf(kinds) {
  return kinds?.length ? { leftOut: [...kinds], note: "Results of these kinds are never listed here, so this does not say whether there are any. If what you look for may be there, say so and ask whether to look." } : {};
}

/**
 * The first `limit` results, and always the first `held`. One of a private kind takes no place of another, as in the
 * server's answer (firstResults in PrivateSearch.js): the reported list would otherwise be one shorter.
 */
export function firstResults(items, limit, held = 0) {
  let open = 0;
  return items.filter((item, at) => (item.private?.length ? open < limit : ++open <= limit) || at < held);
}
