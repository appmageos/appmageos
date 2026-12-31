import { contractError, validateContractInput } from "../../core/ApplicationContract.js";
import { CLOSE_SCOPE_SCHEMA, PIN_SCHEMA } from "./SharedTabCommands.js";

const REFUSED = {
  PROGRAM_RUNNING: "A program may be running in a tab, and closing would end it. Ask the person, then close that tab alone.",
  CONTROL_NOT_ACTIONABLE: "A tab has unsaved changes or can't be closed now. Save it, or close it alone.",
  PERSON_DECISION_NEEDED: "A page wants the person's answer before it closes.",
  KEPT_BY_PERSON: "The person kept a tab open."
};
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
/** The tab that is meant: the one named, else the one in front. */
const meant = (owner, input) => ({ ...input, tabId: input.tabId ?? String(owner.activeTabId ?? "") });
export function pinSharedTab(owner, given) {
  validateContractInput(given, PIN_SCHEMA);
  const input = meant(owner, given);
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
/** Some apps close a tab by a command of their own that ends a moment later: a tab counts as closed once it is gone. */
async function gone(owner, id, ms) {
  const end = Date.now() + ms;
  while (tabs(owner).some(tab => String(tab.id) === id)) {
    if (Date.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return true;
}
async function closeSnapshot(owner, given, interactive) {
  validateContractInput(given, CLOSE_SCOPE_SCHEMA);
  const input = meant(owner, given);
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
    let answer;
    try { answer = await (interactive ? owner.closeTab(current.id) : owner.closeTabUnattended(current.id)); }
    catch (error) {
      if (interactive) throw error;
      // Our own words only: an app's error may carry a program's or page's name, and this command answers only with ids.
      throw contractError(error.code || "CONTROL_NOT_ACTIONABLE", `${REFUSED[error.code] || "A tab could not be closed."} Closed before that: ${closedIds.length} of ${selected.length} tabs; the others are still open.`);
    }
    guard();
    if (answer === false || !(await gone(owner, id, owner.config?.tabCloseWaitMs ?? 5000))) throw contractError("CANCELLED", "Tab close was cancelled or not completed");
    guard();
    closedIds.push(id);
  }
  return { anchorId: input.tabId, closedIds, protectedIds };
}
export function verifySharedClose(owner, result) {
  const ids = new Set(tabs(owner).map(tab => String(tab.id)));
  return { passed: ids.has(result.anchorId) && result.closedIds.every(id => !ids.has(id)) && result.protectedIds.every(id => ids.has(id)), scope: "exact-original-tab-snapshot" };
}
