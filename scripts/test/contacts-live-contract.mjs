// Installed live qualification for Contacts. Invoked by `just test-contacts-live <instance> <uid>`, never inline JS.
//
//   * Refuses to run (blocked, never passed) if the user already has a Contacts window or controller: the window keeps a shared
//     search/filter/selection view that this script must neither drive nor change.
//   * Owns one fresh Contacts window (unique windowInstanceId) locked to an exact controllerInstanceId + generation.
//   * Every record is a synthetic "Contract Fixture <run id>" contact or list created by this run. Each created id is appended to a
//     recovery file under /var/tmp the moment it exists, deleted by exact id at the end, and the file is removed only after the
//     authoritative service reports every fixture gone. Existing contacts are never edited, merged, deleted or starred; nothing is sent;
//     remote synchronization is only exercised when no remote source is connected. Clipboard failure feedback is tested
//     and copying only with an exact owned-window Navigator stub; the system clipboard is never accessed.
//   * Phone and the Browser are opened once with a fictional number and an address that can't exist, and closed again; nothing is called.
//   * Semantic commands go through semanticResult and are cross-checked against the owning ContactsRpc. Human parity runs as
//     file-based `os-cfg ui batch` phases (real typing/clicks on the window's own controls) read back from state, the DOM and the RPC.
//   * Passing evidence is written only after every cleanup step succeeded.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chown, mkdir, mkdtemp, readFile, stat, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

const exec = promisify(execFile);
const APP_ID = "org.appmage.Contacts";
/** The jobs of tests/qualification.json this script tries. The everyday ones and the online account are in apps/contacts/tests/live/everyday.live.mjs, and so is the answer to an account's question (decide-account): here it is only refused, because nothing was asked. */
export const JOBS = Object.freeze(["read-state", "list-contacts", "filter", "select-contact", "select-several", "read-contact", "open-editor", "split", "find-duplicates", "open-duplicates", "dismiss-duplicates",
  "create-list", "delete-list", "list-membership", "open-file", "export-file", "reach", "open-website", "copy"]);
/** What opens when a contact is called or its website is opened. Open before the run, they couldn't be told from the person's own. */
const OPENED = Object.freeze({ call: "org.appmage.Phone", website: "org.appmage.Browser" });
export const CONTROLS = Object.freeze({ search: 'input[data-command="contacts.search.set"]', multiSelect: "#btn-toggle-multiselect", favorite: "#btn-detail-star", navAll: '[data-nav="all"]', navStarred: '[data-nav="starred"]' });
export const MODAL = Object.freeze({ displayName: "#input-display-name", notes: "#input-notes", orgName: "#input-org-name", submit: "#btn-submit-contact", editorForm: "#contact-editor-form", targetSource: "#select-target-source", detailEdit: "#btn-detail-edit", detailDelete: "#btn-detail-delete", confirm: "#btn-action-confirm", cancelConfirm: "#btn-cancel-confirm", addList: "#btn-sidebar-add-list", listName: "#input-list-name", listForm: "#create-list-form", closeList: "#btn-close-list-modal" });
export const deleteListSelector = id => `.btn-delete-list-item[data-list-id=${JSON.stringify(id)}]`;
export const cardSelector = id => `.contact-item-card[data-contact-id=${JSON.stringify(id)}]`;

/** Pure: the run may start only when the user is not already using Contacts. */
export function startPreflight({ windows, controllers, others = [] }) {
  const problems = [];
  if (!Array.isArray(windows)) problems.push("UNREADABLE_WINDOWS");
  else if (windows.length > 0) problems.push("CONTACTS_OPEN: the user already has a Contacts window with its own view");
  if (!Array.isArray(controllers)) problems.push("UNREADABLE_CONTROLLERS");
  else if (controllers.length > 0) problems.push("CONTACTS_CONTROLLER_CONNECTED: a Contacts surface exists");
  for (const appId of new Set(others.map(item => item.appId))) problems.push(`OTHER_APP_OPEN: close ${appId} first; this run opens it and closes what it opened`);
  return { safe: problems.length === 0, problems };
}

