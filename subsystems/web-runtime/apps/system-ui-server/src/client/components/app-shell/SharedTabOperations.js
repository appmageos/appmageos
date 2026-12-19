import { contractError, validateContractInput } from "../../core/ApplicationContract.js";

const tabId = { type: "string", maxLength: 256 };
export const PIN_SCHEMA = { type: "object", additionalProperties: false, required: ["tabId", "pinned"], properties: { tabId, pinned: { type: "boolean" } } };
export const CLOSE_SCOPE_SCHEMA = { type: "object", additionalProperties: false, required: ["tabId", "scope"], properties: {
  tabId, scope: { type: "string", enum: ["others", "right"] },
  expectedTabIds: { type: "array", maxItems: 256, items: tabId }
} };
function tabs(owner) {
  if (owner.destroyed || owner._destroyed || !Array.isArray(owner.tabs)) throw contractError("STALE_TARGET", "Tab window is unavailable");
  const ids = owner.tabs.map(tab => String(tab.id));
  if (ids.length > 256) throw contractError("CONTROL_NOT_ACTIONABLE", "Tab inventory exceeds the operation bound");
  if (new Set(ids).size !== ids.length) throw contractError("AMBIGUOUS_TARGET", "Tab identity is not unique");
  return owner.tabs;
}
function exact(owner, id) {
  const tab = tabs(owner).find(item => String(item.id) === id);
  if (!tab) throw contractError("TARGET_NOT_FOUND", "Requested tab is absent");
  return tab;
}
export function pinSharedTab(owner, input) {
  validateContractInput(input, PIN_SCHEMA);
  const tab = exact(owner, input.tabId);
  if (Boolean(tab.pinned) !== input.pinned) owner.setTabPinned(tab.id, input.pinned);
  return { tabId: input.tabId, pinned: input.pinned };
}
export function verifySharedPin(owner, result) {
  return { passed: Boolean(exact(owner, result.tabId).pinned) === result.pinned, scope: "live-tab-presentation" };
}
export async function closeSharedTabs(owner, input, { interactive = false } = {}) {
  if (owner._sharedTabCloseToken) throw contractError("COMMAND_BUSY", "A tab closure is already running");
  const token = Symbol("tab-close"); owner._sharedTabCloseToken = token;
  try { return await closeSnapshot(owner, input, interactive); }
  finally { if (owner._sharedTabCloseToken === token) owner._sharedTabCloseToken = null; }
}
async function closeSnapshot(owner, input, interactive) {
  validateContractInput(input, CLOSE_SCOPE_SCHEMA);
  if (owner.config?.tabsClosable === false) throw contractError("CONTROL_NOT_ACTIONABLE", "This window does not allow tab closure");
  const original = [...tabs(owner)], anchor = exact(owner, input.tabId);
  const ids = original.map(tab => String(tab.id));
  if (input.expectedTabIds && JSON.stringify(ids) !== JSON.stringify(input.expectedTabIds)) throw contractError("STALE_TARGET", "Tab inventory changed");
  const selected = (input.scope === "right" ? original.slice(original.indexOf(anchor) + 1) : original.filter(tab => tab !== anchor))
    .filter(tab => !tab.pinned && tab.closable !== false);
  const document = id => owner.documentTabs?.find(tab => String(tab.id) === id);
  const documents = new Map((owner.documentTabs || []).map(tab => [String(tab.id), tab]));
  if (!interactive && selected.some(tab => tab.dirty || document(String(tab.id))?.dirty)) throw contractError("CONTROL_NOT_ACTIONABLE", "Save or explicitly discard dirty tabs before bulk close");
  const generation = owner.uiController?.generation;
  const guard = () => {
    tabs(owner);
    if (owner.uiController?.generation !== generation || !tabs(owner).some(tab => String(tab.id) === input.tabId)) throw contractError("STALE_TARGET", "Tab window or anchor changed");
    if (documents.has(input.tabId) && document(input.tabId) !== documents.get(input.tabId)) throw contractError("STALE_TARGET", "Anchor document was replaced");
  };
  const closedIds = [], protectedIds = original.filter(tab => tab.pinned || tab === anchor || tab.closable === false).map(tab => String(tab.id));
  for (const target of selected) {
    guard(); const id = String(target.id), current = exact(owner, id);
    if (documents.has(id) && document(id) !== documents.get(id)) throw contractError("STALE_TARGET", "Target document was replaced");
    if (current.pinned || current.closable === false || (!interactive && (current.dirty || document(id)?.dirty))) throw contractError("STALE_TARGET", "A target tab changed while closing");
    await owner.closeTab(current.id);
    guard();
    if (tabs(owner).some(tab => String(tab.id) === id)) throw contractError("CANCELLED", "Tab close was cancelled or not completed");
    closedIds.push(id);
  }
  return { anchorId: input.tabId, closedIds, protectedIds };
}
export function verifySharedClose(owner, result) {
  const ids = new Set(tabs(owner).map(tab => String(tab.id)));
  return { passed: ids.has(result.anchorId) && result.closedIds.every(id => !ids.has(id)) && result.protectedIds.every(id => ids.has(id)), scope: "exact-original-tab-snapshot" };
}
