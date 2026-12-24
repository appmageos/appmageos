// The link page (Studio UI spec §6.7, §6.9): the same PreviewEngine and the same PreviewChrome as Studio's preview
// pane. The video fills the page; the calm chrome (one auto-hiding toolbar, the scene strip, pins kept per link)
// holds every control. Keys: Space, the seek keys (SeekKeys.js), Home/End, F, L (loop scene), C (captions), G or
// Ctrl+G (go to a time). The address can carry a film time, #t=17:43.90: the page opens there, follows a changed
// hash, and writes each typed jump back to it (replaceState), so a copied link opens at that moment.
// Automation and the conformance check drive `window.studioPreview` (the engine) and `window.studioPreviewPage`
// (fullscreen, sound, picture, the chrome's pins and visibility, updates): the same calls the buttons make.
// The page follows its document by itself (PlanFollower: pushed over <link>/events, plan.json polled as the fallback):
// a newer revision is applied in place as soon as it compiled, playing or paused, keeping the playhead, play state
// and every unchanged file (decoded takes, pages, sound); a short toast names the scenes that changed. A newer edit
// that failed keeps the last good revision playing, with a small indicator that clears once a later one compiles.
// The following, the error dot, pausing while hidden and the remembered choices are PreviewHost's, shared with Studio.
import { PreviewEngine, unplayablePlan } from "./PreviewEngine.js";
import { PreviewChrome, hashTime, gotoKey } from "./PreviewChrome.js";
import { PreviewHost } from "./PreviewHost.js";
import { seekKey } from "./SeekKeys.js";

const $ = id => document.getElementById(id);

// No console on OS surfaces: warnings are kept for the page and for automation to read.
const notes = [];
const log = {
  debug() {}, info() {},
  warn(message, data) { notes.push({ level: "warn", message, data }); if (notes.length > 200) notes.shift(); $("sp-note").textContent = message; },
  error(message, data) { notes.push({ level: "error", message, data }); $("sp-note").textContent = message; },
};

