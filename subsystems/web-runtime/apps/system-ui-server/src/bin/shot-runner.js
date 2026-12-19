// Shot-list runner for `os-cfg studio shoot`: records takes from a declared list of steps, so an agent (or a
// person) can reshoot a whole demo the same way every time instead of keeping ad-hoc scripts. Each take is
// started, driven, marked, stopped and checked; a black take is retaken. Pure orchestration: every effect goes
// through `call(method, params)` (session RPCs), so tests run it against a fake.
//
// List format:
//   { "project": "<doc>", "takes": [ { "id", "label", "audio": ["desktop"], "cursor": "hidden"|"embedded",
//       "fps": 60, "setup": [steps], "steps": [steps], "teardown": [steps], "retries": 1, "waitForRecorder": 900 } ] }
//   waitForRecorder: when another take holds the recorder (one records at a time), wait up to this many seconds for
//   it to finish after setup instead of failing (default 900; 0 fails at once)
//   setup runs unrecorded before the take; teardown runs unrecorded after every attempt, even a failed one, to put
//   back whatever the take changed (a theme, an open window).
// Steps (one action key each):
//   { "wait": 1.5 }                                   seconds
//   { "mark": "label", "kind": "beat", "data": {} }   a director mark (cut points, zoom-hint rects); with
//   { "beat": "name", "steps": [...], "retries": 2, "undo": [...] }   run as one unit; a failing beat runs again
//     "measure": {"surface", "selector", "panel"?} it records that element's rect (highlight targets for voice beats;
//                                                     panel picks the top or bottom panel when a style has two)
//   { "ui": [batch steps], "surface": "desktop" }      UI controller batch (click/type/wait/eval); while recording, each
//                                                     click/type/hover target is marked first (`cursor` mark) so the
//                                                     edit can draw a smooth cursor (take "cursorMarks": false: off)
//   { "launch": "org.appmage.Files" }                 open an app
//   { "window": "maximize" | "close-all" }            act on every open window
//   { "window": "place", "app": "org.appmage.Agent", "width": 1100, "height": 820, "align": "center", "margin": 0 }
//                                                     one app's window at a size and anchor (or "slot": "right");
//                                                     DesktopWindowRpc.placeWindow, confirmed by the compositor
//   { "until": { "ui": { "surface", "selector", "state" } | "event": "topic", "where": {} | "file": "/path"
//              | "rpc": "Method", "params": {}, "path": "a.b", "equals": v }, "timeout": 120, "cue": "…", "mark": "…" }
//                                                     wait for a condition instead of a fixed time (a person
//                                                     approving, a page loaded, a file saved); `cue` is shown to the
//                                                     person and marked `note` "human: …", `mark` is marked when met
//   { "avatar": "moveTo", "x": .5, "y": .6, "durationMs": 1500, "wait": true }   Spark (any controlAvatar action;
//                                                     wait: until it has finished). Spark's own line,
//                                                     { "avatar": "speak", "text": "…", "caption": "…" }, leaves a
//                                                     `spark` mark (text, written form) captioned like a `say` line
//   { "say": "text", "caption": "…", "voice": "…", "wait": 0.6 }   Spark speaks the line to the end, then pauses
//                                                     `wait` s; a `say` mark carries the text (and its written form)
//   { "rpc": "Method.name", "params": {}, "timeout": 90 }  anything else the session exposes (timeout: seconds, for a slow call)
//   { "auth": { "expect": "settings.system" }, "timeout": 60, "mark": "…" }
//                                                     an administrator password prompt is answered (dev images only):
//                                                     `just showcase record` runs `just instance auth-prompt` on the
//                                                     host, which streams the stored password into the real
//                                                     dialog; this step waits until a prompt opened during this shot
//                                                     list, asking for `expect`, is authorized (refused: fails at once)
//   { "remember": "newApp", "surface": "^app:local\\.me\\.", "timeout": 60 }
//                                                     the app id of a UI surface that connected after setup
//                                                     (e.g. the window of an app the Assistant just made), kept as
//                                                     {{newApp}}: any later string in the take may use it (a surface
//                                                     "app:{{newApp}}", an rpc param), so steps can act on an app whose
//                                                     id is only known once it exists; "project": "newProject" also
//                                                     keeps the creation project it was made from (My creations); "creation": "^local\\.me\\." instead of
//                                                     "surface": an installed app of My creations new since setup
//                                                     (an app that was made but not opened)
// Any step may have "optional": true (failure is reported, the take goes on).

import { authorizedSince } from "./ui-auth-prompt.js";

const WORDS_PER_SECOND = 2.6; // spoken pace used when a `say` step gives no explicit wait

export function speechSeconds(text) {
  const words = String(text).split(/\s+/).filter(Boolean).length;
  return Math.round((0.8 + words / WORDS_PER_SECOND) * 10) / 10;
}

