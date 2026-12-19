// Recording-machine prep for `os-cfg studio prep` / `os-cfg studio restore`: one command puts the
// desktop into its recording state and a second one puts back exactly what the first changed.
//   - Do Not Disturb on (no notification lands in a take);
//   - the Assistant's window at a set size and place (default 1100x760, centred), opened if it was not;
//   - optionally (cleanChats) the Assistant's conversation list shows only conversations started from now on
//     (its `since` filter) and a new empty chat is open: the person's earlier chats are hidden, never deleted or changed;
//   - the desktop is checked for empty widget frames (an extension widget whose content never appeared).
// What was there before is saved on the first prep (a second prep keeps it), so restore returns to the person's
// state, not to an intermediate one. Pure orchestration: every effect is a session RPC through `call`, the saved
// state goes through readState/writeState/removeState, so tests run it against fakes.

export const AGENT_APP = "org.appmage.Agent";
export const AGENT_SURFACE = "app:agent";
export const DEFAULT_ASSISTANT = Object.freeze({ width: 1100, height: 760, align: "center" });

const list = r => (Array.isArray(r) ? r : r?.windows ?? r?.views ?? r?.result ?? []);
const sameApp = (w, app) => w && (w.appId === app || (typeof w.title === "string" && w.title.endsWith(`AppMageOS - ${app}`)));

/** The UI-controller semantic command or state read on a surface, through one eval step. */
async function semantic(call, surface, operation, timeout = 15000) {
  const code = `const r = await window.__appmageUiController.executeSemantic(${JSON.stringify(operation)}); return r?.result?.value ?? r?.result ?? r;`;
  const r = await call("UiControllerRpc.runBatch", { surface, steps: [{ action: "eval", code, retries: 8, retryDelayMs: 500 }], timeout });
  if (!r?.ok) throw new Error(`${operation.id} on ${surface}: ${(r?.results ?? []).find(x => !x.ok)?.error ?? r?.error ?? "failed"}`);
  return r.results?.[0]?.value;
}

async function assistantWindow(call, app) {
  const win = list(await call("DesktopWindowRpc.listWindows", {})).find(w => sameApp(w, app)) ?? null;
  if (!win) return null;
  const view = list(await call("DesktopWindowRpc.listCompositorViews", {})).filter(v => v?.toplevel !== false)
    .find(v => (win.title && v.title === win.title) || sameApp(v, app)) ?? null;
  return { id: win.id, maximized: Boolean(win.maximized), geometry: view ? { x: view.x, y: view.y, width: view.width, height: view.height } : null };
}

async function openAssistant(call, { app, surface, sleep }) {
  await call("DesktopAppRegistryRpc.launchApp", { id: app });
  // The page is ready when its prompt box is (the window may take a few seconds to map and load).
  for (let i = 0; i < 3; i++) {
    const r = await call("UiControllerRpc.runBatch", { surface, steps: [{ action: "wait", selector: "textarea.aga-input", state: "visible", timeout: 20000 }], timeout: 25000 }).catch(() => null);
    if (r?.ok) return;
    await sleep(1000);
  }
  throw new Error(`${app} did not open`);
}

/** Empty extension widget frames on the desktop (a widget card whose content never appeared). */
export function emptyWidgets(state) {
  return (state?.widgets ?? []).filter(w => w.extension && w.visibleOnWorkspace !== false && !w.extension.shown)
    .map(w => ({ id: w.id, type: w.type, geometry: w.geometry ?? null, installed: Boolean(w.extension.installed) }));
}

/**
 * @param {{assistant?: {width, height, align?, margin?}|false, dnd?: boolean, cleanChats?: boolean, app?: string, surface?: string}} options
 * @param {{call: Function, readState: Function, writeState: Function, now?: Function, sleep?: Function}} io
 */