async function main() {
  const base = new URL(".", location.href).href;
  const stage = $("sp-stage");
  let engine = null;
  let host = null;
  const setFullscreen = async on => {
    if (on && !document.fullscreenElement) await stage.requestFullscreen();
    else if (!on && document.fullscreenElement) await document.exitFullscreen();
    return Boolean(document.fullscreenElement);
  };
  const loopScene = on => {
    const t = engine.clock.time();
    const s = engine.scenes().find(x => t >= x.start && t < x.end);
    engine.setLoop(on && s ? { from: Math.max(engine.range.from, s.start), to: Math.min(engine.range.to, s.end) } : null);
    engine.emit();
  };
  const showKey = () => {
    const m = engine.manifest;
    chrome.setStatus({ key: `${m.plan.format.id} · ${engine.qualityNote() ?? engine.quality} · ${m.tier} · plan ${m.planKey.slice(0, 8)} · r${String(m.revision).slice(0, 8)}` });
    const approx = engine.state().approximated;
    chrome.el.key.title = approx.length ? `Approximated in the preview: ${approx.join(", ")}` : "";
  };
  const actions = {
    play: () => engine.play(), pause: () => engine.pause(),
    step: ({ frames }) => engine.step(frames),
    seek: ({ t }) => engine.seek(t),
    scene: ({ t }) => engine.seek(t),
    rate: ({ rate }) => { host.remember({ rate }); return engine.setRate(rate); },
    loop: ({ on }) => loopScene(on),
    tabPause: ({ on }) => host.setTabPause(on),
    guides: ({ on }) => { engine.setGuides({ redactions: on }); chrome.setStatus({ guides: on }); },
    quality: async ({ quality }) => { host.remember({ quality }); const r = await engine.setQuality(quality); showKey(); return r; },
    audio: ({ mode }) => { host.remember({ audio: mode }); return engine.setAudioMode(mode); },
    layers: input => engine.setLayers(input),
    fullscreen: ({ on }) => setFullscreen(on).catch(err => log.warn(`Fullscreen refused: ${err.message}`)),
  };
  // a typed jump is kept in the address, so the link (copied now) opens at that time
  const keepInAddress = (t, label) => history.replaceState(history.state, "", `#t=${label}`);
  const chrome = new PreviewChrome({ root: stage, key: new URL(base).pathname, act: (id, input = {}) => actions[id]?.(input), log, onGoto: keepInAddress });
  engine = new PreviewEngine({ container: chrome.view, baseUrl: base, log });
  // Files are kept by the engine's own store (MediaStore: IndexedDB, the same on plain http and https). A Service
  // Worker an earlier version registered for this link would keep a second copy: it is removed.
  let workers = null;
  try { workers = navigator.serviceWorker ?? null; } catch { /* a page in an origin of its own has none */ }
  if (workers?.getRegistrations) {
    workers.getRegistrations().then(list => list.filter(r => r.scope.startsWith(new URL("./", base).href)).forEach(r => r.unregister()))
      .catch(err => log.debug?.(`Service Worker not removed: ${err.message}`));
  }
  window.studioPreview = engine;
  window.studioPreviewNotes = notes;
  // nothing to play (no revision has compiled): the problem in plain words, looked at again until there is a plan
  for (;;) {
    const r = await fetch(new URL("plan.json", base), { cache: "no-cache" }).catch(() => null);
    const body = r ? await r.json().catch(() => null) : null;
    const problem = unplayablePlan(body, { status: r?.status ?? 0 });
    if (!problem) break;
    showProblem(problem);
    await new Promise(res => setTimeout(res, 5000));
  }
  $("sp-problem")?.remove();
  // the viewer's remembered picture from the start: a 1080p viewer's first preload is already 1080p
  const manifest = await engine.load({ quality: PreviewHost.rememberedQuality(new URL(base).pathname) });
  document.title = `${manifest.plan.title} — Studio preview`;
  chrome.attach(engine);
  showKey();
  document.addEventListener("fullscreenchange", () => {
    chrome.setStatus({ fullscreen: Boolean(document.fullscreenElement) });
    engine.fit(); // the ResizeObserver also refits; do it now so the first fullscreen frame is placed
  });
  // not-a-text-field: the preview is a page of its own without the client core; the first line leaves every field alone
  document.addEventListener("keydown", e => {
    if (e.target.closest?.("input, select, textarea")) return;
    if (gotoKey(e)) { e.preventDefault(); chrome.openGoto(); return; }
    const { from, to } = engine.range; // a newer revision may be longer or shorter
    const move = seekKey(e, { t: engine.clock.time(), from, to, scenes: engine.scenes() });
    if (move) { e.preventDefault(); chrome.reveal(); if ("step" in move) engine.step(move.step); else engine.seek(move.seek); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const keys = {
      " ": () => engine.toggle(), k: () => engine.pause(),
      c: () => engine.setLayers({ captions: engine.layers().captions === false }),
      Home: () => engine.seek(from), End: () => engine.seek(to),
      f: () => actions.fullscreen({ on: !document.fullscreenElement }), r: () => host?.check(), l: () => loopScene(!engine.loop),
    };
    const fn = keys[e.key];
    if (fn) { e.preventDefault(); chrome.reveal(); fn(); }
  });

  // a reload keeps the playhead (fullscreen cannot survive a reload: browsers require a gesture); else the address's
  // film time (#t=17:43.90, counted like the readout, from the range's start)
  const clampT = t => Math.min(engine.range.to, Math.max(engine.range.from, t));
  const startAt = Number(new URLSearchParams(location.search).get("t"));
  const linkAt = hashTime(location.hash);
  if (Number.isFinite(startAt) && startAt > 0) await engine.seek(clampT(startAt));
  else if (linkAt !== null) await engine.seek(clampT(engine.range.from + linkAt));
  addEventListener("hashchange", () => {
    const at = hashTime(location.hash);
    if (at !== null) { chrome.reveal(); engine.seek(clampT(engine.range.from + at)); }
  });
  const reloadHere = () => {
    const u = new URL(location.href);
    u.searchParams.set("t", engine.clock.time().toFixed(3));
    location.replace(u.href);
  };
  host = new PreviewHost({ engine, chrome, base, prefsKey: new URL(base).pathname, reload: reloadHere, onApplied: () => showKey(), log });
  host.start(actions); // follows the document; the viewer's quality, sound and speed from the last visit come back

  window.studioPreviewPage = {
    fullscreen: on => setFullscreen(on),
    audio: async mode => { await engine.setAudioMode(mode); return engine.audioMode; },
    quality: q => actions.quality({ quality: q }),
    // the chrome: autoHide false pins the toolbar; show/hide are momentary unless pinned
    autoHide: on => { chrome.pin("toolbar", !on); return chrome.state(); },
    pin: (panel, on) => chrome.pin(panel, on),
    showControls: () => chrome.reveal(),
    hideControls: () => chrome.hide(),
    chrome: () => chrome.state(),
    reload: reloadHere,
    apply: () => host.check(),
    updateReady: () => host.follower.state().waiting,
    follower: () => host.follower.state(),
    state: () => ({ fullscreen: Boolean(document.fullscreenElement), chrome: chrome.state(),
      view: (({ width, height }) => ({ width, height }))(chrome.view.getBoundingClientRect()) }),
  };
  let note = engine.qualityNote();
  engine.onChange(s => {
    if (s.qualityNote !== note) { note = s.qualityNote; showKey(); } // "1080p · preparing n of m" until every take is in
    if (s.overlayErrors.length) $("sp-note").textContent = `Overlay ${s.overlayErrors[0].clip}: ${s.overlayErrors[0].error}`;
  });
  engine.emit();
}

function showProblem({ title, lines }) {
  let box = $("sp-problem");
  if (!box) {
    box = document.createElement("section");
    box.id = "sp-problem"; box.setAttribute("role", "alert");
    box.style.cssText = "position:fixed;inset:0;display:grid;place-content:center;gap:10px;padding:32px;background:#111;color:#eee;font:16px/1.5 system-ui,sans-serif;text-align:start;z-index:10";
    document.body.appendChild(box);
  }
  box.replaceChildren(Object.assign(document.createElement("h1"), { textContent: title, style: "font-size:22px;margin:0" }),
    ...lines.map(l => Object.assign(document.createElement("p"), { textContent: l, style: "margin:0;max-width:72ch;white-space:pre-wrap" })));
}

main().catch(err => {
  log.error(`The preview could not load: ${err.message}`);
  showProblem({ title: "Can't show this revision", lines: [`The preview could not load: ${err.message}`] });
});