export function validateShotList(list) {
  const problems = [];
  if (!list || typeof list !== "object") return ["the shot list must be a JSON object"];
  if (!list.project) problems.push("project is required");
  if (!Array.isArray(list.takes) || !list.takes.length) problems.push("takes must be a non-empty array");
  const ids = new Set();
  const actions = ["wait", "mark", "ui", "launch", "window", "avatar", "say", "rpc", "until", "auth", "remember", "beat"];
  for (const [i, take] of (list.takes ?? []).entries()) {
    const where = `takes[${i}]${take?.id ? ` (${take.id})` : ""}`;
    if (!take?.id || !/^[a-z0-9][a-z0-9._-]*$/i.test(take.id)) problems.push(`${where}: id must be a simple name`);
    if (ids.has(take?.id)) problems.push(`${where}: duplicate id`);
    ids.add(take?.id);
    for (const field of ["setup", "steps", "teardown"]) {
      for (const [j, step] of (take?.[field] ?? []).entries()) {
        // `wait` is its own action, or a modifier of say/avatar steps
        let keys = actions.filter(a => a in (step ?? {}));
        if (keys.length > 1 && (keys.includes("say") || keys.includes("avatar"))) keys = keys.filter(k => k !== "wait");
        if (keys.includes("until") || keys.includes("auth")) keys = keys.filter(k => k !== "mark"); // marked when met
        if (keys.length !== 1) problems.push(`${where}.${field}[${j}]: needs exactly one of ${actions.join(", ")}`);
        if (keys[0] === "wait" && !(step.wait >= 0 && step.wait <= 120)) problems.push(`${where}.${field}[${j}]: wait is seconds, 0..120`);
        if (keys[0] === "ui" && (!Array.isArray(step.ui) || !step.surface)) problems.push(`${where}.${field}[${j}]: ui needs a steps array and a surface`);
        if (keys[0] === "window") problems.push(...windowStepProblems(step).map(p => `${where}.${field}[${j}]: ${p}`));
        if (keys[0] === "until") problems.push(...untilStepProblems(step).map(p => `${where}.${field}[${j}]: ${p}`));
        if (keys[0] === "auth") problems.push(...authStepProblems(step).map(p => `${where}.${field}[${j}]: ${p}`));
        if (keys[0] === "beat") problems.push(...beatStepProblems(step).map(p => `${where}.${field}[${j}]: ${p}`));
        if (keys[0] === "remember" && (!/^[A-Za-z][A-Za-z0-9]*$/.test(String(step.remember)) || !((typeof step.surface === "string" && step.surface) || (typeof step.creation === "string" && step.creation)))) problems.push(`${where}.${field}[${j}]: remember needs a name (letters and digits) and a surface or creation pattern`);
      }
    }
    if (!Array.isArray(take?.steps) || !take.steps.length) problems.push(`${where}: steps must be a non-empty array`);
  }
  return problems;
}

const ANCHORS = ["top-left", "top-center", "top-right", "middle-left", "center", "middle-right", "bottom-left", "bottom-center", "bottom-right"];
const UI_STATES = ["visible", "hidden", "absent", "present", "enabled", "disabled"];

export function windowStepProblems(step) {
  if (["maximize", "close-all"].includes(step.window)) return [];
  if (step.window !== "place") return ["window is maximize, close-all or place"];
  const problems = [];
  if (typeof step.app !== "string" || !step.app) problems.push("window place needs app (an app id or name)");
  const sized = step.width > 0 && step.height > 0;
  if (!step.slot && !sized) problems.push("window place needs width and height (with align), or a slot");
  if (sized && step.align !== undefined && !ANCHORS.includes(step.align)) problems.push(`align is one of ${ANCHORS.join(", ")}`);
  return problems;
}

export function untilStepProblems(step) {
  const u = step.until;
  if (!u || typeof u !== "object") return ["until needs a condition: ui, event, file or rpc"];
  const kinds = ["ui", "event", "file", "rpc"].filter(k => k in u);
  const problems = [];
  if (kinds.length !== 1) problems.push("until needs exactly one of ui, event, file, rpc");
  if (kinds[0] === "ui" && (!u.ui?.surface || !u.ui?.selector || (u.ui.state !== undefined && !UI_STATES.includes(u.ui.state)))) problems.push(`until.ui needs surface, selector and a state (${UI_STATES.join(", ")})`);
  if (kinds[0] === "event" && typeof u.event !== "string") problems.push("until.event is an event topic");
  if (kinds[0] === "file" && !(typeof u.file === "string" && u.file.startsWith("/"))) problems.push("until.file is an absolute path");
  if (kinds[0] === "rpc" && typeof u.rpc !== "string") problems.push("until.rpc is a method name");
  if (step.timeout !== undefined && !(step.timeout > 0 && step.timeout <= 3600)) problems.push("timeout is seconds, up to 3600");
  return problems;
}

/**
 * A beat: `{"beat": "say-2", "steps": [...], "retries": 2, "undo": [...]}`. Its steps run as one unit; when one fails
 * (a line the Assistant answered off-script, a transient error), the beat alone runs again, up to `retries` more
 * times (default 2), after its `undo` steps (each optional) put back what the failed attempt changed. Recording, each
 * attempt is marked (`attempt:<beat>`) and each failure too (`retry:<beat>`, with the error), so the edit leaves the
 * failed attempts out (showcase targets: marks between an attempt and its retry are dropped).
 */
export function beatStepProblems(step) {
  const problems = [];
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(String(step.beat ?? ""))) problems.push("beat needs a simple name");
  if (!Array.isArray(step.steps) || !step.steps.length) problems.push("beat needs a non-empty steps array");
  if (step.retries !== undefined && !(Number.isInteger(step.retries) && step.retries >= 0 && step.retries <= 5)) problems.push("beat retries is 0..5");
  if (step.undo !== undefined && !Array.isArray(step.undo)) problems.push("beat undo is a steps array");
  const inner = validateShotList({ project: "beat", takes: [{ id: "beat", steps: [...(step.steps ?? []), ...(step.undo ?? [])] }] });
  problems.push(...inner.filter(p => !/steps must be a non-empty array/.test(p)).map(p => p.replace(/^takes\[0\] \(beat\)\.steps/, "beat")));
  return problems;
}

async function beatStep(step, ctx) {
  const tries = 1 + (step.retries ?? 2);
  const log = ctx.log ?? (() => {});
  const mark = async (kind, data) => {
    if (!ctx.recording) return;
    try { await ctx.call("StudioRpc.captureMark", { kind, label: step.beat, data }); } catch (err) { log(`    beat ${step.beat}: ${kind} mark failed: ${err.message}`); }
  };
  ctx.vars ??= {};
  for (let attempt = 1; ; attempt++) {
    // {{beatAttempt}}: an attempt's own names (a cued line's done file must not be met by the failed attempt's)
    ctx.vars.beatAttempt = String(attempt);
    await mark("attempt", { attempt });
    try {
      await runSteps(step.steps, ctx, log);
      return `beat ${step.beat}${attempt > 1 ? ` (attempt ${attempt} of ${tries})` : ""}`;
    } catch (err) {
      if (attempt >= tries) throw new Error(`beat ${step.beat}: ${err.message} (${attempt} attempt${attempt > 1 ? "s" : ""})`);
      log(`    beat ${step.beat}: attempt ${attempt} failed (${err.message}); running it again`);
      await mark("retry", { attempt, error: String(err.message).slice(0, 300) });
      await runSteps((step.undo ?? []).map(u => ({ ...u, optional: true })), ctx, log);
    }
  }
}