export async function prepareRecording(options = {}, { call, readState, writeState, now = () => Date.now(), sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const app = options.app ?? AGENT_APP, surface = options.surface ?? AGENT_SURFACE;
  const saved = await readState();
  const before = { ...(saved?.before ?? {}) };
  const applied = { ...(saved?.applied ?? {}) };
  const problems = [];
  const done = [];
  const save = () => writeState({ schemaVersion: 1, preparedAt: saved?.preparedAt ?? new Date(now()).toISOString(), app, surface, before, applied });

  if (options.dnd !== false) {
    if (before.dnd === undefined) before.dnd = Boolean((await call("NotificationRpc.getDndState", {}))?.enabled);
    await save();
    const r = await call("NotificationRpc.setDndEnabled", { enabled: true });
    if (r?.ok === false) problems.push(`Do Not Disturb: ${r.error ?? "not turned on"}`);
    else { applied.dnd = true; done.push("Do Not Disturb on"); }
  }

  const assistant = options.assistant === false ? null : { ...DEFAULT_ASSISTANT, ...(options.assistant ?? {}) };
  if (assistant || options.cleanChats) {
    let win = await assistantWindow(call, app);
    if (before.assistant === undefined) before.assistant = win ? { open: true, maximized: win.maximized, geometry: win.geometry } : { open: false };
    await save();
    if (!win) { await openAssistant(call, { app, surface, sleep }); done.push("Assistant opened"); }
    if (assistant) {
      const placed = await call("DesktopWindowRpc.placeWindow", { app, rect: { width: assistant.width, height: assistant.height, align: assistant.align, ...(assistant.margin !== undefined ? { margin: assistant.margin } : {}) } });
      if (!placed?.ok) problems.push(`Assistant window: ${placed?.error ?? placed?.code ?? "not placed"}`);
      else { applied.assistant = placed.geometry ?? true; done.push(`Assistant ${placed.geometry ? `${placed.geometry.width}x${placed.geometry.height} at ${placed.geometry.x},${placed.geometry.y}` : "placed"}`); }
    }
  }

  if (options.cleanChats) {
    if (before.chatsFilter === undefined) {
      const state = await semantic(call, surface, { kind: "command", id: "app.state.read", value: { id: "agent.state" } }).catch(() => null);
      before.chatsFilter = state?.filter && state.filter !== "since" ? state.filter : "all";
    }
    // Every prep starts the list from now: a second prep kept the first one's time, so the chats of
    // every take since (teardowns included) were listed (2026-12-09 test laptop showcase).
    const since = new Date(now()).toISOString();
    await save();
    const set = await semantic(call, surface, { kind: "command", id: "agent.sidebar.filter.set", value: { filter: "since", since } }).catch(err => ({ error: err.message }));
    // Read it back: an Assistant without the filter (an older build) answers without applying it.
    const shown = await semantic(call, surface, { kind: "command", id: "app.state.read", value: { id: "agent.state" } }).catch(() => null);
    const applies = shown?.filter === "since" && (shown.since === undefined || Math.abs(Date.parse(shown.since) - Date.parse(since)) < 1000);
    if (!applies) problems.push(`Assistant conversations: the since filter did not apply (${set?.error ?? set?.message ?? `the list shows ${shown?.filter ?? "unknown"}`}); update the Assistant (just sync -a) and prep again`);
    else {
      applied.chatsSince = since;
      done.push(`Assistant lists only conversations started since ${since}`);
    }
    // The open conversation would still show beside the empty list: start a new chat (the old one stays saved).
    const open = await semantic(call, surface, { kind: "command", id: "app.state.read", value: { id: "agent.state" } }).catch(() => null);
    if (open?.messageCount) {
      await semantic(call, surface, { kind: "command", id: "agent.thread.new", value: {} })
        .then(() => done.push("Assistant shows a new empty chat (the open one stays saved)"))
        .catch(err => problems.push(`Assistant new chat: ${err.message}`));
    }
  }

  const desktop = await semantic(call, "desktop", { kind: "command", id: "app.state.read", value: { id: "desktop.widgets.state" } }).catch(err => ({ error: err.message }));
  const empty = desktop?.error ? null : emptyWidgets(desktop);
  if (empty === null) problems.push(`desktop: widgets not checked (${desktop.error})`);
  for (const w of empty ?? []) problems.push(`desktop: the ${w.type} widget is an empty frame${w.geometry ? ` at ${w.geometry.x},${w.geometry.y}` : ""}${w.installed ? "" : " (its extension is not installed)"}; remove it or reload the desktop`);

  await save();
  return { ok: problems.length === 0, done, problems, before, applied, ...(empty ? { emptyWidgets: empty } : {}) };
}

/** Puts back what prepareRecording changed, from the saved state; a no-op when nothing was prepared. */
export async function restoreRecording({ call, readState, removeState, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const saved = await readState();
  if (!saved) return { ok: true, restored: false, done: ["nothing to restore (no prep was saved)"], problems: [] };
  const { before = {}, applied = {}, app = AGENT_APP, surface = AGENT_SURFACE } = saved;
  const done = [], problems = [];
  const attempt = async (what, fn) => { try { const r = await fn(); if (r) done.push(r); } catch (err) { problems.push(`${what}: ${err.message}`); } };

  if (applied.dnd && before.dnd !== undefined) {
    await attempt("Do Not Disturb", async () => { await call("NotificationRpc.setDndEnabled", { enabled: before.dnd }); return `Do Not Disturb ${before.dnd ? "left on" : "off"}`; });
  }
  if (applied.chatsSince) {
    await attempt("Assistant conversations", async () => {
      // The filter is kept by the Assistant page itself, so its window must be open to put it back.
      if (!(await assistantWindow(call, app))) await openAssistant(call, { app, surface, sleep });
      await semantic(call, surface, { kind: "command", id: "agent.sidebar.filter.set", value: { filter: before.chatsFilter ?? "all" } });
      return `Assistant lists ${before.chatsFilter ?? "all"} conversations again`;
    });
  }
  if (before.assistant && (applied.assistant || applied.chatsSince)) {
    await attempt("Assistant window", async () => {
      const win = await assistantWindow(call, app);
      if (!before.assistant.open) {
        if (win) await call("DesktopWindowRpc.windowAction", { app, action: "close" });
        return "Assistant closed (it was not open)";
      }
      if (!win) return "Assistant window is gone; nothing to move back";
      if (before.assistant.maximized) { await call("DesktopWindowRpc.windowAction", { app, action: "maximize" }); return "Assistant maximized again"; }
      const g = before.assistant.geometry;
      if (!g) return "Assistant left where it is (its earlier place was not known)";
      const r = await call("DesktopWindowRpc.placeWindow", { app, rect: g });
      if (!r?.ok) throw new Error(r?.error ?? "not moved back");
      return `Assistant back at ${g.x},${g.y} ${g.width}x${g.height}`;
    });
  }
  if (!problems.length) await removeState();
  return { ok: problems.length === 0, restored: true, done, problems };
}
