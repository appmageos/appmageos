// A question before something is lost or replaced belongs to one document, as it was when the question was asked.
//
// The Assistant: a command that can lose or replace a document's work takes `document: DOCUMENT_SCHEMA`. The app's state
// gives { tabId, name, version } (documentReference), the question shows it, and requireDocument() compares it when the
// command runs: closed, renamed or edited since then means STALE_TARGET and nothing is done.
// A person: askAboutDocument() asks, compares after the answer, and says so when the document is another one by then.
import { contractError } from "../../core/ApplicationContract.js";

const NAME_MAX = 256;
export const DOCUMENT_SCHEMA = { type: "object", additionalProperties: false, required: ["tabId", "name", "version"],
  properties: { tabId: { type: "string", maxLength: 256 }, name: { type: "string", maxLength: NAME_MAX }, version: { type: "integer", minimum: 1 } } };

// No two versions of a page are the same, whatever the document. The start is random, so a page that was loaded again, or
// another window with the same tabs, doesn't give out the same numbers.
let versions = crypto.getRandomValues(new Uint32Array(1))[0];

/** Numbers for what a tab holds: another one after every change of `now`. */
export function versionNumbers() {
  const seen = new WeakMap();
  return (tab, now) => {
    const last = seen.get(tab);
    if (last && now.every((value, index) => value === last.now[index])) return last.version;
    const version = (versions += 1);
    seen.set(tab, { now, version });
    return version;
  };
}
const documentNumbers = versionNumbers();

/** What tells two states of a document's work apart. An app that doesn't keep its work in `tab.content` overrides documentMark. */
export const defaultMark = (tab) => (typeof tab.content === "string" ? tab.content : tab.changes || 0);

/** A number that is another one after every change of the document's work, name or file. Reading it changes nothing. */
export function documentVersion(owner, tab) {
  return documentNumbers(tab, [tab.path ?? null, nameOf(tab), owner.documentMark ? owner.documentMark(tab) : defaultMark(tab)]);
}

const nameOf = (tab) => String(tab.title ?? "").slice(0, NAME_MAX);

export const documentReference = (owner, tab) => ({ tabId: String(tab.id), name: nameOf(tab), version: documentVersion(owner, tab) });

const isSame = (owner, tab, before) => owner.documentTabs.includes(tab) && nameOf(tab) === before.name && documentVersion(owner, tab) === before.version;

/** The tab a command's `document` means, only while it is exactly the document that was looked at. */
export function requireDocument(owner, document) {
  if (!document) throw contractError("INVALID_COMMAND_INPUT", "Say which document this is about: document { tabId, name, version }, as the app's state gives them");
  const tab = (owner.documentTabs || []).find(item => String(item.id) === document.tabId);
  if (!tab) throw contractError("STALE_TARGET", "This document is not open any more; nothing was done");
  if (!isSame(owner, tab, document)) throw contractError("STALE_TARGET", "This document changed since it was looked at; nothing was done. Read the state again");
  return tab;
}

/**
 * Asks a person about one document. Returns the answer; null when the document was closed or changed while the question
 * was open: the person is told, and the caller does nothing.
 * @param {() => Promise<any>} ask answers false, null or undefined for "no"
 */
export async function askAboutDocument(owner, tab, ask) {
  const before = documentReference(owner, tab);
  const answer = await ask();
  if (answer === false || answer === null || answer === undefined) return answer;
  if (isSame(owner, tab, before)) return answer;
  await owner._alert(owner.t("“{name}” was changed or closed while the question was open. Nothing was done.", { name: before.name }));
  return null;
}