export function authStepProblems(step) {
  const a = step.auth;
  const problems = [];
  if (!a || typeof a !== "object" || Array.isArray(a)) problems.push("auth is an object: { \"expect\": \"<action id text>\" }");
  else if (a.expect !== undefined && !(typeof a.expect === "string" && /^[a-z0-9._-]{1,80}$/i.test(a.expect))) problems.push("auth.expect is part of an action id (letters, digits, . _ -)");
  if (step.timeout !== undefined && !(step.timeout > 0 && step.timeout <= 600)) problems.push("timeout is seconds, up to 600");
  return problems;
}

/** All `auth` steps of a shot list's takes (setup, steps), in order: the host answers one prompt for each. */
export function authSteps(list, only = null) {
  return (list?.takes ?? []).filter(t => !only || only.includes(t.id))
    .flatMap(t => [...(t.setup ?? []), ...(t.steps ?? [])]).filter(s => s && "auth" in s);
}

/**
 * Waits until the host's `just instance auth-prompt` has answered an administrator prompt asking for `expect`
 * (see the file comment). This step never sees or handles the password: it only reads the dialogs' states.
 */
async function authStep(step, { call, sleep, recording, authDialogs, authState, now = () => Date.now() }) {
  if (typeof authDialogs !== "function") throw new Error("auth needs the shell's dialog list (run the shot list with os-cfg studio shoot on a dev image)");
  const expect = step.auth?.expect ?? "";
  const timeoutMs = Math.round((step.timeout ?? 60) * 1000);
  const started = now();
  for (;;) {
    const { authorized, failed } = authorizedSince(await authDialogs(), { expect, since: authState.since, seen: authState.seen });
    if (authorized) {
      authState.seen.add(authorized.id);
      if (step.mark && recording) await call("StudioRpc.captureMark", { kind: step.kind ?? "beat", label: step.mark });
      return `auth ${expect || "admin"}: authorized (${authorized.appName ?? "?"}, ${Math.round((now() - started) / 100) / 10} s)${step.mark ? `, mark ${step.mark}` : ""}`;
    }
    if (failed) throw new Error(`auth ${expect || "admin"}: the password was refused (${failed.error || "authentication failed"})`);
    if (now() - started >= timeoutMs) throw new Error(`auth ${expect || "admin"}: no authorized administrator prompt within ${step.timeout ?? 60} s (the host answers it: just showcase record runs just instance auth-prompt)`);
    await sleep(500);
  }
}

/** A dotted path into a value ("data.state"); the value itself for no path. */
const pick = (value, dotted) => (dotted ? String(dotted).split(".").reduce((v, k) => (v == null ? undefined : v[k]), value) : value);
/** `where` is a subset of `data` (nested objects compared the same way). */
export function matches(data, where) {
  if (where === undefined) return true;
  if (where === null || typeof where !== "object") return Object.is(data, where) || data === where;
  if (data === null || typeof data !== "object") return false;
  return Object.entries(where).every(([k, v]) => matches(data[k], v));
}

/** Places one app's window at a size and anchor, or in a slot (DesktopWindowRpc.placeWindow). */
async function placeStep(step, call, sleep) {
  const request = step.slot ? { app: step.app, slot: step.slot }
    : { app: step.app, rect: { width: step.width, height: step.height, align: step.align ?? "center", ...(step.margin !== undefined ? { margin: step.margin } : {}) } };
  // A window that has only just opened can still be settling (its open animation, a remembered place): the
  // compositor then reports it elsewhere. Ask again before failing (2026-12-09: placed on the second try).
  // A window an earlier step has just opened may not be there yet (NO_WINDOW): placing it as soon as it appears keeps
  // it from being seen where it first opens (a1 on a test VM 2026-12-11: the editor stood over Spark until it was placed).
  let r;
  for (let attempt = 0, waited = 0; attempt < 3; ) {
    r = await call("DesktopWindowRpc.placeWindow", request);
    if (r?.ok || !["NOT_CONFIRMED", "NO_WINDOW"].includes(r?.code)) break;
    if (r.code === "NO_WINDOW") { if ((waited += 150) > 6000) break; await sleep(150); continue; }
    attempt++;
    if (attempt < 3) await sleep(800);
  }
  if (!r?.ok) throw new Error(`window place ${step.app}: ${r?.error ?? r?.code ?? "not placed"}`);
  const g = r.geometry;
  return `window place ${step.app}${g ? ` at ${g.x},${g.y} ${g.width}x${g.height}` : ""}`;
}

/**
 * Waits for a condition (see the file comment). A person's cue is printed and marked before the wait, so the edit
 * knows where a human took over. Times out with an error (an optional step lets the take go on).
 */
async function untilStep(step, { call, sleep, recording, log = () => {}, waitEvent, fileExists, now = () => Date.now() }) {
  const u = step.until;
  const timeoutMs = Math.round((step.timeout ?? 120) * 1000);
  const intervalMs = Math.max(100, Math.round((step.interval ?? 0.5) * 1000));
  if (step.cue) {
    log(`    CUE: ${step.cue}`);
    if (recording) await call("StudioRpc.captureMark", { kind: "note", label: `human: ${String(step.cue).replace(/^human:\s*/i, "")}`.slice(0, 500) });
  }
  const started = now();
  let met = false, what;
  if ("ui" in u) {
    what = `ui ${u.ui.surface} ${u.ui.selector} ${u.ui.state ?? "visible"}`;
    // One UI batch may run for at most 120 s (UiControllerRpc): wait in slices.
    for (let left = timeoutMs; left > 0 && !met;) {
      const slice = Math.min(100000, left), sent = now();
      // A surface that is not connected yet (a window still opening) is refused with an error: not met yet.
      const r = await call("UiControllerRpc.runBatch", { surface: u.ui.surface, steps: [{ action: "wait", selector: u.ui.selector, state: u.ui.state ?? "visible", timeout: slice, interval: intervalMs }], timeout: Math.min(120000, slice + 5000) }).catch(() => null);
      met = Boolean(r?.ok);
      left = timeoutMs - (now() - started);
      if (!met && left > 0 && now() - sent < slice) await sleep(intervalMs); // refused at once: the surface may not exist yet
    }
  } else if ("event" in u) {
    what = `event ${u.event}`;
    if (typeof waitEvent !== "function") throw new Error("until.event needs the session event stream (run the shot list with os-cfg studio shoot)");
    met = Boolean(await waitEvent(u.event, data => matches(data, u.where), timeoutMs));
  } else if ("file" in u) {
    what = `file ${u.file}`;
    if (typeof fileExists !== "function") throw new Error("until.file needs file access (run the shot list with os-cfg studio shoot)");
    while (!(met = await fileExists(u.file)) && now() - started < timeoutMs) await sleep(intervalMs);
  } else {
    what = `rpc ${u.rpc}${u.path ? ` ${u.path}` : ""}`;
    while (now() - started < timeoutMs) {
      const value = pick(await call(u.rpc, u.params ?? {}).catch(() => undefined), u.path);
      met = "equals" in u ? matches(value, u.equals) : Boolean(value);
      if (met) break;
      await sleep(intervalMs);
    }
  }
  if (!met) throw new Error(`until ${what}: not met within ${step.timeout ?? 120} s${step.cue ? ` (cue: ${step.cue})` : ""}`);
  const waited = Math.round((now() - started) / 100) / 10;
  if (step.mark && recording) await call("StudioRpc.captureMark", { kind: step.kind ?? "beat", label: step.mark });
  return `until ${what} (${waited} s)${step.mark ? `, mark ${step.mark}` : ""}`;
}

