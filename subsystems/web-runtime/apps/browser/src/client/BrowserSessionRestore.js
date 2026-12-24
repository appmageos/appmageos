/**
 * Which saved tabs load when the Browser restores its last session (B-TAB-4).
 *
 * Only the tab that was showing loads its page. Every other restored tab starts discarded: it keeps
 * its title, address and icon in the tab strip but has no page process and makes no network request
 * until it is selected, through the same path as a tab discarded for memory. Epiphany does the same
 * (`restore-session-delaying-loads`, on by default). A tab the person marked "keep active" loads at
 * once, because they asked for it to keep running.
 */
export function restorePlan(saved) {
  const tabs = (Array.isArray(saved?.tabs) ? saved.tabs : []).filter(tab => tab && typeof tab === "object");
  if (!tabs.length) return { tabs: [], activeTabId: null };
  const activeTabId = tabs.some(tab => tab.id && tab.id === saved.activeTabId) ? saved.activeTabId : tabs[0].id ?? null;
  return {
    activeTabId,
    tabs: tabs.map((tab, index) => {
      const active = activeTabId ? tab.id === activeTabId : index === 0;
      return {
        id: tab.id, title: tab.title, url: tab.url, favicon: tab.favicon, icon: tab.icon,
        pinned: tab.pinned, keepActive: tab.keepActive, isMuted: tab.isMuted,
        active,
        discarded: !active && !tab.keepActive
      };
    })
  };
}
