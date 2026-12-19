// A background helper (a sub-agent: its thread is "subagent-<id>") browses in a tab of its own. An app command that
// acts on "the active tab or the given tab" would otherwise take over the tab the person, or another helper, is
// using: b3 on a test VM (2026-12-11), the venue helper navigated the tab the newsletter sign-up was filling, two page
// submits failed and the reply narrated "the browser tab has moved to a venue page".
//
// For a helper's command on a tabbed app:
//   - the app's own new-tab command opens the tab behind the one in front (background), and the tab it opened is
//     remembered as the helper's, so the person's tab stays in front and their own commands keep acting on it;
//   - a command with no tabId gets the helper's tab; when the helper has none yet, a navigation opens one with that
//     URL (the same outcome: the page is open), and any other command is refused with what to do;
//   - a command naming a tab the helper did not open is refused (it is the person's or another helper's).
// The person's own conversation (any other thread) is not changed.

const HELPER_THREAD = /^subagent-/u;

/** Apps whose commands act on "the active tab" when no tabId is given: the new-tab command and the navigation. */
export const TABBED_APPS = [
  { prefix: "browser.", newTab: "browser.tab.new", navigate: "browser.navigate", shared: ["browser.bookmark.toggle"] },
];

const appFor = id => TABBED_APPS.find(a => id.startsWith(a.prefix)) ?? null;

/** The first tabId anywhere in a command result (the semantic result nests the command's own return value). */
export function tabIdIn(result, depth = 0) {
  if (!result || typeof result !== "object" || depth > 8) return null;
  if (typeof result.tabId === "string" || typeof result.tabId === "number") return String(result.tabId);
  for (const v of Object.values(result)) { const t = tabIdIn(v, depth + 1); if (t) return t; }
  return null;
}

export class HelperTabs {
  constructor({ limit = 200 } = {}) { this.tabs = new Map(); this.limit = limit; }

  /** The helper's tabs on this app (a Set of tab ids). */
  own(threadId, app) {
    const key = `${threadId}\u0000${app.prefix}`;
    if (!this.tabs.has(key)) {
      if (this.tabs.size >= this.limit) this.tabs.delete(this.tabs.keys().next().value);
      this.tabs.set(key, new Set());
    }
    return this.tabs.get(key);
  }

  /**
   * What to run for this call: { args } (possibly with the helper's tabId, or turned into the app's new-tab command),
   * or { refused } (a result to return as it is). `after(plan, result)` records a tab the helper opened.
   */
  plan(args, threadId) {
    if (!HELPER_THREAD.test(String(threadId ?? "")) || args?.kind !== "command" || typeof args?.id !== "string") return { args };
    const app = appFor(args.id);
    if (!app || app.shared.includes(args.id)) return { args };
    const mine = this.own(threadId, app);
    const value = args.value && typeof args.value === "object" ? args.value : {};
    if (args.id === app.newTab) return { args: { ...args, value: { ...value, background: true } }, record: app };
    if (value.tabId !== undefined && value.tabId !== null && value.tabId !== "") {
      if (mine.has(String(value.tabId))) return { args };
      return { refused: { ok: false, code: "NOT_YOUR_TAB", error: `Tab ${value.tabId} is the person's or another helper's. A background helper works in its own tab: open one with ${app.newTab} {url}, then pass the tabId it returns.` } };
    }
    const last = [...mine].at(-1);
    if (last) return { args: { ...args, value: { ...value, tabId: last } } };
    if (args.id === app.navigate && typeof value.url === "string" && value.url.trim()) {
      return { args: { ...args, id: app.newTab, value: { url: value.url.trim(), background: true } }, record: app, opened: true };
    }
    return { refused: { ok: false, code: "OPEN_YOUR_OWN_TAB", error: `A background helper works in its own tab, not the one the person is using: open one with ${app.newTab} {url} first; later ${app.prefix}* commands then use it.` } };
  }

  /** Remembers the tab a helper's new-tab command opened. */
  after(plan, result, threadId) {
    if (!plan?.record) return result;
    const tab = tabIdIn(result);
    if (tab) this.own(threadId, plan.record).add(tab);
    return plan.opened && result && typeof result === "object" ? { ...result, note: `Opened in a new tab of your own${tab ? ` (tabId ${tab})` : ""}, so the person's tab stays as it was.` } : result;
  }
}