async function windowIds(call) {
  const r = await call("DesktopWindowRpc.listWindows", {});
  const list = Array.isArray(r) ? r : r?.windows ?? r?.result ?? [];
  return (Array.isArray(list) ? list : []).map(w => w?.id).filter(id => id !== undefined && id !== null);
}

const POINTER_ACTIONS = new Set(["click", "type", "hover", "check", "select", "clear", "focus"]);
const isPointerStep = s => POINTER_ACTIONS.has(s?.action) && typeof s.selector === "string";

/**
 * An element's rect and its surface's viewport (px), or null when it is not there. A shell surface also reports its
 * own panel edge ([data-panel-position]: a style can put the panel at the top or the bottom mid-take, so the edge is
 * read with the rect, never cached). A surface name can have several live instances (a Mac-like style has a menu
 * bar panel and a dock panel, both shell:panel): each is asked, and `panel` ("top" | "bottom" ...) picks one.
 */
export async function measureElement(call, surface, selector, { panel = null, sleep = null, within = 0, every = 300 } = {}) {
  // a style change rebuilds the panels: right after one, the new panel may not be registered (or painted) yet
  // (s04 on a test VM, 2026-12-10: the Mac dock and the Orion panel measured a second after the switch came back empty).
  // A count of tries `every` ms apart over `within` ms, timed by the injected sleep (no wall clock: a test's sleep is
  // instant, so it never spins for the whole window).
  const tries = sleep ? 1 + Math.ceil(within / every) : 1;
  for (let i = 1; ; i++) {
    const found = await measureOnce(call, surface, selector, panel);
    if (found || i >= tries) return found;
    await sleep(every);
  }
}

async function measureOnce(call, surface, selector, panel) {
  const code = `const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect();
if (!r.width || !r.height) return null;
return { rect: { x: r.x, y: r.y, width: r.width, height: r.height }, viewport: { width: window.innerWidth, height: window.innerHeight },
  panel: document.querySelector("[data-panel-position]")?.dataset.panelPosition ?? null };`;
  const ask = async (target) => {
    try {
      const r = await call("UiControllerRpc.runBatch", { surface: target, steps: [{ action: "eval", code }], timeout: 5000 });
      if (!r?.ok && r?.results?.[0]?.code === "OPERATION_NOT_SUPPORTED") return await inspected(target);
      const v = r?.ok ? r.results?.[0]?.value : null;
      return v?.rect ? v : null;
    } catch { return null; }
  };
  // An installed app's window refuses eval (app-sdk ui-controller): every measure on "app:{{newApp}}" came back empty
  // and s08's camera regions were never recorded (test VM, 2026-12-11). Its inspect step gives the rect and the page size.
  const inspected = async (target) => {
    const r = await call("UiControllerRpc.runBatch", { surface: target, steps: [{ action: "inspect", selector }], timeout: 5000 });
    const v = r?.ok ? r.results?.[0]?.value : null;
    if (!v?.rect?.width || !v?.rect?.height || v.visible === false) return null;
    const { x, y, width, height } = v.rect;
    return { rect: { x, y, width, height }, ...(v.viewport?.width ? { viewport: { width: v.viewport.width, height: v.viewport.height } } : {}), panel: null };
  };
  let instances = [];
  if (!String(surface).startsWith("app:")) {
    try {
      const listed = await call("UiControllerRpc.surfaces", { detail: "compact" });
      const all = Array.isArray(listed) ? listed : listed?.surfaces ?? [];
      // compact surfaces name an instance controllerInstanceId (runBatch accepts it as the surface)
      instances = all.filter(x => x?.surface === surface && (x.controllerInstanceId || x.instanceId)).map(x => x.controllerInstanceId || x.instanceId);
    } catch { instances = []; }
  }
  if (instances.length < 2) {
    const one = await ask(surface);
    return one && (!panel || one.panel === panel) ? strip(one) : null;
  }
  const found = (await Promise.all(instances.map(ask))).filter(Boolean);
  const pick = panel ? found.find(v => v.panel === panel) : found[0];
  return pick ? strip(pick) : null;
}
const strip = (v) => (v.panel ? v : (({ panel, ...rest }) => rest)(v));