async function main() {
  const uid = process.argv[2];
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const scratch = await mkdtemp(path.join(os.tmpdir(), "appmage-contacts-live-"));
  const outcomes = [];
  const owned = [];
  const created = { contacts: [], lists: [] };
  const recovery = { file: null };
  const files = { folder: null, opened: false };
  const run = Date.now().toString(36);
  const name = suffix => `Contract Fixture ${run} ${suffix}`;
  let blocked = null;
  let failed = null;
  let session = null;

  async function cli(args, { allowFailure = false } = {}) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch (cause) {
      let parsed;
      try { parsed = JSON.parse(cause.stdout); } catch { /* not JSON */ }
      if (allowFailure && parsed) return parsed;
      const step = parsed?.results?.find(item => item.ok === false);
      const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
      error.code = step?.code || parsed?.code;
      throw error;
    }
  }
  const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, { timeout = 5000, interval = 150, message = "condition" } = {}) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${message}`);
      await sleep(interval);
    }
  }
  const surfaces = () => cli(["ui", "surfaces"]);
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const rejects = async (promise, pattern, label) => {
    try { await promise; } catch (error) { const seen = `${error.code} ${error.message}`; if (!pattern.test(seen)) assert.fail(`${label}: rejected with a different error: ${seen.slice(0, 300)}`); return; }
    assert.fail(`${label}: should have been rejected`);
  };
  const saveRecovery = () => writeFile(recovery.file, JSON.stringify({ run, contacts: created.contacts, lists: created.lists }, null, 2), { mode: 0o600 });
  const trackContact = async id => { created.contacts.push(id); await saveRecovery(); return id; };
  const trackList = async id => { created.lists.push(id); await saveRecovery(); return id; };

  try {
    const open = await listWindows();
    const start = startPreflight({ windows: open.filter(item => item.appId === APP_ID), others: open.filter(item => Object.values(OPENED).includes(item.appId)), controllers: (await surfaces()).filter(item => item.appId === APP_ID) });
    if (!start.safe) { blocked = start.problems; throw Object.assign(new Error(`blocked: ${start.problems.join("; ")}`), { code: "BLOCKED" }); }
    recovery.file = `/var/tmp/appmage-contacts-live-recovery-${run}-${crypto.randomUUID().slice(0, 8)}.json`;
    await saveRecovery();   // exists before the first fixture, so a crash always leaves a readable record

    const instance = `contacts-test-${crypto.randomUUID()}`;
    owned.push(instance);
    await rpc("DesktopAppRegistryRpc.launchApp", { id: APP_ID, startupIntent: "new", windowInstanceId: instance });
    let target;
    const readyBy = Date.now() + 25000;
    while (Date.now() < readyBy && !target) {
      const matches = (await surfaces()).filter(item => item.appId === APP_ID && item.windowInstanceId === instance);
      assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned Contacts window");
      if (matches[0]?.readinessPhase === "ready") {
        target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
        const root = matches[0].commands.filter(item => item.id === "contacts.contact.create");
        assert.equal(root.length, 1, "Exact root command scope");
        target.componentInstanceId = root[0].componentInstanceId;
      }
      else await sleep(100);
    }
    assert.ok(target, "Owned Contacts window must become operationally ready");
    session = { instance, target };
    async function command(id, value = {}) {
      const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
      const result = semanticResult(response, target, id);
      outcomes.push({ id, verified: result.verification });
      return result.data;
    }
    const read = async (id, input = {}) => (await command("app.state.read", { id, input })).value;
    const state = () => read("contacts.state");
    const ownedSurface = (await surfaces()).find(item => item.controllerInstanceId === target.controllerInstanceId);
    const children = ownedSurface.commands.filter(item => item.id === "app.state.read" && item.componentType === "ContactsListPane");
    assert.equal(children.length, 1, "Managed Contacts list pane scope is discoverable");
    const childTarget = {...target, componentInstanceId:children[0].componentInstanceId};
    assert.notEqual(childTarget.componentInstanceId, target.componentInstanceId);
    const readChild = async () => semanticResult(await cli(["ui", "semantic", JSON.stringify(childTarget),
      "command", "app.state.read", "--value", JSON.stringify({id:"contacts.list-view.state"})]), childTarget, "app.state.read").data.value;
    async function batch(label, steps) {
      const file = path.join(scratch, `${label}.json`);
      await writeFile(file, JSON.stringify({ steps }));
      const result = await cli(["ui", "batch", file, "--surface", target.controllerInstanceId], { allowFailure: true });
      assert.equal(result.ok, true, `batch ${label} failed: ${JSON.stringify(result.results?.filter(step => !step.ok))}`);
      assert.equal(result.generation, target.generation, `STALE_TARGET: batch ${label} ran against another generation`);
      outcomes.push({ id: `human:${label}`, steps: result.results.length });
      return result.results.map(step => step.value);
    }
    async function diagnostic(label, code) {
      const file = path.join(scratch, `${label}.js`);
      await writeFile(file, code);
      const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
      if (!result?.results) return result;
      assert.equal(result.generation, target.generation, "STALE_TARGET: generation changed");
      assert.equal(result.results[0]?.ok, true, `diagnostic ${label} failed`);
      return result.results[0].value;
    }

    await until(async () => (await state()).ready, { timeout: 10000, message: "the first load" });
    const initial = await state();
    assert.ok(!JSON.stringify(initial).includes("Contract Fixture"), "state never carries contact names");

    // ---- create + stable identity + independent readback through the owning service ---------------------------------------------------
    const ada = await trackContact((await command("contacts.contact.create", { sourceId: "source_local", displayName: name("Ada"), phones: [{ value: "+1 555 010 0100", label: "work" }], emails: [{ value: `ada.${run}@example.invalid` }], organization: { name: "Fixture Org", title: "Tester" }, notes: "synthetic note" })).contactId);
    const grace = await trackContact((await command("contacts.contact.create", { sourceId: "source_local", displayName: name("Grace"), phones: [{ value: "+1 555 010 0200" }] })).contactId);
    const lone = await trackContact((await command("contacts.contact.create", { sourceId: "source_local", displayName: name("Lone") })).contactId);
    assert.equal((await rpc("ContactsRpc.getContact", { contactId: ada })).displayName, name("Ada"), "owning RPC agrees");
    assert.equal((await command("contacts.contact.read", { contactId: ada })).notes, "synthetic note");
    await command("contacts.contact.update", { contactId: ada, displayName: name("Ada B"), notes: "edited note" });
    assert.equal((await rpc("ContactsRpc.getContact", { contactId: ada })).displayName, name("Ada B"));
    await rejects(command("contacts.contact.update", { contactId: "no-such-contact", displayName: "x" }), /TARGET_NOT_FOUND/u, "unknown contact");
    await rejects(command("contacts.contact.create", { sourceId: "source_local", displayName: "" }), /INVALID_COMMAND_INPUT/u, "empty name");

    // ---- search, filter, select, favorite (semantic) -----------------------------------------------------------------------------------
    await command("contacts.search.set", { query: `Contract Fixture ${run}` });
    const listed = await read("contacts.list", {});
    assert.equal(listed.total, 3, "exactly the three fixtures match");
    assert.ok(listed.rows.every(row => row.displayName.includes(run)));
    await command("contacts.select", { contactId: grace });
    assert.equal((await state()).selection.contactId, grace);
    // Negative native boundary only: deny in this owned JS realm before clicking,
    // so neither this test nor a stale pre-fix callback can write the clipboard.
    const clipboardFixture = `__contacts_clipboard_denial_${run}`;
    await diagnostic("clipboard-denial-install", `
      const buttons = [...document.querySelectorAll('.btn-copy-val')];
      if(buttons.length!==1||buttons[0].dataset.val!=='+1 555 010 0200')throw new Error('OWNED_COPY_CONTROL_NOT_FOUND');
      const key=${JSON.stringify(clipboardFixture)};
      if(window[key])throw new Error('OWNED_COPY_FIXTURE_COLLISION');
      const fixture={original:Object.getOwnPropertyDescriptor(navigator,'clipboard'),calls:0};
      window[key]=fixture;
      Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText(){fixture.calls++;return Promise.reject(new DOMException('Synthetic clipboard denial','NotAllowedError'));}}});
      return {installed:true};`);
    try {
      await batch("clipboard-denied-click", [{ action: "click", selector: ".btn-copy-val" }]);
      await until(async () => (await diagnostic("clipboard-denied-state", `const button=document.querySelector('.btn-copy-val');return button?.dataset.copyState;`)) === "failed", { message: "clipboard refusal to produce failed feedback" });
      const denial = await diagnostic("clipboard-denied-proof", `const button=document.querySelector('.btn-copy-val');return {calls:window[${JSON.stringify(clipboardFixture)}].calls,failed:button.dataset.copyState==='failed',successIcon:Boolean(button.querySelector('.bi-check-lg')),enabled:!button.disabled,explained:Boolean(button.title)&&button.getAttribute('aria-label')===button.title};`);
      assert.deepEqual(denial, { calls: 1, failed: true, successIcon: false, enabled: true, explained: true });
      outcomes.push({ id: "clipboard-denial-feedback", ...denial, realClipboardWrite: false });
    } finally {
      await diagnostic("clipboard-denial-restore", `const key=${JSON.stringify(clipboardFixture)},fixture=window[key];if(!fixture)throw new Error('OWNED_COPY_FIXTURE_MISSING');if(fixture.original)Object.defineProperty(navigator,'clipboard',fixture.original);else delete navigator.clipboard;delete window[key];return {restored:true};`);
    }
    await command("contacts.favorite.set", { contactId: grace, starred: true });
    const starred = async id => { const contact = await rpc("ContactsRpc.getContact", { contactId: id }); return contact.starred === true || contact.starred === 1; };
    assert.equal(await starred(grace), true);
    await command("contacts.filter.set", { starred: true });
    assert.equal((await read("contacts.list", {})).total, 1);
    await command("contacts.filter.set", { starred: false, hasEmail: true });
    assert.equal((await read("contacts.list", {})).total, 1);
    await command("contacts.filter.set", { hasEmail: false });
    await rejects(command("contacts.filter.set", { listId: "list_no_such" }), /TARGET_NOT_FOUND/u, "unknown list filter");
    await command("contacts.favorite.set", { contactId: grace, starred: false });

    // ---- multi-select, lists, membership -------------------------------------------------------------------------------------------------
    await command("contacts.selection.set", { multiSelect: true, contactIds: [ada, grace] });
    assert.equal((await state()).selection.selectedCount, 2);
    const childState = await readChild();
    assert.equal(childState.selectedCount, 2);
    assert.equal(childState.multiSelect, true);
    assert.ok(childState.renderedCount <= childState.renderedLimit);
    outcomes.push({id:"managed-child-state", exactComponent:true, selectedCount:childState.selectedCount});
    const list = await trackList((await command("contacts.list.create", { name: `Fixture List ${run}`, color: "#6366f1" })).listId);
    await command("contacts.list.membership.set", { listId: list, contactIds: [ada, grace], isMember: true });
    assert.equal((await rpc("ContactsRpc.listContacts", { listId: list, countOnly: true })).total, 2, "owning RPC agrees on membership");
    await command("contacts.list.membership.set", { listId: list, contactIds: [grace], isMember: false });
    assert.equal((await rpc("ContactsRpc.listContacts", { listId: list, countOnly: true })).total, 1);
    await command("contacts.selection.set", { multiSelect: false, allVisible: false });

    // ---- merge of fixtures only (TASK-292 backend contract: target first, sources transferred, redirect resolves in this session) ------------
    const merged = await command("contacts.contact.merge", { targetContactId: ada, sourceContactIds: [lone] });
    assert.equal(merged.targetContactId, ada);
    assert.ok((await rpc("ContactsRpc.getContact", { contactId: ada }))?.id, "merge target survives");
    const viaAlias = await rpc("ContactsRpc.getContact", { contactId: lone });
    assert.ok(viaAlias === null || viaAlias.id === ada, "the merged source id resolves to the survivor or is gone, never to another record");
    outcomes.push({ id: "merge-alias-after-restart", unproved: "TASK-292: redirects are now written with every flush (host-proven by a fresh-storage reload test), but this run does not restart the session service, so survival across a real restart is not shown live" });

    // ---- human parity: real typing and clicks, read back from state, the DOM and the owning RPC ----------------------------------------------
    await command("contacts.search.set", { query: "" });
    const inspected = await batch("inspect", [CONTROLS.search, CONTROLS.multiSelect, CONTROLS.navAll, CONTROLS.navStarred].map(selector => ({ action: "inspect", selector })));
    for (const [index, controlState] of inspected.entries()) assert.ok(controlState, `Contacts control missing: ${[CONTROLS.search, CONTROLS.multiSelect, CONTROLS.navAll, CONTROLS.navStarred][index]}`);
    await batch("search-type", [{ action: "type", selector: CONTROLS.search, value: `Contract Fixture ${run}` }]);
    await until(async () => (await read("contacts.list", {})).total === 2, { timeout: 8000, message: "typed search to narrow to the two surviving fixtures" });
    assert.equal((await state()).filter.query ?? (await state()).search?.query ?? `Contract Fixture ${run}`, `Contract Fixture ${run}`);
    await batch("card-click", [{ action: "click", selector: cardSelector(grace) }]);
    await until(async () => (await state()).selection.contactId === grace, { message: "a card click to select the contact" });
    await batch("favorite-click", [{ action: "click", selector: CONTROLS.favorite }]);
    await until(() => starred(grace), { timeout: 8000, message: "the star button to favorite the contact in the owning service" });
    await batch("nav-starred-click", [{ action: "click", selector: CONTROLS.navStarred }]);
    await until(async () => (await read("contacts.list", {})).total === 1, { message: "the Favorites navigation to filter the list" });
    await batch("nav-all-click", [{ action: "click", selector: CONTROLS.navAll }]);
    await until(async () => (await read("contacts.list", {})).total === 2, { message: "All Contacts to clear the favorite filter" });
    await batch("multiselect-click", [{ action: "click", selector: CONTROLS.multiSelect }]);
    await until(async () => (await state()).selection.multiSelect === true, { message: "the multi-select button to enter multi-select" });
    await batch("multiselect-click-off", [{ action: "click", selector: CONTROLS.multiSelect }]);
    await until(async () => (await state()).selection.multiSelect === false, { message: "the multi-select button to leave multi-select" });
    await command("contacts.favorite.set", { contactId: grace, starred: false });
    await command("contacts.search.set", { query: "" });

    // ---- modal/form human parity: the editor, the delete confirmation and the list modal, on fixtures this run creates ---------------------------------
    const waitFor = selector => ({ action: "wait", selector, retries: 12, retryDelayMs: 250 });
    const sweepByName = async needle => {   // find a fixture the UI created by its unique name and track it at once
      const found = await rpc("ContactsRpc.searchContacts", { query: needle, limit: 5 });
      const rows = Array.isArray(found) ? found : (found?.contacts || []);
      for (const row of rows) if (row?.id && String(row.displayName || "").includes(needle) && !created.contacts.includes(row.id)) await trackContact(row.id);
      return rows.filter(row => String(row.displayName || "").includes(needle)).map(row => row.id);
    };
    // create through the editor (Ctrl+N), local source only
    const editorName = name("Editor");
    await batch("editor-open", [{ action: "key", selector: "body", key: "n", code: "KeyN", ctrl: true }, waitFor(MODAL.displayName)]);
    const sourceValue = await diagnostic("editor-target-source", `return document.querySelector(${JSON.stringify(MODAL.targetSource)})?.value ?? null;`);
    assert.equal(sourceValue, "source_local", `the editor must target the local source before saving, got ${sourceValue}`);
    await batch("editor-fill", [{ action: "type", selector: MODAL.displayName, value: editorName }, { action: "type", selector: MODAL.orgName, value: "Editor Org" }, { action: "type", selector: MODAL.notes, value: "typed in the editor" }]);
    await batch("editor-submit", [{ action: "click", selector: MODAL.submit }]);
    const editorId = (await until(async () => { const ids = await sweepByName(editorName); return ids.length === 1 ? ids : null; }, { timeout: 10000, message: "the editor to create the fixture" }))[0];
    const createdByForm = await rpc("ContactsRpc.getContact", { contactId: editorId });
    assert.equal(createdByForm.displayName, editorName, "owning RPC agrees with the editor form");
    const notesOf = contact => (Array.isArray(contact.notes) ? contact.notes.map(note => note.text ?? note).join("\n") : String(contact.notes ?? ""));
    const orgOf = contact => (contact.organizations?.[0]?.name ?? contact.organization?.name ?? "");
    assert.equal(orgOf(createdByForm), "Editor Org", "the typed organization reached the owning service");
    assert.match(notesOf(createdByForm), /typed in the editor/u, "the typed notes reached the owning service");
    await until(async () => (await state()).selection.contactId === editorId, { message: "the editor to select the new contact" });
    await until(async () => !(await diagnostic("editor-closed", `return Boolean(document.querySelector(${JSON.stringify(MODAL.editorForm)}));`)), { message: "the editor to close after saving" });
    // edit the same record through the editor
    const editedName = name("Editor Edited");
    await batch("edit-open", [{ action: "click", selector: MODAL.detailEdit }, waitFor(MODAL.displayName)]);
    await batch("edit-fill", [{ action: "type", selector: MODAL.displayName, value: editedName }, { action: "type", selector: MODAL.notes, value: "edited in the editor" }, { action: "click", selector: MODAL.submit }]);
    await until(async () => (await rpc("ContactsRpc.getContact", { contactId: editorId }))?.displayName === editedName, { timeout: 10000, message: "the edit to reach the owning service" });
    const editedByForm = await rpc("ContactsRpc.getContact", { contactId: editorId });
    assert.equal(editedByForm.id, editorId, "an edit keeps the identity");
    assert.match(notesOf(editedByForm), /edited in the editor/u, "the edited notes reached the owning service");
    assert.equal(orgOf(editedByForm), "Editor Org", "an edit that did not touch the organization keeps it");
    // delete confirmation: cancel keeps the record, confirm removes it
    await until(async () => (await state()).selection.contactId === editorId, { message: "the edited contact to stay selected" });
    await batch("delete-cancel", [{ action: "click", selector: MODAL.detailDelete }, waitFor(MODAL.cancelConfirm), { action: "click", selector: MODAL.cancelConfirm }]);
    await until(async () => !(await diagnostic("confirm-closed", `return Boolean(document.querySelector(${JSON.stringify(MODAL.cancelConfirm)}));`)), { message: "the confirmation to close on Cancel" });
    assert.ok(await rpc("ContactsRpc.getContact", { contactId: editorId }), "Cancel must not delete the contact");
    await batch("delete-confirm", [{ action: "click", selector: MODAL.detailDelete }, waitFor(MODAL.confirm), { action: "click", selector: MODAL.confirm }]);
    await until(async () => (await rpc("ContactsRpc.getContact", { contactId: editorId })) === null, { timeout: 10000, message: "the confirmed delete to remove the fixture" });
    // list modal: create through the form, then delete through the sidebar confirmation
    const humanList = `Fixture Modal List ${run}`;
    await batch("list-open", [{ action: "click", selector: MODAL.addList }, waitFor(MODAL.listName)]);
    await batch("list-fill", [{ action: "type", selector: MODAL.listName, value: humanList }, { action: "submit", selector: MODAL.listForm }]);
    const listId = await until(async () => { const lists = await rpc("ContactsRpc.listLists"); return (Array.isArray(lists) ? lists : []).find(item => item.name === humanList)?.id; }, { timeout: 10000, message: "the list modal to create the list" });
    await trackList(listId);
    await until(async () => !(await diagnostic("list-closed", `return Boolean(document.querySelector(${JSON.stringify(MODAL.listName)}));`)), { message: "the list modal to close after saving" });
    await batch("list-delete", [{ action: "click", selector: deleteListSelector(listId) }, waitFor(MODAL.confirm), { action: "click", selector: MODAL.confirm }]);
    await until(async () => !(await rpc("ContactsRpc.listLists")).some(item => item.id === listId), { timeout: 10000, message: "the confirmed list delete to remove the list" });
    created.lists.splice(created.lists.indexOf(listId), 1);   // already gone: the cleanup below must not try to delete it again
    await saveRecovery();
    outcomes.push({ id: "modal-human-paths", editorCreate: true, editorEdit: true, deleteCancelKeepsRecord: true, deleteConfirm: true, listCreate: true, listDeleteConfirm: true });

    // ---- the editor, opened by a command -------------------------------------------------------------------------------------------------
    const dialog = async () => (await state()).modal?.kind ?? null;
    await command("contacts.editor.open");
    assert.equal(await dialog(), "editor");
    await rejects(command("contacts.duplicates.open"), /DIALOG_OPEN/u, "a command never takes away the dialog the person types in");
    await batch("editor-cancel", [{ action: "click", selector: "#btn-cancel-editor" }]);
    await until(async () => await dialog() === null, { message: "the editor to close" });

    // ---- a joined contact comes apart again --------------------------------------------------------------------------------------------------
    const joined = await command("contacts.contact.read", { contactId: ada });
    const entry = joined.entries.find(item => item.name === name("Lone"));
    assert.ok(entry && joined.entries.length === 2, "the joined contact names both entries");
    const { separatedId } = await command("contacts.contact.split", { contactId: ada, rawContactId: entry.rawContactId });
    await trackContact(separatedId);
    assert.equal((await rpc("ContactsRpc.getContact", { contactId: separatedId })).displayName, name("Lone"));
    assert.equal((await rpc("ContactsRpc.getContact", { contactId: ada })).displayName, name("Ada B"), "the rest keeps its identity");
    await rejects(command("contacts.contact.split", { contactId: ada, rawContactId: entry.rawContactId }), /CONTROL_NOT_ACTIONABLE/u, "an entry that is no longer in it");

    // ---- duplicates: found, shown, and kept apart on the person's word -------------------------------------------------------------------------
    const twins = [];
    for (const number of ["+1 202 555 0171", "+1 202 555 0172"]) twins.push(await trackContact((await command("contacts.contact.create", { sourceId: "source_local", displayName: name("Twin"), phones: [{ value: number }] })).contactId));
    assert.notEqual(twins[0], twins[1]);
    const pair = async () => (await command("contacts.duplicates.read")).groups.find(group => twins.every(id => group.contacts.some(contact => contact.id === id)));
    assert.equal((await pair())?.reason, "name");
    await command("contacts.duplicates.open");
    assert.equal(await dialog(), "duplicates");
    assert.ok(await rpc("ContactsRpc.getContact", { contactId: twins[1] }), "showing them joins nobody");
    await batch("duplicates-close", [{ action: "click", selector: "[data-close]" }]);
    await command("contacts.duplicates.dismiss", { contactIds: twins });
    assert.equal(await pair(), undefined, "they are not suggested again");
    assert.equal((await rpc("ContactsRpc.getContact", { contactId: twins[1] })).id, twins[1], "both are still there");

    // ---- a contacts file: written with one fixture, looked into, nobody added -------------------------------------------------------------------
    const home = (await rpc("FileManagerRpc.getUserDirectories")).home, owner = await stat(home);
    files.folder = path.join(home, `contract-fixture-${run}`);
    await mkdir(files.folder);
    await chown(files.folder, owner.uid, owner.gid);
    const exported = path.join(files.folder, "grace.vcf");
    assert.equal((await command("contacts.file.export", { file: exported, contactIds: [grace] })).count, 1);
    const written = await readFile(exported, "utf8");
    assert.ok(written.includes(name("Grace")) && !written.includes(name("Ada")), "only the contact that was meant");
    await batch("export-close", [{ action: "click", selector: "[data-close]" }]);
    await rejects(command("contacts.file.export", { file: exported, contactIds: [ada] }), /./u, "a file that is there is not replaced unasked");
    assert.equal(await readFile(exported, "utf8"), written);
    await batch("refusal-close", [{ action: "click", selector: "[data-close]" }]);
    const everybody = async () => (await rpc("ContactsRpc.listContacts", { countOnly: true })).total, before = await everybody();
    await command("contacts.file.open", { file: exported });
    assert.equal(await dialog(), "vcard");
    assert.equal(await everybody(), before, "looking into a file adds nobody");
    await batch("file-close", [{ action: "click", selector: "[data-close]" }]);

    // ---- copying: the owned window's clipboard is a stand-in that takes the text, so the person's own clipboard stays -------------------------------
    const copyFixture = `__contacts_clipboard_copy_${run}`;
    await diagnostic("copy-install", `const key=${JSON.stringify(copyFixture)};window[key]={original:Object.getOwnPropertyDescriptor(navigator,'clipboard'),texts:[]};
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText(text){window[key].texts.push(text);return Promise.resolve();}}});return true;`);
    try {
      await command("contacts.contact.copy", { contactId: grace });
      await command("contacts.contact.copy", { contactId: grace, value: "+1 555 010 0200" });
      await rejects(command("contacts.contact.copy", { contactId: grace, value: "+1 202 555 0199" }), /TARGET_NOT_FOUND/u, "a value the contact doesn't have");
      const texts = await diagnostic("copy-proof", `return window[${JSON.stringify(copyFixture)}].texts;`);
      assert.equal(texts.length, 2);
      assert.ok(texts[0].startsWith(`${name("Grace")}\n`) && texts[0].includes("+1 555 010 0200"));
      assert.equal(texts[1], "+1 555 010 0200");
    } finally {
      await diagnostic("copy-restore", `const key=${JSON.stringify(copyFixture)},fixture=window[key];if(fixture.original)Object.defineProperty(navigator,'clipboard',fixture.original);else delete navigator.clipboard;delete window[key];return true;`);
    }

    // ---- reaching a person: the other app opens and nothing is called. The number is fictional and the site can't exist ----------------------------
    const website = "https://contract-fixture.example.invalid/";
    await command("contacts.contact.update", { contactId: grace, websites: [{ value: website }] });
    const opens = async (appId, id, input) => {
      files.opened = true;
      const answer = await command(id, input);
      await until(async () => (await listWindows()).some(item => item.appId === appId), { timeout: 20000, message: `${appId} to open` });
      return answer;
    };
    assert.deepEqual(await opens(OPENED.call, "contacts.contact.reach", { contactId: grace, way: "call" }), { contactId: grace, value: "+1 555 010 0200", opened: true, way: "call", calledOrSent: false });
    await opens(OPENED.website, "contacts.website.open", { contactId: grace, address: website });
    await rejects(command("contacts.contact.reach", { contactId: grace, way: "email" }), /TARGET_NOT_FOUND/u, "a contact without an address");
    await rejects(command("contacts.contact.reach", { contactId: grace, way: "call", value: "+1 202 555 0199" }), /TARGET_NOT_FOUND/u, "a number the contact doesn't have");

    // ---- an account's question can't be answered when there is none ----------------------------------------------------------------------------------
    await rejects(command("contacts.source.decide", { sourceId: "source_local", choice: "delete-here" }), /CONTROL_NOT_ACTIONABLE/u, "nothing was asked");
    assert.equal(await everybody(), before);

    // ---- synchronization only when nothing remote is connected ----------------------------------------------------------------------------
    const sources = (await state()).sources;
    if (sources.every(source => source.providerType === "local" || source.id === "source_local")) {
      const sync = await command("contacts.sync.now");
      assert.equal(sync.remoteFreshnessProven, false);
      outcomes.push({ id: "sync-result-shape", keys: Object.keys(sync).sort() });
    } else outcomes.push({ id: "contacts.sync.now", skipped: "remote sources connected: no synchronization against real accounts" });

    // The journal keeps the last 128 events, so a read from cursor 0 is a gap after a long run: take the current sequence, make one change, and read from it.
    const mark = (await command("app.events.read", {})).sequence;
    await command("contacts.search.set", { query: `Contract Fixture ${run}` });
    await command("contacts.search.set", { query: "" });
    const events = await command("app.events.read", { after: mark });
    assert.equal(events.gap, false, "the cursor taken a moment ago must not be a gap");
    assert.ok(events.events.some(event => event.stateId === "contacts.state"), "state changes are published as events");

    // ---- cleanup of fixtures happens through the window, then the window closes and the old identity must stop answering ------------------------
    for (const listId of [...created.lists]) await command("contacts.list.delete", { listId });
    const remaining = (await Promise.all(created.contacts.map(contactId => rpc("ContactsRpc.getContact", { contactId })))).filter(Boolean);
    const ids = [...new Set(remaining.map(contact => contact.id))];
    assert.ok(ids.every(id => created.contacts.includes(id)), "cleanup may only target known fixture identities");
    if (ids.length) await command("contacts.contact.delete", { contactIds: ids });
    const stale = target;
    const win = (await listWindows()).find(item => item.appId === APP_ID && item.windowInstanceId === instance);
    assert.ok(win, "the owned Contacts window is listed");
    assert.ok(win.nativeIncarnation, "owned native incarnation is required");
    await rpc("DesktopWindowRpc.performAction", { id: win.id, expectedIncarnation: win.nativeIncarnation, action: "close" });
    await until(async () => !(await surfaces()).some(item => item.controllerInstanceId === stale.controllerInstanceId), { timeout: 10000, message: "the Contacts controller to disappear" });
    await rejects(cli(["ui", "semantic", JSON.stringify(stale), "command", "app.state.read", "--value", JSON.stringify({ id: "contacts.state", input: {} })]), /./u, "a closed window's controller must not answer");
    outcomes.push({ id: "closed-window-controller-gone-and-stale-target-rejected" });
  } catch (failure) {
    failed = failure;
    outcomes.push({ id: "failure", message: failure.message, code: failure.code });
  } finally {
    const problems = [];
    const attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    // fixtures first, by exact id straight through the owning RPC (works even when the window is gone or the run failed early)
    await attempt("find a fixture list the UI created but this run had not tracked yet", async () => {
      for (const item of (await rpc("ContactsRpc.listLists")) || []) if (item?.id && item.name === `Fixture Modal List ${run}` && !created.lists.includes(item.id)) created.lists.push(item.id);
    });
    await attempt("delete fixture lists", async () => { for (const listId of created.lists) { try { await rpc("ContactsRpc.deleteList", { listId }); } catch { /* may already be deleted through the window */ } } });
    await attempt("verify fixture lists are absent", async () => {
      const lists = await rpc("ContactsRpc.listLists");
      assert.ok(Array.isArray(lists), "owning list readback must succeed");
      assert.equal(lists.some(item => created.lists.includes(item.id)), false, "every owned list must be gone before discarding recovery identity");
    });
    await attempt("find fixtures the UI created but this run had not tracked yet", async () => {
      const found = await rpc("ContactsRpc.searchContacts", { query: `Contract Fixture ${run}`, limit: 50 });
      for (const row of (Array.isArray(found) ? found : (found?.contacts || []))) if (row?.id && String(row.displayName || "").startsWith(`Contract Fixture ${run}`) && !created.contacts.includes(row.id)) created.contacts.push(row.id);
    });
    await attempt("delete fixture contacts", async () => {
      const remaining = (await Promise.all(created.contacts.map(contactId => rpc("ContactsRpc.getContact", { contactId })))).filter(Boolean);
      const ids = [...new Set(remaining.map(contact => contact.id))];
      assert.ok(ids.every(id => created.contacts.includes(id)), "cleanup may only target known fixture identities");
      if (ids.length) await rpc("ContactsRpc.batchDeleteContacts", { contactIds: ids });
      for (const contactId of created.contacts) assert.equal(await rpc("ContactsRpc.getContact", { contactId }), null, `fixture contact ${contactId} must be gone`);
    });
    await attempt("close owned Contacts windows", async () => {
      for (const item of (await listWindows()).filter(window => window.appId === APP_ID && owned.includes(window.windowInstanceId))) {
        assert.ok(item.nativeIncarnation, "owned native incarnation is required");
        await rpc("DesktopWindowRpc.performAction", { id: item.id, expectedIncarnation: item.nativeIncarnation, action: "close" });
      }
      await until(async () => !(await listWindows()).some(item => item.appId === APP_ID && owned.includes(item.windowInstanceId)), { timeout: 10000, message: "owned Contacts windows to disappear" });
      await until(async () => !(await surfaces()).some(item => item.appId === APP_ID && owned.includes(item.windowInstanceId)), { timeout: 10000, message: "the owned Contacts controller to disconnect" });
    });
    if (files.opened) await attempt("close the apps this run opened", async () => {   // none was open at the start
      for (const item of (await listWindows()).filter(window => Object.values(OPENED).includes(window.appId))) await rpc("DesktopWindowRpc.performAction", { id: item.id, expectedIncarnation: item.nativeIncarnation, action: "close" });
      await until(async () => !(await listWindows()).some(item => Object.values(OPENED).includes(item.appId)), { timeout: 10000, message: "the opened apps to close" });
    });
    if (files.folder) await attempt("remove the fixture folder", () => rm(files.folder, { recursive: true, force: true }));
    if (recovery.file && problems.length === 0) await attempt("discard recovery record", async () => { await rm(recovery.file, { force: true }); recovery.file = null; });
    await attempt("remove scratch directory", () => rm(scratch, { recursive: true, force: true }));
    if (blocked && problems.length === 0) {
      process.exitCode = 2;
      process.stderr.write(`${JSON.stringify({ passed: false, blocked, cleanedUp: true })}\n`);
    } else if (problems.length > 0) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, cleanupProblems: problems, failure: failed?.message ?? null, recoveryFile: recovery.file, restoreHint: recovery.file ? "the exact fixture ids this run created are in recoveryFile (JSON); delete only those" : null })}\n`);
    } else if (failed) {
      process.exitCode = 1;
      process.stderr.write(`${JSON.stringify({ passed: false, failure: failed.message, code: failed.code, stack: String(failed.stack || "").split("\n").slice(1, 3).join(" | "), lastOutcomes: outcomes.slice(-3).map(item => item.id), cleanedUp: true })}\n`);
    } else {
      process.stdout.write(`${JSON.stringify({ passed: true, app: "contacts", outcomes, qualification: { cleanup: true, exactTarget: true, gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"], jobs: JOBS } })}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
