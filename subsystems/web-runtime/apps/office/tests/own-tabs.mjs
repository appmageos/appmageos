// Which tabs of a running Office a script may touch: only those it opened itself. Work of the person, also what a crash left
// behind and Office opens again by itself, is never closed.
import path from "node:path";

/** Tabs that hold a document or unsaved work the script didn't make; an empty new tab holds nothing. */
export const foreignTabs = (tabs, folder, made = new Set()) => tabs.filter(tab => (tab.path || tab.dirty) && !ownTabs([tab], folder, made).length);
/** Tabs whose file is in the script's own folder, or that it made and hasn't saved yet. */
export const ownTabs = (tabs, folder, made = new Set()) => tabs.filter(tab => (tab.path ? tab.path.startsWith(`${path.resolve(folder)}/`) : made.has(tab.id)));