/** Measures a UI step's target in its surface and marks it on the take (`cursor` mark). Never fails the take. */
export async function markCursorTarget(call, surface, s, panel = null) {
  const code = `const el = document.querySelector(${JSON.stringify(s.selector)}); if (!el) return null;
el.scrollIntoView({ block: "center", inline: "center" }); const r = el.getBoundingClientRect();
return { rect: { x: r.x, y: r.y, width: r.width, height: r.height }, viewport: { width: window.innerWidth, height: window.innerHeight } };`;
  try {
    const r = await call("UiControllerRpc.runBatch", { surface, steps: [{ action: "eval", code }], timeout: 5000 });
    let target = r?.ok ? r.results?.[0]?.value : null;
    // an installed app's window refuses eval: its inspect step gives the rect and the page size (s08 on a test VM,
    // 2026-12-11: the Netflix form typed into the new app had no cursor marks, so no pointer was drawn)
    if (!r?.ok && r?.results?.[0]?.code === "OPERATION_NOT_SUPPORTED") {
      const i = await call("UiControllerRpc.runBatch", { surface, steps: [{ action: "inspect", selector: s.selector }], timeout: 5000 });
      const v = i?.ok ? i.results?.[0]?.value : null;
      target = v?.rect?.width && v?.rect?.height && v.visible !== false && v.viewport?.width
        ? { rect: { x: v.rect.x, y: v.rect.y, width: v.rect.width, height: v.rect.height }, viewport: { width: v.viewport.width, height: v.viewport.height } } : null;
    }
    if (!target?.rect) return false;
    const action = s.action === "type" ? "type" : s.action === "hover" ? "move" : "click";
    await call("StudioRpc.captureMark", { kind: "cursor", label: `${action} ${String(s.selector).slice(0, 80)}`, data: { action, surface, ...target, ...(panel ? { panel } : {}),
      ...(action === "type" ? { chars: String(s.value ?? s.text ?? "").length, charDelayMs: s.charDelayMs ?? 0 } : {}) } });
    return true;
  } catch { return false; }
}

/**
 * After a `type` step: the typed text's own lines in its field (surface px), logged as a `typed <selector>` note, so
 * the edit's typed-input highlight (Studio's band behind the words) needs no frame analysis. A text field's words are
 * not in the DOM, so a mirror of the field (same box, font and wrapping) holds its value and a Range gives each line's
 * box; scrolled text and lines outside the field are clipped to it. Never fails the take.
 */
export const TYPED_TEXT_CODE = (selector) => `const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null;
const r = el.getBoundingClientRect(); let rects = [];
if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
  const cs = getComputedStyle(el), m = document.createElement("div");
  for (const k of ["font", "letterSpacing", "wordSpacing", "textTransform", "textIndent", "lineHeight", "tabSize", "direction", "textAlign", "boxSizing",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth"]) m.style[k] = cs[k];
  const area = el instanceof HTMLTextAreaElement;
  Object.assign(m.style, { position: "fixed", left: r.x + "px", top: r.y + "px", width: r.width + "px", visibility: "hidden", pointerEvents: "none",
    borderStyle: "solid", borderColor: "transparent", whiteSpace: area ? "pre-wrap" : "pre", overflowWrap: area ? "break-word" : "normal" });
  m.textContent = el.value; document.body.appendChild(m);
  const g = document.createRange(); g.selectNodeContents(m);
  rects = [...g.getClientRects()].map(q => ({ x: q.x - el.scrollLeft, y: q.y - el.scrollTop, width: q.width, height: q.height }));
  m.remove();
} else { const g = document.createRange(); g.selectNodeContents(el); rects = [...g.getClientRects()]; }
const lines = [];
for (const q of rects) {
  const x0 = Math.max(q.x, r.x), x1 = Math.min(q.x + q.width, r.x + r.width), y0 = Math.max(q.y, r.y), y1 = Math.min(q.y + q.height, r.y + r.height);
  if (x1 - x0 < 1 || y1 - y0 < 1) continue;
  const same = lines.find(l => Math.abs(l.y - y0) < 2 && Math.abs(l.height - (y1 - y0)) < 2);
  if (same) { const e = Math.max(same.x + same.width, x1); same.x = Math.min(same.x, x0); same.width = e - same.x; }
  else lines.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
}
return { field: { x: r.x, y: r.y, width: r.width, height: r.height }, viewport: { width: window.innerWidth, height: window.innerHeight }, lines };`;

export async function markTypedText(call, surface, s, panel = null) {
  try {
    const r = await call("UiControllerRpc.runBatch", { surface, steps: [{ action: "eval", code: TYPED_TEXT_CODE(s.selector) }], timeout: 5000 });
    const v = r?.ok ? r.results?.[0]?.value : null;
    if (!v?.field || !Array.isArray(v.lines) || !v.lines.length) return false;
    await call("StudioRpc.captureMark", { kind: "note", label: `typed ${String(s.selector).slice(0, 80)}`, data: { action: "typed", surface, ...v, ...(panel ? { panel } : {}) } });
    return true;
  } catch { return false; }
}

/** The panel's edge (top, bottom, left, right) as the live panel page shows it, or null. */
export async function panelEdge(call) {
  try {
    const r = await call("UiControllerRpc.runBatch", { surface: "shell:panel", timeout: 5000,
      steps: [{ action: "eval", code: `return document.querySelector("[data-panel-position]")?.dataset.panelPosition ?? null;` }] });
    const edge = r?.ok ? r.results?.[0]?.value : null;
    return ["top", "bottom", "left", "right"].includes(edge) ? edge : null;
  } catch { return null; }
}

/** A step with every "{{name}}" in its strings replaced by a remembered value; an unknown name fails the step. */
export function withVars(step, vars = {}) {
  const swap = v => typeof v === "string" ? v.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/gu, (_, name) => {
    if (!(name in vars)) throw new Error(`{{${name}}} is not remembered yet (a remember step must come first)`);
    return vars[name];
  }) : Array.isArray(v) ? v.map(swap) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v;
  return swap(step);
}

/**
 * remember: waits for a UI surface matching `surface` (a pattern on the surface name) that was not there when this
 * attempt's setup ended (in setup: since the attempt began), and keeps its app id. The newest registration wins when several are new.
 */
