import { BrowserFaviconCache } from "./BrowserFaviconCache.js";

/**
 * What the New Tab page shows of this profile. The page is loaded like every tab, in the tabs' own
 * web session, whose storage is not the window's: it can't read the history, the icons or the
 * settings itself. The window hands them over, into its own page only.
 */
const KEPT = "newTabContent", ARRIVED = "browser:new-tab-content";
// More than the page shows, so that it stays full when the person removed some.
const MOST = 24;

export const siteOf = (url) => {
  try { return new URL(url).hostname.replace(/^www\./u, ""); } catch { return ""; }
};

/** The visited sites, most visited first: one entry for each site, with the address of its last visit. */
export function mostVisited(entries, faviconCache) {
  const sites = new Map();
  for (const { url, visitCount, lastVisitTime, favicon } of entries) {
    const title = /^https?:/iu.test(url || "") && siteOf(url);
    if (!title) continue;
    const site = sites.get(title) ?? { title, url, visits: 0, last: -1, favicon: null };
    site.visits += visitCount || 1;
    if ((lastVisitTime || 0) > site.last) Object.assign(site, { url, last: lastVisitTime || 0, favicon: favicon || site.favicon });
    else site.favicon ??= favicon || null;
    sites.set(title, site);
  }
  return [...sites.values()].sort((a, b) => b.visits - a.visits || b.last - a.last).slice(0, MOST)
    .map(({ title, url, favicon }) => ({ title, url, icon: faviconCache.get(url) || (BrowserFaviconCache.accepts(favicon) ? favicon : null) }));
}

/** The script that puts `content` into the page at `pageUrl`; in any other page it does nothing. */
export function handOver(pageUrl, content) {
  return `if (location.href === ${JSON.stringify(pageUrl)}) { document.documentElement.dataset.${KEPT} = ${JSON.stringify(JSON.stringify(content))}; document.dispatchEvent(new Event(${JSON.stringify(ARRIVED)})); }`;
}

/** In the page: calls `show` with what the window handed over, now and each time. Returns how to stop. */
export function whenHandedOver(show) {
  const take = () => {
    const { dataset } = document.documentElement, kept = dataset[KEPT];
    if (!kept) return;
    delete dataset[KEPT];
    show(JSON.parse(kept));
  };
  document.addEventListener(ARRIVED, take);
  take();
  return () => document.removeEventListener(ARRIVED, take);
}
