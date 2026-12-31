// What every window with tabs lets the Assistant do with them. The window registers these (OsAppShellBase) and the
// catalogue is generated from the same lines (scripts/lib/agent-sources.mjs), so it can find them. No imports here.
const tabId = { type: "string", maxLength: 256, description: "A tab's id from the app's state. Left out: the tab in front." };

export const PIN_SCHEMA = { type: "object", additionalProperties: false, required: ["pinned"], properties: { tabId, pinned: { type: "boolean" } } };
export const CLOSE_SCOPE_SCHEMA = { type: "object", additionalProperties: false, required: ["scope"], properties: {
  tabId, scope: { type: "string", enum: ["others", "right"], description: "others: all but this tab; right: those to its right." },
  expectedTabIds: { type: "array", maxItems: 256, items: { type: "string", maxLength: 256 } }
} };

export const PIN_TAB = {
  id: "app.tab.pin.set", name: "Pin or unpin a tab", inputSchema: PIN_SCHEMA, risk: "local-write", everyday: true,
  description: "Pin or unpin one tab inside this app's window, so that it stays when other tabs are closed. Not the app's icon in the dock.",
  intents: ["pin this tab", "unpin this tab", "pin the tab", "keep this tab"]
};
export const CLOSE_TABS = {
  id: "app.tabs.close-scope", name: "Close other or right-hand tabs", inputSchema: CLOSE_SCOPE_SCHEMA, risk: "local-write",
  description: "Close several tabs of this app's window at once: all others, or those to the right. Pinned tabs stay; with unsaved work in one of them nothing is closed.",
  intents: ["close all other tabs", "close the other tabs", "close the tabs to the right"]
};