async function rememberStep(step, { call, sleep, vars, baseline, now = () => Date.now() }) {
  const byCreation = typeof step.creation === "string";
  const pattern = new RegExp(byCreation ? step.creation : step.surface, "u");
  const until = now() + (step.timeout ?? 60) * 1000;
  for (;;) {
    let hit = null;
    if (byCreation) {
      // an installed app of My creations whose id was not there when setup ended (the app the Assistant just made)
      const c = await call("AppStoreRpc.creations", {}).catch(() => null);
      hit = (c?.creations ?? c?.data?.creations ?? []).find(x => pattern.test(String(x?.id ?? "")) && x.installed && !baseline?.has(`creation:${x.id}`)) ?? null;
    } else {
      const r = await call("UiControllerRpc.surfaces", { detail: "compact" }).catch(() => null);
      const list = (Array.isArray(r) ? r : r?.surfaces ?? []).filter(x => pattern.test(String(x?.surface ?? "")) && !baseline?.has(x.controllerInstanceId ?? x.surface));
      hit = list.sort((a, b) => (b.updatedAt ?? b.generation ?? 0) - (a.updatedAt ?? a.generation ?? 0))[0] ?? null;
    }
    if (hit) {
      const value = byCreation ? hit.id : hit.appId || String(hit.surface).replace(/^app:/u, "");
      vars[step.remember] = value;
      // project: also keep the creation project that app was made from (My creations), e.g. for listing screenshots
      if (step.project) {
        const c = await call("AppStoreRpc.creations", {}).catch(() => null);
        const mine = (c?.creations ?? c?.data?.creations ?? []).find(x => x?.id === value && x.project);
        if (!mine) throw new Error(`remember ${step.project}: ${value} is not one of My creations`);
        vars[step.project] = mine.project;
      }
      return `remember ${step.remember} = ${value}${step.project ? `, ${step.project} = ${vars[step.project]}` : ""}`;
    }
    if (now() > until) throw new Error(`remember ${step.remember}: no new ${byCreation ? "creation" : "surface"} matching ${byCreation ? step.creation : step.surface} after ${step.timeout ?? 60} s`);
    await sleep(1000);
  }
}

/** The UI registrations present now (by controller instance: a new window of a reused app id is still new). */
async function surfaceBaseline(call) {
  const r = await call("UiControllerRpc.surfaces", { detail: "compact" }).catch(() => null);
  const c = await call("AppStoreRpc.creations", {}).catch(() => null);
  return new Set([...(Array.isArray(r) ? r : r?.surfaces ?? []).map(x => x?.controllerInstanceId ?? x?.surface),
    ...(c?.creations ?? c?.data?.creations ?? []).map(x => x?.id && `creation:${x.id}`)].filter(Boolean));
}

/** One step; returns a short description of what happened. Throws on failure. */
async function runStep(step, ctx) {
  if ("beat" in step) return beatStep(step, ctx); // its steps take their remembered values when each runs
  step = withVars(step, ctx.vars);
  const { call, sleep, recording, cursorMarks = true } = ctx;
  if ("remember" in step) return rememberStep(step, ctx);
  // a wait may carry "_why" notes, as validateShotList allows (b0b's documented wait was refused mid-take, 2026-12-10)
  if (Object.keys(step).filter(k => k !== "optional" && !k.startsWith("_")).join() === "wait") { await sleep(step.wait * 1000); return `wait ${step.wait}s`; }
  if ("until" in step) return untilStep(step, ctx);
  if ("auth" in step) return authStep(step, ctx);
  if (step.window === "place") return placeStep(step, call, sleep);
  if ("mark" in step) {
    if (!recording) return `mark ${step.kind ?? "beat"}:${step.mark} (not recording)`;
    // `measure: {surface, selector}`: the mark records that element's rect in its surface (what a voice beat shows:
    // the Assistant's reply, a timer in the panel), so the edit's highlights point at it on every take.
    const measured = step.measure ? await measureElement(call, step.measure.surface, step.measure.selector, { panel: step.measure.panel ?? null, sleep, within: 4000 }) : null;
    // a shell surface's place on screen follows its panel edge, read with the rect (measureElement); a page with no
    // panel of its own (the overlay) falls back to the live panel edge
    if (measured && !String(step.measure.surface).startsWith("app:") && !measured.panel) {
      if (ctx.panel === undefined) ctx.panel = await panelEdge(call);
      if (ctx.panel) measured.panel = ctx.panel;
    }
    if (step.measure && !measured && !step.optional) throw new Error(`mark ${step.mark}: ${step.measure.selector} is not on ${step.measure.surface}`);
    const data = step.data || measured ? { ...(step.data ?? {}), ...(measured ? { surface: step.measure.surface, ...measured } : {}) } : null;
    const r = await call("StudioRpc.captureMark", { kind: step.kind ?? "beat", label: step.mark, ...(data ? { data } : {}) });
    if (r?.ok === false) throw new Error(r.error?.message ?? "mark failed");
    return `mark ${step.kind ?? "beat"}:${step.mark}`;
  }
  if ("ui" in step) {
    // While recording, every pointer action is preceded by a `cursor` mark at its target, so the edit can draw a
    // cursor that glides there and clicks (UI-controller clicks are DOM events: the pointer itself never moves).
    const pointerSteps = recording && cursorMarks ? step.ui.filter(isPointerStep).length : 0;
    const batches = pointerSteps ? step.ui.map(s => [s]) : [step.ui];
    for (const batch of batches) {
      if (pointerSteps && isPointerStep(batch[0])) {
        // shell surfaces are layer surfaces anchored around the panel: its live edge places them on screen
        if (!String(step.surface).startsWith("app:") && ctx.panel === undefined) ctx.panel = await panelEdge(call);
        await markCursorTarget(call, step.surface, batch[0], ctx.panel);
      }
      const r = await call("UiControllerRpc.runBatch", { surface: step.surface, steps: batch, timeout: step.timeout ?? 30000 });
      if (!r?.ok) {
        const failed = (r?.results ?? []).find(x => !x.ok);
        throw new Error(`ui on ${step.surface}: ${failed?.error ?? r?.error ?? "batch failed"}`);
      }
      // the words just typed, where they sit in the field (the edit's band behind them; typed-words.mjs)
      if (pointerSteps && batch[0]?.action === "type") await markTypedText(call, step.surface, batch[0], ctx.panel ?? null);
    }
    return `ui ${step.surface} (${step.ui.length} steps${pointerSteps ? `, ${pointerSteps} cursor marks` : ""})`;
  }
  if ("launch" in step) {
    await call("DesktopAppRegistryRpc.launchApp", { id: step.launch });
    return `launch ${step.launch}`;
  }
  if ("window" in step) {
    if (step.window === "close-all") await call("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", reason: "capture" }).catch(() => null);
    const ids = await windowIds(call);
    for (const id of ids) await call("DesktopWindowRpc.performAction", { id: String(id), action: step.window === "close-all" ? "close" : "maximize" });
    return `${step.window} (${ids.length} windows)`;
  }
  if ("avatar" in step) {
    const { avatar: action, optional, wait, caption, ...rest } = step;
    // Spark speaking as itself: its line is marked like a `say` line (kind spark), so the edit captions it where it
    // is heard; a spoken line waits as long as its words take.
    if (action === "speak" && rest.text && recording) await call("StudioRpc.captureMark", { kind: "spark", label: String(rest.text).slice(0, 60), data: { text: rest.text, ...(caption ? { caption } : {}) } });
    const longest = action === "speak" ? Math.round((speechSeconds(rest.text ?? "") + 15) * 1000) : (rest.durationMs ?? 1500) + 10000;
    // wait: the step ends when the avatar has finished the action (a glide arrived, a gesture played)
    const r = await call("AiAgentRpc.controlAvatar", { action, ...rest, ...(wait ? { wait: true, timeoutMs: longest } : {}) });
    if (wait && r?.done === false) throw new Error(`avatar ${action} did not finish${r?.error ? `: ${r.error}` : ""}`);
    return `avatar ${action}`;
  }
  if ("say" in step) {
    if (recording) await call("StudioRpc.captureMark", { kind: "say", label: String(step.say).slice(0, 60), data: { text: step.say, ...(step.caption ? { caption: step.caption } : {}) } });
    // Waits until the line has been spoken (synthesis time varies from a fraction of a second to several), then
    // pauses `wait` seconds (default 0.6) so the next action does not tread on it.
    const r = await call("AiAgentRpc.controlAvatar", { action: "speak", text: step.say, ...(step.voice ? { voice: step.voice } : {}),
      wait: true, timeoutMs: Math.round((speechSeconds(step.say) + 15) * 1000) });
    if (r?.done === false) throw new Error(`Spark did not finish the line${r?.error ? `: ${r.error}` : ""} (is the avatar shown and a speech voice configured?)`);
    const pause = step.wait ?? 0.6;
    await sleep(pause * 1000);
    return `say (${r?.ms ? `${Math.round(r.ms / 100) / 10}s` : "spoken"} + ${pause}s): ${String(step.say).slice(0, 40)}`;
  }
  if ("rpc" in step) {
    // timeout: seconds for a slow call (listing screenshots open the app afresh); the session's default otherwise
    const r = await call(step.rpc, step.params ?? {}, step.timeout ? { timeoutMs: step.timeout * 1000 } : undefined);
    if (r?.ok === false) throw new Error(`${step.rpc}: ${r.error?.message ?? "failed"}`);
    return `rpc ${step.rpc}`;
  }
  throw new Error(`unknown step ${JSON.stringify(step).slice(0, 80)}`);
}

/**
 * Stops the recorder and waits for the finished take. captureStop answers with a job at once (finalizing a long
 * take outlasts the private-RPC deadline); its result is {take, asset}. Answers {ok, data: {take, asset}} or
 * {ok: false, error}.
 */
export async function stopTake(call, { sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now(), timeoutMs = 900000, intervalMs = 1500 } = {}) {
  const r = await call("StudioRpc.captureStop", {});
  if (r?.ok === false) return r;
  let job = r?.data;
  if (!job?.id || !job.status) return r; // an older Studio answered with the take itself
  const until = now() + timeoutMs;
  while (["queued", "running"].includes(job.status)) {
    if (now() > until) return { ok: false, error: { code: "STUDIO_JOB_TIMEOUT", message: `the take is still ${job.phase ?? job.status} after ${Math.round(timeoutMs / 1000)} s (job ${job.id})` } };
    await sleep(intervalMs);
    const s = await call("StudioRpc.renderStatus", { job: job.id });
    if (s?.ok === false) return s;
    job = s?.data ?? job;
  }
  return job.status === "done" ? { ok: true, data: job.result } : { ok: false, error: job.error ?? { message: `the stop ${job.status}` } };
}

/**
 * The `call` a shot list runs with: one session RPC with the right deadline (Studio's slow calls, a UI batch's own
 * timeout plus 5 s). A transport error rejects (the runner fails that step, stops the recorder and runs teardown);
 * it never ends the process.
 */
export function shotListCaller(direct, uid, studioTimeouts = {}) {
  return async (method, params = {}, { timeoutMs } = {}) => {
    const timeout = timeoutMs ?? (method.startsWith("StudioRpc.") ? studioTimeouts[method.slice(10)] : method === "UiControllerRpc.runBatch" ? (params.timeout ?? 30000) + 5000 : undefined);
    return direct(uid, method, params, timeout);
  };
}

/**
 * Waits while another take holds the recorder (one take at a time): it is recording, or its stop is still finishing.
 * Two shoots that overlap (a person's take still running while an agent starts its own, or the agent's take running
 * when the next one is due) then run one after the other instead of the second failing with CAPTURE_BUSY. Answers the
 * seconds waited; throws when the recorder is still busy after `timeoutMs`.
 */
export async function waitForRecorder(call, { sleep, now = () => Date.now(), timeoutMs = 900000, intervalMs = 1000, log = () => {} } = {}) {
  const started = now();
  let said = false;
  for (;;) {
    const r = await call("StudioRpc.captureStatus", {}).catch(() => null);
    const s = r?.data ?? {};
    const busy = ["starting", "recording", "finalizing"].includes(s.state) || ["queued", "running"].includes(s.stopJob?.status);
    if (!busy) return Math.round((now() - started) / 100) / 10;
    if (now() - started >= timeoutMs) throw new Error(`capture start: take '${s.take ?? s.stopJob?.take ?? "?"}' still holds the recorder after ${Math.round(timeoutMs / 1000)} s`);
    if (!said) { log(`    waiting for take '${s.take ?? s.stopJob?.take ?? "?"}' to finish (one take records at a time)`); said = true; }
    await sleep(intervalMs);
  }
}

/**
 * A transient failure (a page reconnecting after a restart, a dropped socket, a call that timed out on a busy
 * machine) is tried again in place, twice, before it fails the step: a take is not lost to one blip. A step that
 * waits (until, a cued line) or runs a beat is not repeated here (a cued line would be spoken twice; a beat retries
 * itself).
 */
export const TRANSIENT = /not connected|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|socket closed|ETIMEDOUT|timed out|temporarily unavailable/i;
async function runOnce(step, ctx, log) {
  const again = !("until" in step) && !("beat" in step) && !("say" in step) && !("mark" in step) && !("auth" in step);
  for (let i = 0; ; i++) {
    try { return await runStep(step, ctx); }
    catch (err) {
      if (!again || i >= 2 || !TRANSIENT.test(String(err?.message ?? err))) throw err;
      log(`    (transient: ${err.message}; trying the step again)`);
      await ctx.sleep(1000 * (i + 1));
    }
  }
}

/**
 * The Assistant's sub-agents an attempt started, closed when it failed, so the retake starts without them
 * (showcase s07 on default 2026-12-11: the first attempt heard half the line and started a helper to search the mail;
 * the retake's turn found it still running, waited on it and asked for the total). Only agents created since the
 * attempt began; earlier ones are the person's.
 */
export async function closeAttemptHelpers(call, since, log = () => {}) {
  let listed;
  try { listed = await call("AiAgentRpc.listSubAgents", { includeClosed: false }); } catch { return []; }
  const agents = Array.isArray(listed) ? listed : (listed?.agents ?? listed?.data?.agents ?? []);
  const ended = new Set(["stopped", "closed", "failed"]);
  const mine = agents.filter(a => a?.agentId && !ended.has(a.status) && (typeof a.createdAt === "number" ? a.createdAt : Date.parse(a.createdAt)) >= since);
  for (const a of mine) {
    try { await call("AiAgentRpc.controlSubAgent", { agentId: a.agentId, action: "close" }); log(`    closed sub-agent ${a.name ?? a.agentId} the failed attempt started`); }
    catch (err) { log(`    could not close sub-agent ${a.agentId}: ${err.message}`); }
  }
  return mine.map(a => a.agentId);
}

async function runSteps(steps, ctx, log) {
  for (const step of steps ?? []) {
    try {
      log(`    ${await runOnce(step, ctx, log)}`);
    } catch (err) {
      if (!step.optional) throw err;
      log(`    (optional step failed: ${err.message})`);
    }
  }
}

/**
 * @param {object} list validated shot list
 * @param {{call: Function, sleep?: Function, log?: Function, dry?: boolean, only?: string[], actor?: string, replace?: boolean}} o
 *   replace: reshoot takes that already exist (same asset id; retakes of a black take always replace)
 * @returns {Promise<{ok: boolean, takes: Array<{id, ok, attempts, asset?, duration?, warnings?, error?}>}>}
 */
export async function runShotList(list, { call, sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {}, dry = false, only = null, actor = "os-cfg", replace = false, waitEvent, fileExists, authDialogs, now = () => Date.now() }) {
  const takes = [];
  // until and auth steps; an auth step counts only prompts opened since the shot list began, each once
  const env = { log, waitEvent, fileExists, authDialogs, authState: { since: now() - 1000, seen: new Set() }, now };
  for (const take of list.takes) {
    if (only && !only.includes(take.id)) continue;
    const attempts = 1 + (dry ? 0 : Math.max(0, take.retries ?? 1));
    let result = { id: take.id, ok: false, attempts: 0 };
    for (let attempt = 1; attempt <= attempts; attempt++) {
      result.attempts = attempt;
      const attemptStart = now();
      log(`${take.id}${attempt > 1 ? ` (retake ${attempt - 1})` : ""}: ${take.label ?? ""}`);
      let recording = false;
      // remembered values ({{name}}) live for one attempt; a remember step in the steps only takes a surface new since setup
      env.vars = {};
      env.baseline = list.takes.some(t => ["setup", "steps", "teardown"].some(f => (t[f] ?? []).some(st => "remember" in st))) ? await surfaceBaseline(call) : null;
      try {
        await runSteps(take.setup, { call, sleep, recording, ...env }, log);
        if (env.baseline) env.baseline = await surfaceBaseline(call); // after setup: windows it closed or opened are not new
        if (!dry) {
          // take.waitForRecorder: seconds to wait for another take to finish first (default 900, 0: fail at once)
          if (take.waitForRecorder !== 0) await waitForRecorder(call, { sleep, now, log, timeoutMs: (take.waitForRecorder ?? 900) * 1000 });
          const r = await call("StudioRpc.captureStart", { project: list.project, id: take.id, ...(take.label ? { label: take.label } : {}),
            ...(take.audio ? { audio: take.audio } : {}), ...(take.pipeline ? { pipeline: take.pipeline } : {}), cursor: take.cursor ?? "hidden", fps: take.fps ?? 60, actor,
            ...(replace || attempt > 1 ? { replace: true } : {}) });
          if (r?.ok === false) throw new Error(`capture start: ${r.error?.message ?? "failed"}`);
          recording = true;
          await sleep((take.lead ?? 1) * 1000); // the encoder settles before anything happens
        }
        await runSteps(take.steps, { call, sleep, recording, cursorMarks: take.cursorMarks !== false, ...env }, log);
        if (recording) {
          await sleep((take.tail ?? 1) * 1000);
          const r = await stopTake(call, { sleep, now });
          recording = false;
          if (r?.ok === false) throw new Error(`capture stop: ${r.error?.message ?? "failed"}`);
          const q = r?.data?.take?.quality;
          result = { ...result, asset: r?.data?.asset?.id, duration: r?.data?.asset?.facts?.duration, warnings: r?.data?.take?.warnings ?? [] };
          if (q?.ok === false) { result.error = "the take is black"; log(`    black take${attempt < attempts ? ", retaking" : ""}`); continue; }
        }
        result.ok = true; delete result.error;
        break;
      } catch (err) {
        result.error = err.message;
        log(`    failed: ${err.message}`);
        if (recording) await stopTake(call, { sleep, now }).catch(() => null); // never leave a recorder running (or a take half added)
        if (!dry) await closeAttemptHelpers(call, attemptStart, log);
      } finally {
        // Teardown always runs (after each attempt, success or not): put back what the take changed.
        if (take.teardown?.length) {
          try { await runSteps(take.teardown.map(st => ({ ...st, optional: true })), { call, sleep, recording: false, ...env }, log); }
          catch (err) { log(`    teardown failed: ${err.message}`); }
        }
      }
    }
    takes.push(result);
  }
  return { ok: takes.every(t => t.ok), takes };
}
