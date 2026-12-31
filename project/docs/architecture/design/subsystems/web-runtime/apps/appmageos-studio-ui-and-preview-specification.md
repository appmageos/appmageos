---
title: AppMageOS Studio UI and Live Preview Specification
description: Product and UX specification for the Studio app — the live preview player (same plan, same overlay pages as the render), project modes, timeline, inspector, review, export, private share links and agent-first control — as a sub-spec of the Studio and Video Engine Specification.
guide: architecture
version: 0.2.0
last_updated: 2026-12-19
maturity: planned
status: proposed
---

# AppMageOS Studio UI and Live Preview Specification

**Status:** proposed, 2026-12-10. Nothing in this document is built unless it
says "exists" or "built". This is a sub-spec of the
[Studio and Video Engine Specification](appmageos-studio-and-video-engine-specification.md)
(the "engine spec"), and it expands that spec's §14 step 7, "Studio UI". The
engine spec stays the source of truth for the document format, the executors,
plugins, capture and AI. This document adds the app's screens, the
interactive preview executor (§6), and the small engine and RPC additions the
UI needs (§5, §7). Where this document bends an engine-spec decision, it says
so in §0.2.

It complies with:
- [Application Structure and Control](../app-spec.md) (title bar,
  risk classes §11.3, human-only controls);
- [Built-In App Development Guidelines](../built-in-app-development-guidelines.md);
- [UI Kit](../../../ui/ui-kit.md) (incl. the responsive patterns);
- [Speed budget and motion](../../../ui/speed-budget-and-motion.md);
- [Theme capabilities](../../../ui/theme-capabilities.md);
- [Accessibility](../../../ui/accessibility.md);
- [Agent capability catalogue](../../ai-abstraction/agent-capability-catalogue-and-full-coverage.md);
- [OSPortal URL resolution](../../../../specs/osportal-url-resolution.md).

## 0. Summary, decisions and alignment

### 0.0 The parity rule (2026-12-10)

**Everything by hand, everything by command, the same way.** A person can
do every Studio operation by hand with mouse, touch and keyboard: cut, trim,
reorder, edit captions, place marks, add and shape music, record and review
takes, redact, render, share. The Assistant and other agents do the same
operations through the same commands. Neither path is second-class:

1. No feature exists only as an agent capability. Every StudioRpc mutation
   and every engine helper has a manual control (the ledger in §4.10).
2. Every manual control is bound to a command or StudioRpc method
   (`bindCommand`/`data-command`), so the Assistant, `os-cfg ui` and UI
   batches see exactly what a person does.
3. Helpers that *generate* (auto-zoom, camera plan, cursor track, captions
   style, sound passes, narration) have a manual "run with these settings"
   control. Their output is ordinary clips, keys and effects that the person
   can then adjust by hand.
4. The person watches, adjusts and reverts the Assistant's work in the same
   UI they edit in, not in a log (§2.9).
5. Every phase's acceptance criteria test both paths: the manual
   interaction and the equivalent command, with the same resulting
   document state (§8).
6. The parity check enforces the rule. A test reads the catalogue's
   `sources` (`scripts/lib/agent-catalogue-sources.mjs`) and fails when:
   - a StudioRpc mutation has neither a bound control nor an entry in the
     dated gap ledger (`apps/studio/tests/parity-gaps.json`, each entry
     naming the phase that closes it);
   - a control in Studio's source has no command id.

   The ledger may only shrink.

Today the engine is mostly agent-only. About 30 StudioRpc mutations reach
people only through `os-cfg studio`. That is the main gap this spec closes,
and §4.10 shows when each one gets its manual control.

### 0.1 Decisions

1. **Live preview is the centrepiece and sign-off happens there.** The app
   plays the *compiled document*, not a finished MP4. Media comes from takes
   through proxies, and overlays are the same HTML pages the renderer
   snapshots, seeked with the same `__seek(t)`. Sound is the cached master mix
   when one exists for the current audio key. A final render runs only after
   a person signs off on the plan they watched (§6, §8 Phase 5).
2. **One tab per open project, five modes inside each, and a Home tab**
   (decided 2026-12-12, §1). The modes are **Story**, **Edit**,
   **Media**, **Review** and **Export**, a segmented switch on the row under
   the tab strip. **Home** is the tab shown when no project is open. Only the
   active tab runs a preview engine; every project command takes a tab scope
   that defaults to the active tab.
3. **Preview is a third executor, and conformance keeps it honest.** It uses
   the same compile, the same `snapLayers` and the same
   `OfflineRenderer.prepare()` as the render, so the plan, overlay HTML and
   content keys are byte-identical. It interprets the plan in the browser:
   media in `<video>`, overlays in sandboxed iframes, and ffmpeg-only effects
   as CSS/WebAudio equivalents driven by the *same JavaScript forms* the
   engine already keeps beside its ffmpeg expressions (`Motion.sampleAt`,
   `SpeedRamp.timeMap`, `Stage.projectPoint`, `AudioDesign.envelopeDb`,
   `Transitions.transitionMotion`). A conformance check compares preview
   frames with render frames (§6.6).
4. **Exact when cached.** When a scene's encoded part for the current content
   key is already in the scene cache, the preview can play that
   part, which shows exactly the render's pixels. Each scene is labelled
   **Exact** or **Live**, so the person always knows what they are judging.
5. **Agent-first.** Every user action is a `command()`/`state()` on the
   component that owns it, or an existing StudioRpc method. Domain work stays
   in `StudioRpc` (`os-cfg studio` maps to it 1:1). UI commands cover what
   lives only in a window: playback, selection, mode, the edit gestures that
   resolve UI context, and the person's own decisions. Agent edits arrive as
   attributed history entries or as **proposals** that a person accepts or
   rejects (§5.4). Helpers still only propose patches.
6. **Privacy is a gate, not advice.** Raw takes are *unreviewed* until a
   person clears them (§7.1). Share bundles and final renders refuse
   uncleared takes and open privacy findings. Share bundles burn redaction
   into their proxies, so raw pixels never leave the machine (§5.5, §9).
7. **Private share links go through the OSPortal path.** Nothing like this
   exists today (verified). Studio builds a sealed, redacted review bundle and
   uploads it to the person's portal account. The portal serves the same
   preview player module behind account sign-in or an expiring, revocable
   link. The portal URL comes only from `OSSupernet.getPortalUrl()` and is
   passed down (§5.5).
8. **Reuse shared chrome; build missing shared pieces once, in the shared
   shell.** These include `OsAppShellBase`, `AppTitlebar`,
   `AdaptiveLayout` patterns, the kit classes, `Notifier`,
   `runWithProgress`/`announce`, the dialogs, `this.transients.open` context
   menus, `registerHotkey`/`HotkeyManager` and `AppViewState`. The guidelines
   require a resizable split layout that no app shares yet. Studio needs it,
   so it is built as the shared `OsSplitHandle`/`ResizablePanelLayout` in
   `app-shell/`, not inside Studio (§3.2).

### 0.2 Alignment with the engine spec

| Engine spec | This UI spec | Bend? |
| --- | --- | --- |
| §0 D2, §10.1: one control path; commands map 1:1 to `os-cfg studio` | Domain operations stay StudioRpc methods, which `os-cfg studio` already maps 1:1. New domain operations are new StudioRpc methods (§5). UI commands are added only for window state, edit gestures and human decisions. | No. The code clarifies D2 (see drift 1). |
| §0 D5: one scene model, **two executors** (offline, live) | Adds an **interactive preview executor**. It produces no file and has no destination, shares the compiled plan with the offline executor, and is checked against it (§6.1). | **Yes, deliberately.** The live executor (GStreamer, real-time encode to destinations) is unbuilt. Using it for preview would add encode and WebRTC latency to every scrub, and it cannot run on a portal page when the machine is off. The preview executor's overlay host and evaluators are written so the live executor can reuse them later. |
| §0 D7, §10.4: the director lives in the Assistant | Studio has no LLM loop. "Ask the Assistant" entry points open the Assistant with context; they do not run a model inside Studio. | No |
| §0 D9, §7.1: no task, brief or review database; Projects owns them | Time-pinned comments are Projects task comments with a link anchor (§5.6). A sign-off is a document *history* entry, mirrored as a task comment. Take clearance is an asset fact, like its licence. | **Borderline, stated.** Sign-off and clearance live in the Studio Document because the render gate and the share gate must check them without a Projects task (standalone documents). Neither is a review database; each is one fact about this document's own content. Open question Q4. |
| §0 D10: agents edit a declarative document, never pixels | Every UI gesture becomes a JSON Patch on the same four layers. The preview never writes state. | No |
| §0 D13: small inspectable primitives; templates transparent | Edit gestures call one primitive, `StudioRpc.clipEdit`, which returns ops (and applies them only on request). Helpers (`cameraPlan`, `autoZoom`, …) with `apply: false` feed the proposal bar. The inspector shows a template's resolved params and plugin schema, and "Detach" turns a template clip into a composition asset the agent can edit. | No |
| §3.1: BrimLight timeline and previewer, rebuilt on our components | Ported: the mount/unmount diff (`ObjectAnimatorBase`), lane packing, ruler model, deterministic typewriter idea, close-gaps and ripple. Fixed: wall-clock animation, drift handling, preview/render divergence, missing in-points on trims (§6.3). | No |
| §3.2: HyperFrames "preview = render path" | Kept for timing (same snapped plan), overlays (same pages, same runtime, same WebKit engine) and audio (same cached mix). Kept for pixels where an Exact scene part exists. Approximated for ffmpeg-only media effects, with a fidelity table and a conformance gate (§6.5, §6.6). | **Partly**, explicitly bounded |
| §7.2: structure vs presentation (`timeline.json`) | Story mode edits structure; Edit mode edits presentation. No private UI model: lanes, markers and selection are derived views or window state. | No |
| §7.2: "once tuned, the presentation is kept" | A scene-script generator (`build-cut`) replaces the whole presentation (drift 2). The UI shows such documents as generator-owned, and edits become proposals for the generator's sources (§2.8). | Reports drift |
| §8.1 offline executor | Unchanged. Adds a sign-off gate for final renders, and new jobs for preview preparation, the audio-only exact mix, the privacy scan and the share bundle. All are async and cancellable. | No |
| §10.3 QA gates | The privacy gate becomes real: local OCR scan plus event-log findings, then a person resolves them (§9). | No |

### 0.3 Places where the code has drifted from the engine spec

1. **Control path naming.** §10.1 lists `library.list`, `preview.frames`,
   `qa.run`, `demo.run` and `generate.*`. What shipped is StudioRpc
   (`libraryList`, `renderFrames`, `review`, `capture*`, `generateNarration`,
   …), which `os-cfg studio` maps to, plus six app commands
   (`studio.library.refresh`, `studio.project.select`, `studio.render.start`,
   `studio.render.play`, `studio.cache.stats`, `studio.cache.clear`) and the
   `studio.state` reader. `preview.frames` does not exist: `renderFrames`
   reads frames of a *finished* render only. The catalogue holds 41
   `rpc:StudioRpc.*` entries.
2. **Tuned presentation kept (§7.2).** A scene-script generator (`build-cut`) rebuilds
   `presentation` from the scene scripts every time
   (its rule is "the cut replaces the whole
   presentation"), so any hand tuning in the document is lost.
3. **Documents in Projects (§7.1).** Documents live in the standalone
   library `~/Videos/Studio/*.amstudio`. `document.links.projectRef` is
   optional, and nothing creates or reads a Projects task yet.
4. **Structure excerpt (§7.2).** The spec shows `visual.fromEvent/toEvent`,
   `emphasis` and `products`. The schema (`engine/schemas.js`) has
   `visual {asset, from, to}`, and event anchoring is done on clips instead
   (`in`/`out` as `{mark, offset}`, `after`/`with`/`until`).
5. **Privacy QA gate (§10.3).** Not implemented. `StudioRpc.review` measures
   black or frozen picture, silence, overlay overlap and narration gaps, but
   finds nothing about private data.
6. **Progress table (§14.1).** It says steps 2, 5 and 6 are not started, but
   capture (take start/stop/index, the shot runner, recording prep),
   templates, polish passes and sound design exist. The app guide
   `studio/docs/index.md` (last updated 2026-12-03) still lists "Screen and
   webcam capture" under "Not yet".
7. **The app's "Preview" button** (`OsStudioApp`) queues a 540p *draft
   render*. It is not a preview.
8. **§6.4 60 fps final footage.** Scripted videos so far record and render at
   30 fps (`fps: 30` in their configuration).
9. **Shared split layout.** The built-in guidelines require a shared
   `ResizablePanelLayout`/`OsSplitHandle`. None exists: Files, Mail,
   Contacts and Calendar each have their own.

## 1. Tabs: one project per tab

Studio is tabbed like Office: one tab per open project, the five modes inside
each project tab, and a **Home** tab when no project is open. This replaces
the earlier recommendation of one project per window. Compare in Review
(§2.5) stays for comparing revisions and renders.

- **Tabs** are `OsAppShellBase` tabs (`tabsEnabled: true`, as in Office):
  - **New** (`Ctrl+T`, +) opens a Home tab. Opening a project from Home turns
    that Home tab into the project's tab, as Office reuses its picker tab.
  - **Close** (`Ctrl+W`, ×). Closing the last tab leaves a Home tab.
  - **Reorder** by drag, and **pin** from the tab's context menu.
  - Each tab is named after its project and remembers its own mode,
    selection, playhead, loop, rate and timeline zoom. Viewer preferences
    stay per document (`PreviewHost`).
- **Title bar and mode switch.** In a tabbed app the tab strip is the title
  bar (the title-bar specs are for single-window apps). The mode switch
  goes on a second row under it, at the start, and the project's status goes
  at the end: the render queue, then later the agent activity and proposals
  badge and **Share**. The guidelines allow a second row only for controls
  intrinsic to the work; the mode is that, as the address bar is for the
  Browser. Home has no second row. Below 600 px the switch becomes a menu on
  its current mode, and the status shrinks to its badge.
- **Agent targeting.** Every command and state that acts on a project
  (`studio.state`, `studio.mode.*`, `studio.preview.*`, `studio.timeline.*`,
  render, cache, share, and every later one) takes an optional `tab`: a tab
  id or a project id.
  - Without `tab`, it acts on the active tab.
  - It fails with `AMBIGUOUS_TARGET`, listing the open project tabs, only
    when it names nothing and no project tab is active (Home is in front)
    while project tabs are open. With no project open it fails with
    `NO_DOCUMENT`.
  - Preview and timeline commands need the live engine, so naming a
    background tab first brings it to the front. Document commands (render,
    cache, share, the state readers) act on a background tab where it is.
  - Results carry `tab` and `project`. `studio.state` lists the open tabs.
  - Each command is registered once, on the root, with a `tab` input, as the
    Browser does. Registering one per tab would make the UI Controller answer
    every untargeted call with `AMBIGUOUS_TARGET` (app spec §4).
- **Memory.** Only the active tab runs a live preview engine: decoders, the
  overlay iframes, the audio graph and the plan follower. A tab that goes to
  the background:
  1. keeps its playhead, play state, loop and rate;
  2. keeps a poster frame (the picture on screen, drawn to a canvas);
  3. destroys its engine.

  Its document state (summary, checks, renders, jobs) stays. When it comes
  back, the poster shows at once, so the frame is never blank (§6.10). The
  engine then reopens on the current plan at the kept time, and plays again
  only if it was playing. So N tabs cost one engine plus N small documents.
  This keeps tabs affordable on the test laptop (~7 GB) and the VM, inside the
  700 MB web-process budget (§8 Phase 1). `studio.preview.state` of a
  background tab says `suspended: true` with the kept time.
- **Launch policy.** `shared` with `contextKey: "project"`. Opening a project
  (the launcher, Files, the Assistant, `studio.project.select`) goes to the
  Studio window. If the project's tab is already open, it is focused.
  Otherwise the project opens in the active Home tab, or in a new tab. New
  Window (`startupIntent: "new"`) still gives a second window for
  side-by-side work.
- **Session restore.** The window remembers its tabs (project, mode, pinned)
  and which one is active, and restores them when it is next opened. A
  project that no longer exists is dropped. Only the active tab's preview
  reopens, and then only if it was open; restoring never starts playback.

## 2. Information architecture and screens

Size classes come from `AdaptiveLayout`: phone < 600 px, tablet 600–899 px,
desktop ≥ 900 px. The time axis of the timeline stays left-to-right in RTL
locales, as in other editors; all other chrome mirrors.

### 2.1 Home (no project open)

Wide:
```
┌──────────────────────────────────────────────────────────────────────────────────┐
│ [≡] [⌄] [+] [⌂ Home][Showcase][Files demo]      ··drag··                  [—][□][×]│
├──────────────────────────────────────────────────────────────────────────────────┤
│  [+ New video]  [● Record a take]  [⇪ Import media]  [✦ Ask the Assistant…]        │
│                                                                                  │
│  Recent                                                                          │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐ ┌──────────────┐              │
│  │ ▶ thumbnail  │ │ ▶ thumbnail  │ │ ▶ thumbnail  │ │ ▶ thumbnail  │              │
│  │ Showcase     │ │ Files demo   │ │ Pipeline test│ │ Release 0.3  │              │
│  │ 52 scenes ·  │ │ 0:42 · 3 fmt │ │ draft ✓      │ │ needs review │              │
│  │ 3 to review  │ │ signed off   │ │              │ │ 2 findings   │              │
│  └──────────────┘ └──────────────┘ └──────────────┘ └──────────────┘              │
│  All videos (list: title · kind · length · status · updated)                      │
└──────────────────────────────────────────────────────────────────────────────────┘
```
Narrow (phone): the action row becomes one primary button ("New video") plus
⋯, and the cards become an `.os-list-row` list with a thumbnail, title and
status line.

**First run / empty state** (`emptyState` pattern: icon, title, first step):
"Make your first video". There are three first steps:
- **Record a take**: opens Media › Takes with the capture panel.
- **Import media**: the shared resource picker, then a licence choice, then
  `assetsImport`.
- **Ask the Assistant**: opens the Assistant with "Make a short video about…"
  pre-filled, and nothing is sent until the person sends it.

A line under the steps says where documents live (`~/Videos/Studio`) and
that agents use `os-cfg studio`. No command line is shown as the primary path
any more; today's empty state does that.

### 2.2 Edit (the default mode once a project is open)

Wide (desktop ≥ 1200 px):
```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ [≡] [⌄] [+] [⌂ Home][Showcase][Files demo]           ··drag··                    [—][□][×]│
│ [Story|Edit|Media|Review|Export]   [⌕ Find in project]          [✦2] [⟳ 41%] [Share]     │
├────────────────────────────────────────────────────────────────────────────────────────┤
│ ┌ Bin ────────┐ ┌ Preview ────────────────────────────────────────┐ ┌ Inspector ─────────┐ │
│ │ Scenes      │ │                                                  │ │ Clip s04/take       │ │
│ │ ▸ 00 Intro  │ │            16:9 frame (safe-area guides)         │ │ Source  in 41.20 s  │ │
│ │ ▾ 01 Just as│ │                                                  │ │ Placement at/after  │ │
│ │   s04  Live │ │                                                  │ │ ▸ Fit / focus       │ │
│ │   s04b Exact│ │                                                  │ │ ▸ Camera  (4 keys)  │ │
│ │   b1   Live │ │                                                  │ │ ▸ Effects  redact,  │ │
│ │ Assets      │ │  ⚠ approximated: stage tilt, grade               │ │          grade      │ │
│ │ Takes ●3    │ ├──────────────────────────────────────────────────┤ │ ▸ Stage             │ │
│ │ Music       │ │ |◀ ◀◀ ▶ ▶▶ ▶|  01:12.40 / 09:03.00  1× ⟲ [wide▾] ⛶│ │ ▸ Audio  vol 0      │ │
│ └─────────────┘ └──────────────────────────────────────────────────┘ └─────────────────────┘ │
│ ┌ Timeline ─────────────────────────────────────────────────────────────────────────────┐ │
│ │ ruler  |00:00   |00:30   |01:00 ▼playhead  |01:30   ◆marker   scene bands ▔▔▔▔▔        │ │
│ │ V  Video     [take s04 ──────────][take s04b ────]⟋[b1 ───────────]                    │ │
│ │ O  Overlays     [lower-third]   [chapter]      [feature-reel ───]                     │ │
│ │ ✦  Spark                         [spark ────]                                          │ │
│ │ C  Captions  ▏cue▕▏cue▕ ▏cue▕   (compiled, read-only)                                  │ │
│ │ N  Narration [vo-a ~~~~][vo-b ~~~~~~]                                                  │ │
│ │ M  Music     [bed ≈≈≈≈≈≈≈≈≈≈≈≈≈≈ duck ▁▁▁ ≈≈≈≈≈≈≈≈≈≈]                                    │ │
│ │ S  SFX         ·click   ·whoosh   ·click                                               │ │
│ │ [snap ✓] [zoom −  + fit]         proposal from Assistant: trim b1 −0.8 s [Accept][Reject]│ │
│ └────────────────────────────────────────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

Narrow (phone < 600 px, and tablets in portrait). The aim is review and small
fixes, not full editing:
```
┌──────────────────────────────┐
│ [≡] [Showcase ▾]       [⋯][×]│
│ [Edit ⏷]          [⟳ 41%]    │
├──────────────────────────────┤
│        preview (16:9)        │
│ ▶  01:12 / 09:03   ⛶   [wide]│
├──────────────────────────────┤
│ Scenes  s04 · s04b · b1 · …  │  ← horizontal scene strip (Exact/Live badges)
├──────────────────────────────┤
│ V ▕take s04▕take s04b▕b1▕    │  ← compact timeline: 3 lanes, others behind "Lanes ▾"
│ N ▕vo-a▕ vo-b ▕              │
│ M ▕bed ≈≈≈≈≈≈≈≈≈≈▕           │
├──────────────────────────────┤
│ [Comment at 01:12] [Inspect] │  ← inspector opens as a bottom sheet
└──────────────────────────────┘
```
Tablet (600–899 px): the bin collapses into the sidebar drawer
(`data-os-adaptive="sidebar"`), the inspector becomes an `aside` drawer, and
the timeline keeps every lane.

### 2.3 Story

This mode is for structure: chapters, scenes, beats, narration and caption
wording.

```
┌ Outline ─────────────┐ ┌ Beat s04-b2 ───────────────────────────────────┐ ┌ Preview (mini) ┐
│ ▾ Chapter 1 Just ask │ │ Narration                                     │ │   ▶ beat only   │
│   s04 Make it yours  │ │ ┌───────────────────────────────────────────┐ │ │                 │
│    · b1 open         │ │ │ Ask for a dark desktop and it just…       │ │ │                 │
│    · b2 result   ◀── │ │ └───────────────────────────────────────────┘ │ ├─────────────────┤
│   s04b Just say it   │ │ Voice Charon · style calm   [Re-narrate ⟳]  │ │ Claims          │
│ ▸ Chapter 2 …        │ │ Caption text (if different)  [           ] │ │ 1 sourced ✓     │
│                      │ │ On-screen text  [                         ] │ │ Words 18 · 5.2 s│
│ [+ Scene] [+ Beat]   │ │ Notes / intent   [                        ] │ │ 3.5 words/s ✓   │
└──────────────────────┘ └──────────────────────────────────────────────┘ └─────────────────┘
```
- Edits patch `structure.json`. **Re-narrate** calls `generateNarration`,
  which is paid TTS through the central AI service, so it carries that RPC's
  risk and shows its cost line.
- Captions are edited as wording only (`params.text`/`caption` on the
  narration clip or say line). Timing comes from the measured words.
- Narrow: the outline is the list pane and the beat is the detail pane
  (`data-os-adaptive="list"/"detail"`).
- **Empty structure** (a scripted video keeps its story in scene scripts): Story
  shows the timeline scenes (`presentation.scenes`) as the outline,
  read-only, with "This video's story is kept outside Studio (generator:
  build-cut)" (§2.8).

### 2.4 Media

This mode covers takes, raw-take review and clearance, assets, music and
licences.

```
┌ Library ───────────┐ ┌ Take s04 (raw, unreviewed ●) ─────────────────────────────────┐
│ Takes          ●3  │ │                  take player (proxy, no effects)               │
│ Narration     24   │ │  marks:  wake-1 ▏ said-1 ▏ done ▏  human: approve ▏           │
│ Music & sound  6   │ │ ┌ event strip: ui.action · notify ⚠ · window · assistant ┐  │
│ Images         2   │ │ └────────────────────────────────────────────────────────┘  │
│ Compositions   9   │ │ Privacy findings (2)                                          │
│ Licences  ✓        │ │  01:03 notification "+44 7…"  [Redact here] [Cut] [Not private]│
│                    │ │  02:10 OCR: e-mail address   [Redact here] [Cut] [Not private]│
│ [● Record take]    │ │ Facts 1920×1080 · 30 fps · 3:12 · mic ✓ · quality ok           │
│ [⇪ Import]         │ │ Provenance: shot list s04 · laptop · 2026-12-09  [Why?]          │
└────────────────────┘ │ [Clear for use]  (human-only)        [Place on timeline ▸]     │
                       └────────────────────────────────────────────────────────────────┘
```
- "Clear for use" records the person's decision (§7.1). The Assistant can
  list findings and propose redactions; it cannot clear a take.
- **Record take** shows capture status (`captureStatus`) and starts or stops
  a take or a shot list. It is the same `captureStart`/`captureStop` that
  `os-cfg studio capture` uses.
- **Licences** lists every asset by licence id and attribution, flags missing
  ones, and blocks export when one is missing (the existing lint).
- Narrow: library list, then asset detail.

### 2.5 Review

This mode covers comments pinned to time, approvals and version compare.

```
┌ Player (same preview) ──────────────────────────────┐ ┌ Comments (task "Showcase cut") ┐
│                                                      │ │ ● 00:41 Priya: hold longer here │
│  ▶ ───────◆────◆──────◆───────── comment pins        │ │ ● 01:12 Priya: styles too fast  │
│                                                      │ │   ↳ Assistant: proposal #7 ▸    │
├──────────────────────────────────────────────────────┤ │ ○ 03:05 resolved                │
│ Compare: [r212 ▾] vs [r219 ▾]  [Side by side|Swap|Wipe]│ │ [Comment at 01:12…]   C        │
├──────────────────────────────────────────────────────┤ ├─────────────────────────────────┤
│ Sign-off  wide · plan 9f2c… · r219                    │ │ Gates: privacy ✓ licences ✓     │
│ Conformance ✓ (24/24 frames)  Exact scenes 31/52      │ │ lint ✓ uncleared takes 0        │
│ [Sign off this cut]  (human-only)                     │ │                                 │
└──────────────────────────────────────────────────────┘ └─────────────────────────────────┘
```
- Comments are Projects task comments (§5.6). A comment typed at the
  playhead stores the time and revision.
- Sign-off binds the person, the format, the revision and the plan key.
  Any later change to the plan voids it visibly ("Changed since sign-off:
  clip b1 trimmed by Assistant").
- No linked task: comments are disabled with "Link a Projects task to keep
  review comments" (`StudioRpc.projectPatch` on `document.links.taskRef`).
  Sign-off still works.

### 2.6 Export

This mode covers formats, the render queue, privacy gates, sharing and
delivery.

```
┌ Formats ──────────────┐ ┌ Gates ─────────────────────┐ ┌ Render queue ───────────────────┐
│ ☑ wide 1920×1080      │ │ ✓ signed off (r219, wide)  │ │ final wide   Encoding  ████░ 64% │
│ ☐ vertical 1080×1920  │ │ ✓ privacy: 0 open findings │ │   scenes 12 new · 40 reused       │
│ ☐ square 1080×1080    │ │ ✓ takes cleared 11/11      │ │   [Cancel]                        │
│ Encode: final ▾       │ │ ✓ licences                 │ │ draft vertical  Failed ⚠          │
│ Captions: burn-in+SRT │ │ ✓ lint                     │ │   overlay "feature-reel" threw:   │
│ [Render final]        │ │ ⚠ conformance: 2 scenes    │ │   ReferenceError … [Open clip]    │
│ [Render draft]        │ │   approximated, unchecked  │ │   [Retry] [Copy details]          │
└───────────────────────┘ └────────────────────────────┘ ├──────────────────────────────────┤
┌ Share for review ─────────────────────────────────┐   │ Finished: wide · 9:03 · 2 min ago │
│ Who: [My account ▾]  Expires: [7 days ▾]          │   │ [Play] [Show in Files] [Open in   │
│ Contents: redacted 540p bundle · 212 MB           │   │  Media] [Review frames]           │
│ [Create link] (asks first)  Active links (1) [Revoke]│ └──────────────────────────────────┘
└───────────────────────────────────────────────────┘
```
Publishing to YouTube and similar services stays engine spec step 9. Delivery
here covers local files, "Show in Files", "Open in Media" and the share
link.

### 2.7 Fullscreen and the share viewer

Fullscreen (`F`, or ⛶) shows only the frame and an auto-hiding transport.
Reduced motion keeps it shown. `Esc` returns. The share viewer on the portal
uses the same player module, adds comment pins if the viewer is signed in,
and adds a "Preview — not for distribution" corner mark:

```
┌──────────────────────────────────────────────────────────────┐
│                      frame (letterboxed)                     │
│                                         Preview · expires 7d │
│ ▶ ──────────◆──────◆──────── 01:12 / 09:03  1×  CC  ⛶        │
└──────────────────────────────────────────────────────────────┘
```

### 2.8 Generator-owned documents (scripted videos)

A document can be owned by a generator, such as a scene-script `build-cut`,
which rebuilds `presentation` from scene scripts. It carries
`document.style.generator` (an existing passthrough field, so no schema
change is needed), for example
`{ "id": "build-cut", "source": "<folder of scene scripts>" }`. Edit
mode then shows the banner: "This timeline is rebuilt from its scene
scripts. Your changes here become proposals for those scripts." The
timeline is editable for trying things out, but saving creates a proposal
(§5.4) whose note lists the edits in scene-script terms (clip ids without
the scene prefix, `finish` passes). An agent ports it to the scripts, then
`build-cut` rebuilds, and the preview shows the result. This keeps §7.2
honest until clips can be marked as tuned (open question Q3).

### 2.9 Watching, adjusting and reverting what the Assistant did

The Assistant works in the same document, through the same commands, in
front of the person. There is no separate "AI view".

```
┌ mode row …………………………………………… [✦ Assistant · 3 changes ▾] [⟳ 41%] [Share] ┐
├────────────────────────────────────────────────────────────────────────────┤
│ Preview: playhead follows the Assistant's current edit when "Follow" is on │
├────────────────────────────────────────────────────────────────────────────┤
│ Timeline   [take s04 ────]┊[b1 ───╳──]  ← outlined clip, badge "✦ trimmed −0.8 s"│
├────────────────────────────────────────────────────────────────────────────┤
│ Activity (popover from the ✦ badge, or Review › History)                   │
│  ✦ 14:02 Assistant  trimmed b1 out −0.8 s        [Show] [Adjust] [Revert]  │
│  ✦ 14:02 Assistant  camera keys on s04 (4)       [Show] [Adjust] [Revert]  │
│  ✦ 14:01 Assistant  proposal #7: music duck −12 dB  [Preview] [Accept] [Reject] │
│  ● 13:58 You        moved lower-third +0.4 s     [Show]        [Revert]    │
│  [Follow the Assistant ✓]  [Agent edits: propose ▾]                         │
└────────────────────────────────────────────────────────────────────────────┘
```

- **Watch.**
  - While the Assistant works, the ✦ badge on the mode row counts its
    changes this session.
  - With **Follow** on, the preview seeks to each change and the timeline
    scrolls to it. Reduced motion makes this a jump, and it is off by
    default when the person is editing.
  - Changed objects keep a small ✦ badge until the person has looked at them
    (selected or played across them).
- **Adjust.** **Adjust** selects the changed object and opens the inspector
  on the field the Assistant changed. The person then edits by hand as with
  any clip. That edit is a new history entry attributed to the person.
- **Revert.**
  - **Revert** runs `projectRevert` of that entry.
  - A conflict ("you moved it since") is shown with the later entries and
    the choice to revert those too.
  - `Ctrl+Z` never reverts the Assistant's entries silently (§5.4).
- **Proposals.** **Preview** plays the plan with the proposal applied,
  nothing written, with a "Previewing proposal #7" banner and an A/B toggle.
  **Accept** and **Reject** are on the same row.
- **The same, by command.** The Assistant uses `studio.proposals.state` and
  `projectHistory` to see the person's edits, and `projectRevert` to undo
  its own entries when asked. Both see the same list.

## 3. Component tree

### 3.1 Package layout (app spec §1)

```text
apps/studio/
  app.json                         + "contextKey": "project", docs unchanged
  src/client/
    studio-layout.js               unchanged: mounts OsStudioApp
    studio-schemas.js              command input schemas (pure data, tested)
    components/
      OsStudioApp.js               root: OsAppShellBase tabs, mode row, commands (with the tab scope), launch, events
      home/StudioHome.js           library, recent, empty state, create
      story/StoryView.js           outline (list) + beat editor (detail)
      edit/EditView.js             composes bin, PreviewPlayer, TimelineView, InspectorPanel via the shared split layout
      edit/SceneBin.js             scenes (Exact/Live), assets quick list
      preview/PreviewPlayer.js     component: frame, transport, guides, fullscreen, format, fidelity badges
      timeline/TimelineView.js     ruler, lanes, clips, playhead, markers, selection, snapping
      inspector/InspectorPanel.js  routes to the section for the selection
      inspector/ClipSection.js     placement, source in/out, anchors, fit/focus, audio
      inspector/EffectStack.js     schema-driven editor from StudioRpc.pluginsDescribe
      inspector/KeyframeTrack.js   motion and camera keys (sampleAt curve preview)
      inspector/RedactionEditor.js regions drawn on the preview frame (source space)
      inspector/SceneSection.js    scene title, shared flag, music mute/duck
      media/MediaView.js           library (list) + asset detail
      media/TakeReview.js          raw take player, marks, event strip, findings, clearance
      media/CapturePanel.js        capture status, start/stop, shot list run
      review/ReviewView.js         player + comments + compare + sign-off
      review/CompareView.js        two plans/renders: side-by-side, swap, wipe
      export/ExportView.js         formats, gates, delivery
      export/RenderQueue.js        jobs, progress, failures, retry
      export/ShareDialog.js        audience, expiry, bundle size, active links
      collab/ProposalBar.js        agent activity, proposals, accept/reject, attribution
      dialogs/                     new-video and link-task dialogs
    tabs/StudioTabs.js             tab model: open/focus, Home, close, reorder, pin, target resolution, session restore (no DOM)
    tabs/ProjectTab.js             one project tab: its document state, mode panels, preview engine and its suspend/resume
    preview/                       non-visual, framework-free modules (also served to the portal viewer)
      PreviewEngine.js             plan → frame state per t; owns clock, pools, hosts
      PreviewClock.js              master clock (§6.3)
      MediaPool.js                 <video> pool, preload window, drift correction
      OverlayHost.js               sandboxed iframes at format size, __seek bridge, mount/unmount diff
      EffectStage.js               CSS/SVG equivalents (camera, stage, redact, transitions, grade)
      AudioGraph.js                exact mix element, or WebAudio approximation with envelopes
      evaluators.js                re-exports of the engine's pure JS forms (Motion, SpeedRamp, Stage, AudioDesign, Transitions)
  src/server/
    rpc/StudioRpc.js               + methods in §5.2
    services/StudioService.js      + preview, proposals, sign-off, privacy, share (split into StudioPreview.js,
                                     StudioProposals.js, StudioPrivacy.js, StudioShare.js — the existing
                                     StudioPolish/StudioSound/StudioStage pattern)
    http/PreviewRoute.js           scoped preview file route (§5.3)
  docs/                            app guides (§11)
  tests/
```

`src/client/preview/` is a justified sub-feature folder (app spec §1). It
has no OS imports, takes injected URLs and a logger, and is reused by the
portal viewer and the conformance harness. The engine's pure modules
(`render/Motion.js`, `render/SpeedRamp.js`, `render/Stage.js`,
`render/AudioDesign.js`, `engine/Transitions.js`) are imported, not copied:
their pure functions move behind an explicit `browser` export in Studio's
`package.json` (app spec §3, "package.json exports are authoritative"). One
file per curve keeps the JS and ffmpeg forms side by side.

### 3.2 Shared components reused, and one built

| Need | Shared piece (exists unless noted) | Where |
| --- | --- | --- |
| App chrome, menu, tabs (new, close, reorder, pin), window, size class | `OsAppShellBase` (`tabsEnabled: true`, no `titlebar:` spec: the tabs are the bar) | `system-ui-server/src/client/components/app-shell/OsAppShellBase.js` |
| Mode row (switch, search, status) | Studio's own second row with kit classes; the switch follows the title bar's segmented control (radiogroup, arrow keys) | §1 |
| Drawer, list/detail, aside, toolbar overflow | `AdaptiveLayout` roles (`sidebar`, `list`, `detail`, `aside`, `splitter`, `secondary`) | `app-shell/AdaptiveLayout.js` |
| Sidebars, rows, toolbar, buttons, fields, cards, empty states | `.os-sidebar*`, `.os-list-row`, `.os-toolbar`, `.os-button*`, `.os-icon-btn`, `.os-field`, `.os-card`, `.os-empty*` | `framework-base.css`, `themes.css` |
| Context menus (clip, lane, marker) | `this.transients.open({component: "context_menu", …})` | `transient/TransientSurfaceClient.js` |
| Confirm, destructive and choice dialogs | `confirmDialog`, `destructiveDialog`, `choiceDialog` | `DesktopComponentBase.js` |
| Toasts, progress, announcements | `appClient.notifier` (`toast`, `showProgress`), `runWithProgress`, `announce` | `core/Notifier.js`, `core/ProgressAction.js` |
| Keyboard | `this.registerHotkey(name, combo, description, cb)` over `HotkeyManager` | `core/ComponentBase.js`, `core/HotkeyManager.js` |
| Remembered layout, zoom, lanes | `static rememberedState` + `AppViewState` | `app-shell/AppViewState.js` |
| Command binding, accessible names | `bindCommand`, `this.button({commandId})`, `AccessibleNames` | `core/ComponentCapabilities.js`, `core/AccessibleNames.js` |
| Import file picker | shared `resource_picker` | app spec §11 |
| Search in launcher and Assistant `find` | `StudioSearchProvider` (exists; add scenes and takes with `ref`) | `system-ui-server/src/server/search/providers/StudioSearchProvider.js` |
| **Resizable panels** | **missing.** Build `OsSplitHandle` + `ResizablePanelLayout` in `app-shell/`, as the guidelines specify (keyboard, ARIA separator, persistence, presets, collapse to drawers) | new shared, not Studio-owned |

Media's `MediaPlaybackBar`/`MediaPlaybackController` are Media-private. Studio
does not import them; its transport follows their look and keys. If a second
app needs a frame-accurate transport, extract it to the SDK then.

## 4. Command and state surface

Rules:
- Every control is bound with `bindCommand`/`this.button({commandId})`.
- IDs are stable; i18n changes only labels.
- Risk classes follow app spec §11.3. `everyday: true` is used only on
  reversible window-state changes. A person's own decisions are
  `humanOnly: true`.
- Document mutations go to StudioRpc with `ifRevision` and an `actor` that
  names the window (`studio-app:<windowInstanceId>`) or the agent.
- Existing IDs are kept: `studio.state`, `studio.library.refresh`,
  `studio.project.select`, `studio.render.start`, `studio.render.play`,
  `studio.cache.stats`, `studio.cache.clear`.
- Every command and state about a project takes the optional `tab` scope of
  §1 (tab id or project id; default the active tab) and returns `tab` and
  `project`. The tables below leave it out.
- Tab selection, new tab, pin and close-others are the shell's `app.tab.*`
  commands; Studio adds only what is about projects.

### 4.1 OsStudioApp (root)

| ID | Kind | Risk | Input → effect | Verify |
| --- | --- | --- | --- | --- |
| `studio.state` | state | — | Existing reader, extended: `tabs` (id, project, title, mode, pinned, active, suspended), `mode`, `project`, `revision`, `planKey`, `generator`, `stale`, `proposals`, `activeJobs`, `gates` summary | — |
| `studio.library.refresh` | command | local-write | existing | `libraryList` count |
| `studio.project.select` | command | local-write, everyday | existing; opens the project in a tab: focuses its tab when open, else the active Home tab or a new tab (§1) | active tab's project + loaded |
| `studio.project.create` | command | local-write | `{id?, title, kind, formats, locale?}` → `StudioRpc.projectCreate`, then open | `projectState` |
| `studio.project.rename` | command | local-write | `{project, title}` → `projectPatch` of `/document/title` | library title |
| `studio.project.duplicate` | command | local-write | `{project, title?}` → `StudioRpc.projectDuplicate`: a job; media copied, renders and history not | job, then library |
| `studio.project.delete` | command | destructive | `{project}` → `StudioRpc.projectDelete`: to the Trash; refused while a job of it runs | gone from the library, tab closed |
| `studio.render.anyway` | command | local-write | `{job, reason?}` → `StudioRpc.renderStart` with `qaOverride`, for a final render the checks refused; same format and quality; logged | new job |
| `studio.render.save` | command | local-write | `{key?, folder?}` → `StudioRpc.renderSave`: a copy named after the video, never over a file | job |
| `studio.render.delete` | command | destructive | `{key}` → `StudioRpc.renderDelete`: the video file to the Trash | render has no file |
| `studio.project.close` | command | local-write, everyday | closes the project's tab (the last one leaves Home) | tab gone |
| `studio.project.open-window` | command | local-write | `{project}` → new window (`startupIntent: "new"`) | window registered |
| `studio.mode.set` | command | local-write, everyday | `{mode: edit\|media\|export}` (story and review are offered once they are built; until then nothing in the window names them) | mode |
| `studio.edit.undo` | command | local-write | `{scope?: "mine"\|"latest"}` → `projectRevert` of this actor's latest live entry (default) or `projectUndo` | history head |
| `studio.edit.redo` | command | local-write | reverts the latest revert made by this actor | history head |
| `studio.project.linkTask` | command | local-write | `{taskRef}` → patch `document.links.taskRef` | readback |

### 4.2 PreviewPlayer

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.preview.state` | state | — | `{t, playing, rate, format, planKey, revision, stale, buffering, droppedFrames, audio: "exact"\|"approximate"\|"none", scenes: [{id, mode: "exact"\|"live", approximated: [...]}], range}` (bounded, subscribe) |
| `studio.preview.frameState` | state | — | `{t?}` → the layers visible at t: clip ids, box in frame fractions, effects, which are approximated, overlay readiness. It is how an agent "sees" the composition without pixels. |
| `studio.preview.play` / `studio.preview.pause` | command | local-write, everyday | play or pause. Verified by clock state. |
| `studio.preview.seek` | command | local-write, everyday | `{t}` \| `{scene}` \| `{clip, offset?}` \| `{mark, offset?}` \| `{comment}`. Verified by the presented frame time (frame-snapped). |
| `studio.preview.step` | command | local-write, everyday | `{frames: ±n}` |
| `studio.preview.rate` | command | local-write, everyday | `{rate: 0.25–2}` |
| `studio.preview.range` | command | local-write, everyday | `{from, to, loop}` or `{scene, loop}` |
| `studio.preview.format` | command | local-write, everyday | `{format}`, recompiles the plan for that format |
| `studio.preview.fullscreen` | command | local-write, everyday | `{on}` |
| `studio.preview.guides` | command | local-write, everyday | `{safeArea?, redactions?, grid?, overlaysOnly?}` |
| `studio.preview.exact` | command | local-write, everyday | `{scene \| "all", on}`, plays cached scene parts where they match |

### 4.3 TimelineView

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.timeline.state` | state | — | `{selection, zoom, snap, visibleRange, lanes: [{id, kind, role, clips, muted, locked, solo}]}` |
| `studio.timeline.select` | command | local-write, everyday | `{clips?: [id], track?, scene?, none?}` |
| `studio.timeline.zoom` | command | local-write, everyday | `{pxPerSecond}` \| `{fit: "all"\|"selection"\|"scene"}` |
| `studio.timeline.check` | command | read | — → `{pass, clips, drawn, missing, maxStartOffsetFrames, maxLengthOffsetFrames, offByMoreThanAFrame, anchored, anchorsShown}`: the Phase 3 acceptance measured from the laid-out boxes against the compiled plan (built in v0) |
| `studio.timeline.snap` | command | local-write, everyday | `{on}` |
| `studio.timeline.edit` | command | local-write | `{op: move\|trim\|split\|delete\|ripple-delete\|duplicate\|insert\|anchor, clip, …, snap?, propose?}` → `StudioRpc.clipEdit` (the one engine primitive), applied with `ifRevision`, or proposed when `propose` or the document is generator-owned. Verified by readback of the resolved clip. |
| `studio.timeline.lane` | command | local-write, everyday | `{track, muted?}` (patch) / `{track, locked?, solo?, hidden?}` (window state) |
| `studio.marker.add` / `studio.marker.remove` | command | local-write | `{at, label}` / `{id}` → patch `presentation.markers` (§7) |

### 4.4 InspectorPanel and sections

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.inspector.state` | state | — | `{target: {kind, id}, sections, dirty}` |
| `studio.inspector.show` | command | local-write, everyday | `{clip\|scene\|asset\|track}` |
| `studio.clip.update` | command | local-write | `{clip, changes}` (whitelisted fields: `volume, fit, focus, transform, caption, music, loop, in, out, duration, at/after/with/until`) → `projectPatch` |
| `studio.effect.set` | command | local-write | `{clip\|track, plugin, params, index?, remove?}`, validated against `pluginsDescribe` |
| `studio.keyframe.set` | command | local-write | `{clip, kind: "motion"\|"camera", t, value?, ease?, remove?}` |
| `studio.redact.set` | command | local-write | `{clip, region: {x,y,w,h}, from?, to?, note?, remove?}` (source-space shares) |
| `studio.template.detach` | command | local-write | `{clip}` → the template's page becomes a composition asset on the same clip (transparent and overridable) |

### 4.5 StoryView

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.story.state` | state | — | `{selected, scenes: n, beats: n, unvoiced: [...], wordsPerSecond}` |
| `studio.story.select` | command | local-write, everyday | `{scene?, beat?}` |
| `studio.story.edit` | command | local-write | `{beat, field: narration\|onScreenText\|notes\|caption, text}` → patch structure |
| `studio.story.reorder` | command | local-write | `{scene\|beat, to}` |
| (re-narrate) | — | per RPC | bound to `StudioRpc.generateNarration`; no wrapper command (app spec: don't wrap an RPC) |

### 4.6 MediaView, TakeReview, CapturePanel

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.media.state` | state | — | `{filter, counts, selected, uncleared}` |
| `studio.media.filter` | command | local-write, everyday | `{kind?, query?, status?}` |
| `studio.media.open` | command | local-write, everyday | `{asset}` → detail / take review |
| `studio.media.place` | command | local-write | `{asset, track, at? \| after?, in?, out?}` → `clipEdit` op `insert` |
| `studio.take.clear` | command | local-write, **humanOnly** | `{asset, status: cleared\|blocked, note?}` → `StudioRpc.assetClear` (`agent: false`) |
| `studio.finding.resolve` | command | local-write | `{finding, action: redact\|cut}`; `action: dismiss` is **humanOnly** |
| capture start/stop | — | per RPC | bound to `captureStart`/`captureStop`; the Assistant's capture approval rules apply |

### 4.7 ReviewView, CompareView

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.review.state` | state | — | `{task, comments: n, open: n, signoff: {format, revision, planKey, by, at, valid}, compare}` |
| `studio.comment.add` | command | local-write | `{text, at?, format?}` → `ProjectsRpc.taskCommentAdd` with the anchor link (§5.6) |
| `studio.comment.goto` | command | local-write, everyday | `{comment}` → seek |
| `studio.compare.set` | command | local-write, everyday | `{a, b, view: side\|swap\|wipe}` (a and b are revisions or render keys) |
| `studio.signoff.set` | command | local-write, **humanOnly** | `{format, planKey}` → `StudioRpc.signoff` (`agent: false`) |
| `studio.signoff.clear` | command | local-write, **humanOnly** | `{format}` |

### 4.8 ExportView, RenderQueue, ShareDialog

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.export.state` | state | — | `{formats, gates: {signoff, privacy, clearance, licences, lint, conformance}, jobs, shares}` |
| `studio.render.start` | command | local-write | existing; a final render requires a valid sign-off (§8 Phase 5). Drafts and scenes don't. |
| `studio.render.cancel` | command | local-write | `{job}` → `renderCancel` |
| `studio.render.play` | command | local-write | existing (plays the finished MP4 in the preview's frame) |
| `studio.render.reveal` | command | local-write | `{key, in: files\|media}` |
| `studio.privacy.scan` | command | local-write | `{scope: document\|asset, asset?}` → `privacyScan` job |
| `studio.share.create` | command | **outward** | `{format, audience: account\|link, expiresIn}` → `shareCreate` (always asks; refused until the gates pass) |
| `studio.share.revoke` | command | destructive | `{share}` → `shareRevoke` |
| `studio.cache.stats` / `studio.cache.clear` | command | read / local-write | existing |

### 4.9 ProposalBar

| ID | Kind | Risk | Input → effect |
| --- | --- | --- | --- |
| `studio.proposals.state` | state | — | `{pending: [{id, actor, note, ops: n, base, conflicts}], activity: [recent attributed entries]}` |
| `studio.proposal.preview` | command | local-write, everyday | `{proposal}` → the preview plays the plan with the proposal applied (nothing written) |
| `studio.proposal.accept` | command | local-write, **humanOnly** | `{proposal}` → `proposalAccept` |
| `studio.proposal.reject` | command | local-write | `{proposal, note?}`; the proposing agent may withdraw its own |

### 4.10 Parity ledger: every engine capability's manual control

Every StudioRpc method, with the manual control that reaches it and the
phase in which that control lands. Read-only methods are covered by the
view that shows their result.

| StudioRpc method (`os-cfg studio …`) | Manual control (mouse / keyboard) | Phase |
| --- | --- | --- |
| `libraryList`, `projectCreate` | Home: list, **New video** dialog | 1 |
| `projectState`, `lint`, `capabilities` | every mode; Export › Gates; ⋯ › About the engine | 1 |
| `projectPatch` (generic) | every editor below; Inspector › "Edit JSON" (advanced, schema-validated) | 3–5 |
| `projectUndo`, `projectHistory`, `projectRevert` (new) | `Ctrl+Z`/`Ctrl+Shift+Z`, Review › History, Activity popover | 3 |
| `assetsImport` | Media › Import (resource picker + licence) and drag-and-drop onto the bin or timeline | 5 |
| `assetsWhy` | Media › asset › Provenance "Why?" | 5 |
| `pluginsList`/`Describe` | Inspector › Add effect / template picker with each schema | 4 |
| `renderStart`, `renderStatus`, `renderJobs`, `renderCancel`, `renderList` | Export › Render final/draft, scene › "Render this scene", queue with Cancel, Finished list | 1 (existing UI), 5 |
| `renderFrames`, `review` | Review › "Review frames" (contact sheet, findings list with seek) | 5 |
| `cacheStats`, `cacheClear` | Export › Storage | 1 (existing) |
| `generateNarration` | Story › beat › **Narrate / Re-narrate** (voice, style, cost line) | 5 |
| `generateMusic`, `generateSoundEffect` | Media › Music & sound › **Generate…** (prompt, length, cost line) | 5 |
| `soundLibrary`, `soundMusic`, `soundSfx`, `soundVoice`, `soundCheck` | Media › Music & sound (library, place a bed); Inspector › Audio (bed, duck, voice chain); Export › Gates "Sound check" | 5 |
| `captureStart`, `captureMark`, `captureStatus`, `captureStop` | Media › Takes › **Record take** (region, audio, cursor), **Mark** (`Ctrl+M` while recording), Stop | 5 |
| `captureEvents`, `captureIndex` | TakeReview › event strip and marks; "Re-index take" | 5 |
| `cameraPlan`, `autoZoom`, `cursorTrack` | Inspector › Camera › **Plan camera… / Auto-zoom… / Smooth cursor…** (settings → proposal → accept), plus manual camera keys by dragging the frame box on the preview | 4 |
| `stage` | Inspector › Stage (backdrop, device, tilt presets, motion) | 4 |
| `brandKits`, `captionsPreview`, `captionsStyle` | Inspector › Captions (style picker with live preview); Story › caption wording | 4 / 5 |
| `transitionSet` | drag a transition onto a cut; Inspector › Transition in | 3 |
| `speedRamp` | timeline › select a range on a take › **Speed ramp…** (rate, ease, audio) | 4 |
| `clipEdit` (new) | timeline drag, trim handles, `Ctrl+B`, Delete, Shift+Delete, drop from Media | 3 |
| `previewPlan`, `previewPrepare`, `previewConform` (new) | opening Edit; "Make exact mix"; Review › "Check preview against render" | 1 / 4 |
| `proposalList`/`Accept`/`Reject` (new) | Activity popover, proposal bar | 5 |
| `signoff` (new) | Review › **Sign off this cut** | 5 |
| `assetClear`, `privacyScan` (new) | TakeReview › **Clear for use**, **Scan for private data**, finding rows | 5 |
| `shareCreate`/`List`/`Revoke` (new) | Export › Share for review | 2 (after 0.3) |
| shot lists (`os-cfg studio shoot`, `prep`, `restore`; `bin/shot-runner.js`) | Media › Takes › **Run shot list…** (pick a shot-list file, dry run, run; live step list with marks). Prep/restore as buttons on the capture panel. Server-side these need StudioRpc methods: today they are CLI-only (gap). | 5 |

Not every gap closes in 0.3. Until its phase lands, each row without a
manual control stays in `tests/parity-gaps.json`, and the Studio guide says
"available to agents through os-cfg; manual control coming in phase N".

After this lands: `just agent-catalogue`, and stage the generated catalogue
(AGENTS.md). The catalogue's coverage check must show every bound control
mapped to one of these IDs or to a StudioRpc method.

## 5. Server, RPC and HTTP additions

### 5.1 Reused as is

- `StudioRpc.projectState`, `projectPatch` (`ifRevision`, `actor`, `note`),
  `projectUndo`, `projectHistory` and `lint`.
- `renderStart` (draft and scene tiers), `renderStatus`, `renderJobs`,
  `renderCancel`, `renderList`, `renderFrames`, `review`, `cacheStats` and
  `cacheClear`.
- `captureStart`/`Stop`/`Status`/`Events`/`Index`, `assetsImport`,
  `assetsWhy`, `pluginsList`/`Describe`, `generateNarration`/`Music`/
  `SoundEffect`, `captionsPreview` and `captionsStyle`.
- The helpers with `apply: false` (`cameraPlan`, `autoZoom`, `cursorTrack`,
  `stage`, `transitionSet`, `speedRamp`, `sound*`) feed proposals.
- `OfflineRenderer.prepare()` (the plan, overlay HTML and keys),
  `makeProxy`, the scene cache and the audio mix cache
  (`renders/cache/audio/<audioKey>.m4a`).
- The `studio:render` event.
- `ProjectsRpc.taskCommentAdd`/`List`.
- `OSSupernet.getPortalUrl()` (session side).
- The portal's `R2Client.presignGet` (MageLink).

### 5.2 New StudioRpc methods (each is also `os-cfg studio <verb>`)

| Method | Risk / permission | Purpose |
| --- | --- | --- |
| `previewPlan {project, format?, revision?, proposal?}` | read | Compiles through `prepare()`, without rendering anything. Returns `{revision, planKey, audioKey, plan (snapped), overlays: [{clipId, key, url, heavy}], media: [{rel, url, proxyReady, sha}], audio: {mixUrl \| null, clips}, exactParts: [{scene, partKey, url, start, end}], fidelity: [{clipId, effect, class}], problems?}`. A compile error comes back as data (`problems` with clip ids), not as a failure, so the UI can show it. URLs are scoped preview URLs (§5.3). |
| `previewPrepare {project, format?, exactMix?}` | local-write | Job. Makes missing proxies (made with `+faststart`, short GOP), filmstrip sprites and waveform peaks. With `exactMix` it runs only the audio pass, writing the same cached mix a render would. Progress comes as `studio:render` events with `kind: "preview"`. |
| `previewConform {project, format?, at?: [t], scenes?: [id], tolerance?}` | read (writes evidence under `renders/conform/`) | Job, §6.6. Returns per-frame scores and an overall pass/fail per fidelity class. |
| `clipEdit {project, op, clip, …, snap?, apply?, propose?, actor}` | local-write | The one editing primitive behind every timeline gesture. It resolves anchors (`after`/`with`/`until`, mark anchors) so that moving or trimming an anchored clip changes `gap`/`offset`, not `at`. It applies ripple rules and returns the ops it produced. By default (`apply: false`) it only returns them. |
| `projectRevert {project, entry, actor}` | local-write | Selective undo: applies the inverse of one history entry if the paths it touched are unchanged since. Otherwise it fails with `STUDIO_REVERT_CONFLICT`, listing the later entries. |
| `projectPatch … propose: true` | local-write | Extends the existing method (no parallel API): it stores a proposal instead of applying it and returns `{proposal}`. |
| `proposalList {project}` | read | Pending and recent proposals with rebase status |
| `proposalAccept {project, proposal}` | local-write, `agent: false` | Applies the proposal as one history entry: `actor` = the person, `authoredBy` = the proposer |
| `proposalReject {project, proposal, note?}` | local-write | Rejects a proposal (the proposer may withdraw its own) |
| `signoff {project, format, planKey, clear?}` | local-write, `agent: false` | Records or clears a sign-off history entry (§7.3) |
| `assetClear {project, asset, status, note?}` | local-write, `agent: false` | Sets `asset.clearance` (§7.1) |
| `privacyScan {project, asset?}` | local-write | Job, §9.2. Writes findings to `renders/privacy/<asset-sha>.json`. These are derived and cached, not part of the four layers. |
| `shareCreate {project, format, audience, expiresIn}` | outward | Job, §5.5. Refused unless the gates pass. |
| `shareList {project}` / `shareRevoke {project, share}` | read / destructive | Share links and their status |

New event: `studio:document {project, revision, actor, authoredBy?, note,
paths}` after every mutation, proposal or sign-off. It lets an open window
update live while an agent works. Today nothing tells the window that the
document changed.

`renderStart` gains a gate for non-draft, non-scene renders. It refuses with
`STUDIO_NOT_SIGNED_OFF` (with `details.planKey`) unless a valid sign-off
covers the plan key it would render (§8 Phase 5). A scripted video pipeline
keeps using drafts, so the gate does not block it.

### 5.3 The scoped preview route (new)

`/api/studio/preview/<grant>/<path>` is registered by Studio's backend
through the session file server's `registerHandler`. That is the mechanism
`FileManagerService` uses for `/api/files/stream`; confirm that Studio's
session backend can reach it, and otherwise add it to
`sharedServices`.

- `<grant>` is an unguessable, window-scoped grant that `previewPlan` issues
  for one document. It expires with the window session.
- It serves only the files named by that plan:
  - proxies;
  - overlay pages (served at `compositions/<key>.html`, so that the existing
    relative `../media/…` asset URLs resolve inside the route);
  - assets those pages reference;
  - the mix;
  - exact parts;
  - sprites;
  - peaks.
- It supports Range requests, uses `Cache-Control: private, max-age` with
  content keys in file names, and has CSP `default-src 'self'` with no
  network on overlay pages, the render's own hazard rule.
- `/api/files/stream` must not be used for the preview or the share. It
  streams any file the user can read, by path.

### 5.4 Proposals and live collaboration

- Proposals are stored as
  `<doc>.amstudio/proposals/<id>.json {id, actor, note, ops, baseRevision,
  createdAt, status}`. This is beside `history/`, not inside the four
  layers. A proposal is pending editing data for this document, so it is
  not a review database.
- When an agent edits while a person watches, the window receives
  `studio:document` (or `studio:proposal`):
  - The changed clips get an attribution outline with the agent's name and
    icon (not colour alone) for 6 s. Reduced motion makes it static.
  - An `announce()` reads, for example, "Assistant trimmed clip b1 by 0.8
    seconds".
  - A toast offers **Undo**, which calls `projectRevert` of that entry.
- Policy per document (`document.style.agentEdits: "direct" | "propose"`,
  passthrough): `propose` turns an agent's `projectPatch` into a proposal
  while a Studio window has the document open. Background agents with no
  window open write directly, and their history is attributed as today.
  The default is `propose` while open (open question Q5).
- If the paths of a proposal created at revision N have not been touched
  since N, it is rebased (JSON Patch `test` ops guard it). Otherwise it is
  marked **stale** and the person sees which edits collided.
- **Undo across humans and agents:** history stays one linear log with an
  actor on every entry.
  - `Ctrl+Z` reverts *this window's* latest live entry (`projectRevert`). It
    never silently undoes an agent's edit.
  - The history list (Review mode, or `Ctrl+H`) can revert any entry, with a
    conflict check.
  - `Ctrl+Shift+Z` reverts the revert.
  - `projectUndo` (whole-state restore of the latest entry) stays for agents
    and scripts.

### 5.5 Private share links (built: on the machine and the LAN; spec only: through the portal)

Verified 2026-12-10: there is no share-link, public-link or signed-URL code
on the OS or the portal. The share-sheet and inter-machine sharing designs
cover people and devices on the account, not viewers. The portal has
presigned R2 URLs for release assets only.

**Built (2026-12-10).** Studio serves a document's live
preview itself (§6.7). A share link (`StudioRpc.previewShare`,
`studio.preview.share`, `os-cfg studio preview-share`) is a random 192-bit
token:
- scoped to one document, format and tier;
- read-only (it serves preview files, never an RPC);
- expiring (7 days by default, at most 30);
- revocable (`previewRevoke`).

Only the token's SHA-256 is stored, in `~/.local/state/appmage/studio/preview-links.json` (0600).
In the session, the link opens behind the gateway's session authentication.
A link made with `lan` is also served by a LAN listener in Studio's backend:
- It is off by default. It runs only while a live LAN link exists or the
  `previewLanSet` setting is on.
- It is bound to the machine's private IPv4 address, never `0.0.0.0`, on
  port 47900.
- It answers only `GET /p/<token>/<preview file>`.
- Unknown, expired and revoked tokens and every other path get 404, with no
  oracle. Repeated misses from one address get 429.

**Spec only: off-LAN links through the portal (two parts, side by side).**
The two paths exist side by side, not one replacing the other. The reason is
that a live link plays the takes' proxies and draws redactions in the
browser (CSS frost). Anything that leaves the machine must have its
redaction burned into the pixels.

- **Live link through a portal proxy** (default when the document has no
  redaction, or when every redacted take has a burned-in proxy). The portal
  relays `GET /p/<token>/…` to the machine over its authenticated
  machine-to-portal channel. The portal base URL comes from
  `OSSupernet.getPortalUrl()`, passed down to Studio and never read from
  the environment.
  - The portal stores nothing. It checks the token's audience (`link`, or
    `account`: signed-in viewers the owner names) against a hash the machine
    registers when the link is made, and forwards ranges as they are.
  - Revoking on the machine unregisters the link at once.
  - 540p proxies need about 1–3 Mbit/s per viewer, so they fit the relay's
    2 MB/s ceiling for a single viewer. The player's own store (§6.8) means a
    second view of a scene costs nothing.
  - The machine must be on. The link page says so when it can't reach it.
- **Sealed bundle upload** (the design below). Used when the document has
  redactions without burned-in proxies, when the viewer must not depend on
  the machine being on, or for several viewers at once. It also supplies the
  redaction-burned proxies the live proxy may then serve.

Tracked as a task (portal share proxy). The sealed bundle:
1. **Bundle (on the machine).** `shareCreate` compiles the plan and checks
   the gates (sign-off for this plan key, no uncleared takes, no open
   findings, licences, lint). It then writes a sealed bundle:
   - the plan;
   - overlay pages and their referenced assets;
   - the cached exact mix (made if missing);
   - per-clip proxies **cut to the used in/out ranges, with redaction burned
     in**: the `redact` preFilters run through the real ffmpeg
     `redactRegion` in the proxy encode;
   - nothing else: no raw takes, no event logs, no unused ranges, no
     document history.

   The bundle manifest lists hashes, and Export shows the bundle size.
2. **Upload (outward, always asks).** The bundle goes to the person's portal
   account over the existing authenticated machine-to-portal path. The
   portal base URL is passed down from `OSSupernet.getPortalUrl()` and never
   read from environment or a default.
3. **Serve (portal).** A new portal route serves the viewer page (the same
   `src/client/preview/` modules, built for the portal) and short-lived
   presigned URLs for bundle objects (`R2Client.presignGet`, minutes, renewed
   by the viewer page).
   - Audience `account`: viewers must be signed in as the owner or someone
     the owner's account names.
   - Audience `link`: a capability token with an expiry (default 7 days,
     maximum 30) and a view count. Revocation deletes the objects and the
     token. Every link shows its expiry on the page.
4. **Comments from viewers** (later): signed-in viewers' comments come back
   through the agent link as Projects task comments with the same anchor
   format (§5.6), attributed to the viewer.

Rejected alternative: streaming the live preview through the agent-link
relay. That design caps the relay at 2 MB/s and 256 MB. The machine must
also be on, and raw media would cross the relay.

### 5.6 Comments pinned to time

`ProjectsRpc.taskCommentAdd` accepts only `{body}` (verified). Studio writes
the anchor as a link at the start of the body, which needs no Projects
change:
a Markdown link whose text is `▶ 01:12.40 · wide · r219` and whose target is `studio://<document>?t=72.4&format=wide&rev=219`,
followed by the text. Review parses that prefix. An unparsable comment is
shown unpinned. If Projects later adds a structured `anchor` field, the
link stays as the readable fallback.

## 6. The preview executor

### 6.1 Position among the executors

| | Offline (§8.1) | Live (§8.2, unbuilt) | **Preview (this spec)** |
| --- | --- | --- | --- |
| Input | compiled, snapped plan | the scene, in real time | the same compiled, snapped plan (`previewPlan` → `prepare()`) |
| Output | MP4/SRT files | encoded program to destinations | pixels in a WebView; no file |
| Time | seek per frame | wall clock | interactive: play, scrub, step, loop |
| Media | full sources | live sources | proxies (or exact scene parts) |
| Overlays | WebKitGTK seek-and-snapshot | live HTML source | **same pages**, same runtime, seeked in sandboxed iframes |
| ffmpeg-only effects | ffmpeg | GStreamer | CSS/SVG/WebAudio driven by the engine's JS forms |
| Trust | reference | — | checked against offline (§6.6) |

### 6.2 What happens on load

1. `previewPlan` returns the plan, keys and scoped URLs. If proxies are
   missing, `previewPrepare` runs, and the scene shows its first-frame
   still until its proxy is ready (no black frames).
2. `PreviewEngine` builds a **frame-state function** `stateAt(t)`, a pure
   function of the plan and t. It lists, bottom to top:
   - each media layer: source time (after speed-ramp maps, which are
     derived assets already), box, camera, stage corners, filters, and
     transition progress;
   - each overlay: clip-relative t;
   - the audio gains.
   It is the same arithmetic the ffmpeg graph builder expresses, taken from
   the shared modules.
3. Each animation frame, `EffectStage` applies `stateAt(clock.t)` to the
   DOM, `MediaPool` keeps the visible `<video>` elements in sync, and
   `OverlayHost` seeks visible overlays.

### 6.3 Clock, seek, drift and lifecycle

This ports and fixes BrimLight's approach:
- BrimLight accumulates an rAF delta, uses only a hard seek above 0.2 s, and
  never corrects audio while playing.
- Its animations run on wall-clock time.
- Its preview and render are separate interpreters.

The new design:

- **Master clock.**
  - While playing with sound, time is the exact-mix `<audio>` element's
    `currentTime`, or the WebAudio context time for an approximate mix.
  - Without sound, time is `performance.now()` anchored at play start
    (anchored, not accumulated).
  - Paused time is a number set only by seeks.
  - Displayed and overlay time is quantised to the frame grid
    (`floor(t·fps)/fps`), as the renderer's frames are.
- **Video drift.** Each frame, for each visible `<video>`, the target is
  `in + (t − at)` in the proxy's timeline:
  - |drift| ≤ 20 ms: nothing;
  - ≤ 250 ms: `playbackRate` nudged by ±3–8 % until it is within 10 ms;
  - more: a hard seek, after which the element is held hidden until
    `requestVideoFrameCallback` reports the target frame (the previous
    composite stays shown, so there is no flash).

  These thresholds are a starting point; Phase 1 tunes them on the test laptop and
  the VM.
- **Scrub.**
  - Pointer moves are coalesced to one seek per animation frame.
  - While dragging, `fastSeek` (nearest keyframe; the proxies use 15-frame
    GOPs) is used where available.
  - On release there is a precise seek.
  - Overlays seek to the exact frame every time: they are deterministic and
    cheap.
- **Lifecycle** (ported from `ObjectAnimatorBase`'s diff, with preload):
  - A clip mounts when `t` is within 2 s before its start. Its `<video>` is
    created muted, seeked to its in-point and decoded to the first frame.
  - It unmounts 1 s after its end, back into the pool.
  - Pool size: 4 decoders on the test laptop and 3 on the VM. Beyond that, the
    furthest preloaded clip is evicted first.
  - Overlay iframes mount the same way. More than 6 live pages degrade the
    farthest-from-playhead pages to "paused, last frame".
- **Overlay seeking.**
  - Overlay iframes are created at the format's pixel size (for example
    1920×1080) and scaled with a CSS transform, never resized, so their
    layout is the render's layout.
  - They are sandboxed (`allow-scripts`, no same origin). A 15-line relay
    injected after the runtime turns `postMessage({seek: t})` into
    `await __seek(t)` and replies when the frame is drawn. The page's own
    code and the runtime are unchanged.
  - During playback a seek is sent only when the previous one has resolved.
    A late overlay drops frames and is never desynchronised, because each
    frame is fully determined by t.
  - Heavy pages (`spark`) render at half rate while playing and exactly when
    paused. If their content key is cached as a scene part, Exact mode plays
    the part instead.

### 6.4 Audio

- **Exact.** When `renders/cache/audio/<audioKey>.m4a` exists for the
  current audio key (any render, draft or `previewPrepare {exactMix}` writes
  it), the preview plays it. That is the same two-pass loudness, ducking,
  beds, voice chain and SFX as the render. It is invalidated whenever the
  audio key changes.
- **Approximate.** One WebAudio source per audio clip (from the source media
  through the scoped route), with gains from `AudioDesign.envelopeDb` (bed
  terms, scene music mute/duck, own-music spans) and `speechSpans` ducking.
  There is no loudness normalisation or voice EQ, and the meter says
  "approximate mix". "Make exact mix" runs the audio pass alone, which takes
  seconds to a minute.
- A take with `volume: 0` and its `take-voice` duplicate on the `vo` track
  (the scripted-video pattern) needs no special case: they are ordinary clips.

### 6.5 Fidelity table

Classes:
- **E** exact: the same computation, or the same pages and engine.
- **G** geometry exact, look approximated.
- **A** approximated.
- **X** not shown (a placeholder badge appears).

Verification:
- **U** unit agreement: JS form vs ffmpeg expression, already the engine's
  rule.
- **C** conformance frames (§6.6).
- **R** geometry assertion in the conformance harness (boxes, corners,
  coverage).

| Element | Preview implementation | Class | Verified by |
| --- | --- | --- | --- |
| Clip timing, anchors, scenes, frame snapping | same compiled, snapped plan | E | U (plan equality with `prepare()`) |
| Overlays: templates, compositions, captions, lower thirds, chapter cards, highlights, cursor, action stream | same HTML pages, same `__seek` runtime, same WebKitGTK engine, format-size viewport | E | C (target: pixel diff ≈ 0 except scaling) |
| Spark (`spark` template) | same page; half rate while playing; exact when paused | E paused / A playing | C (paused) |
| Media fit `contain`/`cover`/focus | CSS `object-fit`/`object-position` from the plan's box | E | R |
| Fit `blur` fill | scaled copy with CSS `filter: blur()` | G | C |
| `transform` box, radius, opacity | CSS from the same values | E | R |
| Shadow | CSS `box-shadow` from the same blur/opacity/offset | G | C |
| Keyframes (box, opacity), easing | `Motion.sampleAt`/`easeAt` | E | U + R |
| Camera keys, auto-zoom and camera plans (they write camera keys) | `sampleAt` → CSS transform on the source layer | E | U + R |
| Motion blur (`motion-blur` layer option) | not shown while playing; shown on pause as a CSS blur hint | X / A | badge |
| Stage: backdrop, device frame, island | backdrop from the same paint parameters as SVG/CSS gradients; device parts from `Stage.deviceParts` as SVG | G | C |
| Stage tilt and perspective | `Stage.projectPoint` corners → CSS `matrix3d` | G (corners exact) | U + R |
| Redact (frosted box, pre-camera) | `backdrop-filter: blur()` div inside the source-space layer, so it follows the camera; time range from params | G (position and time exact; blur look approximated) | R (coverage ≥ 100 % of region in every sampled frame) + C |
| Transitions crossfade, push, slide | `Transitions.transitionMotion` → opacity and transforms on the tail and head layers | E | U + R |
| Zoom-through, match cut | `transitionMotion` geometry; ffmpeg-specific blending approximated | G | C |
| Overlay transitions (`wipe`, `dip`, `light-sweep`, `logo-wipe`) | they are overlay pages | E | C |
| Speed ramps | derived ramped asset (the render reads the same file) | E | U (`timeMap`) |
| Fade (effect) | opacity from the same envelope | E | U |
| Crop-zoom, Ken Burns | JS form of the same curve (add `sampleAt` forms where only the ffmpeg form exists today) | E after that work | U |
| Grade (gamma, lift), vignette | SVG `feComponentTransfer` (gamma/offset), radial-gradient vignette | A | C (tolerance) |
| Sharpen | not shown | X | badge |
| Ducking, beds, scene music, own music | exact mix; otherwise `envelopeDb`/`speechSpans` gains | E / A | U for envelopes; the exact mix is the render's file |
| Loudness, voice chain, limiter | exact mix only | E / X | — |
| SFX from template cues | exact mix; otherwise scheduled from `templateCues` | E / A | U |
| Draft watermark | not shown | — | — |
| Encoder artefacts, colour conversion | not modelled (proxies are near-lossless) | — | C tolerance |

Effects that a plugin adds later declare a `preview` implementation (`css`,
`svg`, `none`) beside `video`. Effects without one show the badge, and lint
reports them as "unchecked in preview".

### 6.6 Conformance check

The goal is to catch drift between `stateAt(t)` and `FfmpegGraph` before a
person signs off on something the render won't produce.

1. **Harness.** The preview modules run headless in the renderer's own
   environment (`HeadlessDisplay`, WebKitGTK snapshot, `overlay-render.py`'s
   method) in **frame mode**. Media layers use server-extracted PNG frames of
   the proxy at the exact source time instead of `<video>`. That makes the
   snapshot deterministic, and it tests composition logic, not the decoder.
2. **Reference.** The same times are rendered from the same proxies through
   the real graph. That is a draft-tier render of a `window` around each t
   (`buildFfmpegArgs` already accepts a window), or frames from an existing
   draft render whose key matches.
3. **Compare** per frame:
   - SSIM on the whole frame and on each layer's box;
   - geometry assertions (R) from `frameState`;
   - for every redaction region, coverage: the preview's frosted area
     contains the render's region in every sampled frame. Anything less is a
     hard failure regardless of score.
4. **Thresholds** per class: E SSIM ≥ 0.98; G SSIM ≥ 0.93 and box IoU ≥ 0.98;
   A reported, not failed.
5. **Where it runs:**
   - `tests/preview-conformance.test.js` on fixture documents (each fidelity
     row) in CI on a host with WebKitGTK; skipped with a reason, never passed
     silently, when absent;
   - `previewConform` on demand (Review shows the result);
   - automatically on a sample (scene starts plus 2 s, transitions,
     redaction ranges) before sign-off, if the plan contains G/A rows.

   Sign-off with failed conformance needs a second confirmation that names
   the failing scenes.
6. **Unit agreement.** Extend the existing "two forms must agree" tests
   (`Motion.easeAt`/`easeExpr`) to every evaluator the preview imports:
   sample the JS form and evaluate the ffmpeg expression with ffmpeg's own
   `-f lavfi` expression evaluator, or a tested small evaluator, at 200
   points.

### 6.7 Served by Studio (built 2026-12-10; replaces the host bundle)

The preview is a standard Studio feature, not a developer build. Nobody makes
a "preview build": people get a link.

- **Compiled on demand.** `StudioRpc.previewLive` and the route
  `/api/studio/preview/<link>/…` (session server; the pattern names both
  parts because the session server matches whole paths) compile the plan
  from the live document with the render's own `prepare()`. The compile is
  cached by the document's files (state JSON and compositions, by size and
  mtime): about 70–130 ms on the test laptop, and 0 when nothing changed. An edit
  made in Studio, by hand or by the Assistant, is in the next `plan.json`.
- **Served files.** Only what the plan names: the player, overlay pages with
  the seek relay, the takes' 540p proxies (never a raw take; written
  index-first, because WebKit refused moov-at-end files over the route), the
  take sounds, the non-video assets pages use, and read-only OS files.
  Proxies and take sounds still being made answer 503, and the player shows
  "Loading…" and retries.
- **Never break.** A newer revision that fails to compile keeps the last good
  plan. `plan.json` carries `{error: {stage, problems}}`, and the page shows
  "A newer edit did not compile: … Playing the last good version." The plan
  id and revision are always on the page. Validation beyond the compile, the
  QA panel and hot-swap are the next steps (§6.8).
- **Sound.** The default is the live Web Audio mix: every clip is its own
  source, with the bed envelope (`bedTerms`), per-clip volume, one static
  gain (exporter target − 18 LUFS) and a limiter. "Exact audio" plays the
  cached master mix only when one exists for this plan's audio key.
- **Links.** See §5.5. `just studio-preview <doc> --instance <name>` is a
  thin caller of `os-cfg studio preview-share --lan` on the instance and
  prints the LAN link. It prints the same link again while the instance
  reports it live on the LAN with more than an hour left (kept in
  `.runtime/studio-preview/links.json`, mode 0600), and `--new` makes a fresh
  one. The host bundle server and bundle pull are retired.
- **Caching (2026-12-11: a file that is not downloaded must not make the player
  buffer or replay the same frame).** The player keeps every file it plays
  whole in its own store, `MediaStore` (IndexedDB), keyed by the file's
  content id, and plays it from a `blob:` URL. The browser reads such a URL
  from disk, with ranges and seeks, without the network or the HTTP cache.
  - **Why IndexedDB.** It is the one store that works on a plain-http LAN
    link, over the portal's https and in the Studio window alike. The Cache
    API, OPFS, Service Workers and `storage.persist()` exist only in secure
    contexts. `persist()` is asked for where it exists. The former
    `<link>/sw.js` worker is now a stub that deletes its cache and
    unregisters itself.
  - **Content ids.** `plan.json` carries `ids` (`PreviewLive.fileId`):
    - a content-named file (proxy, take sound, mix, timeline) is its name;
    - an overlay page is its text hash;
    - a document file is its path, size and modification time.

    An id never changes meaning. After an edit, a file whose id is unchanged
    is not fetched again (`changedIds`).
  - **Eviction.** Least recently used files go first once the store is over
    its budget: half the origin's quota where `storage.estimate` exists, else
    2 GB. Files the playing plan uses are never evicted. If the browser
    refuses storage, files are kept in memory for the visit.
  - **Fetching** (`PreviewLoader`):
    - Every file is fetched whole by GET, so a proxy that strips `Range` does
      not matter.
    - It uses 2–4 connections, more on a long round trip.
    - The playhead's files come first: everything used within the horizon,
      in the order the playhead reaches it. The horizon is 30 s, growing to
      240 s as playing takes more of the measured throughput (bytes per film
      second × rate ÷ throughput).
    - Next, the rest of the film is fetched in the background, at low
      priority, at most two at a time. An urgent file waiting takes a
      background connection back. An urgent file used within 15 s
      (`PRESS_S`), fetching or waiting, has the link to itself: background
      fetches with more than 512 KB left are cut off and none start.
    - The Play gate waits for the opening's picture and pages, and for a
      sound only up to 2 MB. A longer bed plays from the network until it
      is stored, then moves to its `blob:` URL while it is quiet.
    - A 503 ("being made") or an error is tried again after a backoff.
  - **A file the element cannot play** (`retryMedia`, a network or decode
    error) climbs one step per error, about 0.5 s apart: load it again;
    drop the stored copy and fetch it again (`PreviewLoader.refetch`); a
    1080p file is set aside for the visit (`hdBroken`) and the take plays
    540p, any other file plays from its network URL; then the layer is
    given up (shown as it is). No step stalls without end.
  - **`settled()`** resolves only when no layer is `unsettled()`: a visible
    video ready and not seeking, a visible page drawn at the frame asked
    for and opaque, no page that is not visible still opaque (a caption
    that ended), no retired layer left. It then renders once more and
    waits for a painted frame before checking again.
  - **Server.** Every served file carries a strong ETag and Last-Modified
    (304 on a match, `If-Range` honoured). Content-named files are
    `immutable`. Text (html, js, css, json) is answered with brotli or gzip.
    Media is never compressed and keeps its byte ranges. Many requests at
    once share one token lookup (renewed when the links file changes) and
    one walk of the document's folder (`STAMP_MS`).
- **Adapting the picture.** At 1080p a take plays its 1080p proxy only once
  that file is in the store, else its 540p one.
  - The 540p file is what playing needs. The 1080p ones use the bandwidth
    left, from the playhead. Beyond the horizon, the 1080p file is fetched
    directly, never the 540p one it would replace.
  - A take moves up when its file is in: at once while paused, at its next
    mount while playing (never mid-clip).
  - A slow link (the portal, 5–30 Mbit/s) therefore stays on 540p where it
    must and never stalls for 1080p.
  - On open at 1080p, the opening's 1080p files are waited for too when the
    measured link brings them within 1.5 s.
- **Hot-swap.** A new plan identity (plan key, revision, range, tier) is
  applied in place by `PreviewEngine.swapPlan`. The playhead stays. A mounted clip
  whose file (proxy, or overlay page key) and decoder group are unchanged
  keeps its element, so a video keeps its decoder and buffer. A live-mix
  sound whose clip still plays the same file keeps its element too; an exact
  mix that changed is made ready first and switched together with the
  picture. Changed and removed clips are unmounted, and new ones mount as the
  playhead reaches them. A different length (range) is applied in place as
  well (the scrubber, marks, strip and seek keys follow it); only a different
  format reloads the page at the same time, because the stage changes.
- **Push (2026-12-11: changes reach the preview page without a refresh
  or Apply).** The link page follows its document by
  itself (`client/preview/PlanFollower.js`). `<link>/events` is a server-sent
  event stream (`PreviewLive.subscribe`: one watcher per document, looking at
  its stamp every second and compiling a change at once) with a `plan` event
  (`{revision, planKey, error}`) when the plan or the newest error changes and
  a `ping` every 8 s (under Bun's 10 s idle timeout). On a `plan` event for
  another revision the page fetches `plan.json` and applies it at once,
  playing or paused, with a short toast naming the scenes whose content
  changed ("Updated · s04b"). If the stream delivers nothing (a buffering
  proxy) the page polls `plan.json` every 2 s instead; while the stream is up
  it still looks every 20 s. The Studio window still polls and, while
  playing, asks first (`studio.preview.apply`).
- **Errors clear by themselves.** A failed compile or check is tried again
  even when the document did not change, after 5, 10, 20, 40 then every 60 s,
  and at once when the stamp changes (it includes the plugin registry's
  generation, so a reloaded template library recompiles). A later revision
  that compiles clears the error on every open page.

### 6.8 Validation, quality and the QA panel (built 2026-12-10)

- **Validate before switching.** `validatePreview` (PreviewLive.js) checks a
  newly compiled plan before any page switches to it:
  - every file it plays exists (take sources, stills, sound);
  - a seek to the middle of every scene finds a file or page for every
    visible layer;
  - the caption audit adds no failing line that the plan shown now does not
    already have. A known failure that is being worked on never freezes the
    preview on an older plan.

  A plan that fails keeps the last good one. `plan.json` carries the error by
  stage (`compile`, `media`, `scenes`, `captions`) and a `validation` summary.
  With no good plan yet, the failing one is shown, and the page says so.
- **Picture quality.** "540p (fast)" is the default. "1080p" is for judging
  sharpness. Both are proxies, never the raw take: index-first, GOP 15, crf 14
  and 18 (`PROXY_QUALITIES`). A take never plays into a 1080p proxy that is
  not made and in the browser (2026-12-11: 1080p stalled, playing into
  proxies the server still answered 503 "being made" for). At 1080p the
  engine plays each take's 1080p proxy once it is fetched whole, else its
  540p one; a take on screen while playing keeps its element until it leaves
  (paused, it moves up at once, the frame held). The page reports its
  playhead to `<link>/quality/1080p/<t>.json`, which answers which 1080p
  proxies are made and starts the fill: the missing ones are made one at a
  time, in the order the playhead reaches them, as background encodes through
  the EncodeGate, while a page keeps asking (60 s idle stop). The page shows
  "1080p · preparing n of m" until every take is in. A remembered 1080p is
  read before the engine loads (`PreviewHost.rememberedQuality`), so the
  first preload is already 1080p for the made proxies. The switch is
  a hot-swap that keeps the playhead. It is chosen on the page, by
  `studio.preview.quality` in Studio, or per link with
  `preview-share --quality`. Measured over the LAN with the proxies cached:
  a switch takes 0.38 s and seeks take 0.3–0.45 s. 1080p drops more frames
  while playing than 540p does.
- **QA panel.** Beside the preview in Studio (outside the video), it shows the
  latest `StudioRpc.qaReport` for the previewed format, says whether that
  report is of the revision shown, and lists the checks and findings. A
  finding seeks the preview to it. "Check now" is `studio.preview.check`: the
  plan checks only, no render and no AI.

### 6.9 The calm chrome

The link page, Studio's preview pane and fullscreen use one component,
`PreviewChrome` (client/preview/PreviewChrome.js and preview-chrome.css).
Nothing in it differs by host except who performs an action: the page calls
the engine, and Studio runs its app commands, so every control has command
parity.

- **No header.** The video fills the page or the pane. While hidden, nothing
  covers the video: the toolbar and the scene strip are transparent, take no
  pointer and are inert, and the cursor hides.
- **One seek toolbar** over the bottom of the video, on a soft translucent
  surface. It holds:
  - play/pause, frame back and forward, the time and the scene name;
  - the scrubber with scene marks (drag seeks per frame; the release seeks
    precisely);
  - "Apply update" when the host holds an update back (Studio, playing);
  - (outside the toolbar, so they show while it is hidden) a small amber dot
    in the top corner for a newer edit that failed, its reason on hover or
    click, gone by itself once a later revision compiles; and a short
    "Updated · s04b" toast that fades after an update;
  - the plan chip (format, quality, tier, plan, revision; what the preview
    approximates is in its tooltip);
  - the picture pill (540p/1080p) and the sound pill (live/exact; only
    switchable when an exact mix is cached);
  - a "more" menu (loop scene, redactions, speed; in Studio also Share link,
    Run checks and Close);
  - fullscreen and a pin.
- **Showing and hiding.** The toolbar shows while the pointer is over the
  bottom 72 px of the video or over the toolbar, while keyboard focus is in it
  (a mouse click does not hold it), for 1.2 s after that ends or after a key,
  and for good while pinned. `ChromeState` is the plain state behind this,
  tested without a DOM.
- **Scenes.** A strip of scene cards (number, title, start and length, and a
  progress line on the current scene) sits above the toolbar. It shows while
  the pointer is over the grip (the small bar on the toolbar's top edge) or
  over the strip, and for good when the grip is clicked to pin it. Clicking a
  card seeks to that scene.
- **Captions are never covered** (review 2026-12-10). While the scene
  strip or the toolbar is pinned, the caption overlays rise above the highest
  pinned panel: `captionLift` is the overlap between the picture's bottom edge
  and that panel, in format pixels (capped at half the picture), and the engine
  moves only the caption layers (`setCaptionLift`, a short ease). It is measured
  after each pin change, after the panels' slide-in and whenever the picture
  resizes, so it holds in the link page, the Studio window and fullscreen. A
  panel shown only for a moment (hover, a key) does not move them. Preview
  only: the document and the render are untouched.
- **Pins** are remembered per link in localStorage
  (`studio-preview-chrome:<link path>`; `studio:<document>` in Studio).
- **Automation.** On the page, `window.studioPreviewPage.pin(panel, on)`,
  `showControls()`, `hideControls()`, `autoHide(on)` and `chrome()`. In
  Studio, `studio.preview.controls {autoHide, visible, scenes}`, with the
  chrome's state in `studio.preview.state` (`controls`).
- **Fullscreen** is the same stage filling the screen (the page uses the
  Fullscreen API on the stage; Studio fills the window), with nothing else on
  screen.

### 6.10 Never a blank frame

The preview sometimes played black where a clip had not loaded yet. Two
gates in `PreviewEngine` now stop that.

- **The preload gate.** On open, the player fetches the files the plan
  plays into its store (§6.8), the opening's first:
  - the takes' proxies at the current quality;
  - overlay pages, and the document files each page loads
    (`plan.json` `pageFiles`);
  - the sound: the live mix's sources, or the exact mix.

  `plan.json` gives each file's size (`sizes`), so the progress is in bytes:
  "Preparing 64%" in the badge and on the Play button, which is disabled
  until then. A Play asked for early (a key, a command) starts when the gate
  opens. When the files add up to 16 MB or less, Play waits for all of them.
  Above that, it waits for the files played in the first 12 s from the start,
  and the rest streams in behind (the look-ahead, §6.8). A second visit finds
  its files in the store: Play at once.
- **An update switches when its files are in.** `PreviewHost.apply` first
  calls `PreviewEngine.prepareFor`. That fetches the new revision's files for
  the next 12 s from the playhead ahead of everything else, while the current
  revision keeps playing. The switch is then one step. Unchanged ids are in
  already. If they are not in after 20 s, it switches anyway. The toast then
  ends "still loading", and the wait reads "Loading the update n%".
- **The commit gate.** A frame is shown only when every layer visible in it
  can show its picture (`layerBlocker`):
  - a media layer whose file is not in the store waits ("file"): the clean
    wait, with "Loading n%" for that file;
  - while playing, a video needs readyState 3, no seek in flight, and its
    picture within the drift limit (readyState 2 is enough for a file played
    from the store). A picture up to 1 s ahead of the clock is not a blocker:
    it waits on its frame;
  - paused, the exact frame;
  - an image needs to be decoded;
  - an overlay page needs to have drawn a frame.

  Otherwise the player prepares that frame: it pauses the videos, seeks them
  to their source times and asks the pages for their frames. The last frame
  shown stays on screen, with "Buffering…" (playing) or "Loading…" (a seek)
  after 300 ms. Playing, the clock holds on the frame on screen and the
  sound waits. That is the last frame committed, or later when the page was
  busy for a while and its videos played on by themselves (`onScreenAt`,
  the furthest-behind playing picture). After a seek it holds on the frame
  asked for (`seekTarget`). **No frame is shown twice:**
  - while it waits, a picture on screen that ran slightly ahead keeps its
    frame instead of being seeked back;
  - on resume, the clock moves up to it (`catchUp`) and the sound follows;
  - while playing, a video ahead of the clock by less than 1 s pauses on its
    frame until the clock reaches it, and is never seeked back
    (`driftAction`).

  Before 2026-12-11 a stall that lasted 8 s showed the layer "as it is". With
  the element out of data, drift correction then seeked it back over and
  over, which showed the same frames again. Now only an overlay page that
  never draws is shown as it is. A media file still loading is waited for. A
  stored file whose element never reaches its frame is loaded again once. A
  file the browser cannot decode is shown as it is after five tries. Upcoming clips are
  still mounted 2 s ahead, paused on their first frame, so a normal cut does
  not wait. A hot-swap or a quality switch keeps the clips that are on screen
  until the new frame is ready.
- **State.** `studio.preview.state` (and `window.studioPreview.state()`)
  report `preparing` (fraction, bytes, readyMs, finishedMs), `stalled`,
  `stalls` with the last 20 reasons (`stallLog`), `waitMs` and
  `blankLayers`. `blankLayers` counts visible layers shown without a
  picture, which only happens after the 8 s give-up. It should stay 0.
- **Proof** (headless Chrome, a fresh profile per run). The plan has 24
  cuts over six 540p takes (61 MB) plus four overlay pages. It is served
  with HTTP ranges and immutable caching at 1 MB/s per response with 400 ms
  latency. The run plays it through, with a jump forward while playing and a
  seek back while paused, and screenshots the frame every 100 ms:

  | | blank frames | overlay missing | preload |
  | --- | --- | --- | --- |
  | before (HEAD engine) | 24 of 332 (about 1 s after the jump, 1.5 s after the paused seek) | 0 | none |
  | after | 0 of 323 | 0 | 20.8 s for 61 MB at about 3 MB/s; 2 stalls, both at the jumps, 1.1 s in all |

  On the test laptop's LAN link, chapter 1's 27 MB is the preload to measure.

### 6.11 Track regions and the viewer's layer toggles

There are two kinds of switch, and the UI must not blur them:

- **A track region** changes the video. It lives in the document
  (`presentation.regions`, engine spec §7.2 "Track regions") and is written
  with the region commands. One model covers every track kind:
  - music level, duck, fade or another bed;
  - narration and SFX level;
  - caption plate and position;
  - highlight style and palette;
  - Spark position;
  - off for any kind.

  The render and the live mix both apply it.
- **A viewer toggle** changes only what this viewer sees and hears. It never
  touches the document.

**Timeline.** Each resolved region (`plan.regions`) is drawn as a hatched
band over the lane of its kind, labelled with what it sets or "off":
- highlights, cursor and overlays share the Overlays lane;
- a `track` region sits on that track's lane;
- off regions are darker.

The bands are read-only in v0, like the rest of the timeline, and their
title gives the id and the seconds. `studio.timeline.state` lists them
(`regions: [{id, lane, start, end, off | set}]`).

**Viewer toggles** (calm chrome, §6.9):
- **CC** sits on the toolbar, next to the sound pill. It is pressed while
  captions show, struck through when off, and **C** toggles it on the link
  page.
- The "more" menu has Music, Voice, Sound effects, Highlights and Spark as
  check items.
- The engine does the work through `PreviewEngine.setLayers({captions,
  music, voice, sfx, highlights, spark})`:
  - hidden picture layers leave the frame state, so they neither show nor
    hold the frame back;
  - silenced sounds get zero gain in the live mix;
  - the picture itself and titles have no toggle.
- Turning a sound off moves from the exact mix to the live mix, because the
  exact mix has every sound in it. Turning all sounds back on returns to the
  exact mix if it was chosen.
- The toggles are remembered per link with the pins (`ChromeState`,
  localStorage `layersOff`) and come back when the link opens. In Studio
  they come back through the app command.
- In Studio the command is `studio.preview.layers`, with the same input. It
  returns every layer's state, and `studio.preview.state.layers` reports
  them.

**Captions in the document.** These switches change the video, not the
viewer:
- `studio.captions.set` / `os-cfg studio captions-set` sets the source
  (narration, takes, all, none) and burn-in;
- a captions region changes the plate or position for a stretch, or turns
  captions off there;
- the SRT and WebVTT sidecars come with every render.

## 7. Data model changes

These are small and backwards-compatible. `DOCUMENT_SCHEMA_VERSION` stays 1
because all fields are optional with defaults; a migration is needed only if
a later change is not.

1. **`AssetSchema.clearance`** (optional):
   `{status: "unreviewed" | "cleared" | "blocked", by, at, note?, findings?: {scanned: <sha>, open: n}}`.
   - Captured takes start `unreviewed`. Imports and generated assets start
     `cleared` unless they are video.
   - Only `assetClear` (human-only) changes it.
   - The gates read it. It is a fact about the media, like `license`.
2. **`PresentationSchema.markers`** (optional, at most 500):
   `[{id, at, label, color?: "accent" | "warning" | "info"}]`. These are
   named points on the timeline (`M`) for the person or an agent. They are
   distinct from beats' markers and take marks.
3. **History entry kinds.** History entries gain `kind`:
   - `patch` (today's default);
   - `revert {of}`;
   - `proposal-accept {proposal, authoredBy}`;
   - `signoff {format, planKey, revision, cleared?}`.

   The render gate looks for the latest sign-off for a format, and checks
   that its `planKey` equals the plan about to be rendered (minus the tier).
4. **`proposals/`** directory in the document (§5.4). It is outside the four
   layers.
5. **Passthrough style fields:**
   - `document.style.generator` (§2.8);
   - `document.style.agentEdits` (§5.4).

   `style` is already `.passthrough()`.
6. **Plugin metadata.** Plugins gain an optional `preview` capability next to
   `video`/`audio` (§6.5).

No change is needed for comments (Projects), share links (portal state plus
`renders/shares.json` for the list), or proxies and sprites (cache).

## 8. Phased delivery

The 0.3 release is due 2027-01-01. Phases are dependency-ordered.
**[0.3]** marks what is in scope for 0.3. Everything else follows.

**Both paths in every phase (§0.0).** Each phase's acceptance includes a
table-driven parity test: for every operation in the phase, the manual
gesture (pointer and keyboard, driven by a UI batch through real events) and
the command or StudioRpc call (driven through `os-cfg`) produce the same
document revision content and the same `studio.*.state`. The phase's rows in
`tests/parity-gaps.json` are removed. A phase is not done while one of its
operations works on only one path.

### Phase 1 — Preview player with real overlays [0.3]

Scope:
- `previewPlan`, `previewPrepare` (proxies with `+faststart`) and the scoped
  route.
- `PreviewEngine`, `PreviewClock`, `MediaPool`, `OverlayHost`, and
  `EffectStage` covering these rows of §6.5: timing, overlays, fit,
  transform, keyframes, camera, transitions (E rows), redact (G), stage
  (G).
- Exact-mix audio, with the approximate fallback.
- `PreviewPlayer` inline in Edit, with the transport, the scene bin with
  scene jump and Exact/Live badges, format switch, safe-area and redaction
  guides, frame step, and loop scene.
- Compile problems shown inline with clip ids.
- Placeholder scenes (`build-cut --placeholder`) play as their title cards.
- Project tabs and the Home tab (§1), with the mode row's five modes; only
  Edit, Export and Home are populated, and the others say "Coming next".
- Commands and states of §4.1 and §4.2; `studio:document` event; the
  `src/client/preview` browser export.

Acceptance:
1. The first chapter of a long scripted demo video reviewable end to end on
   a test laptop, with its cold open. Placeholder scenes stand in for
   those not yet recorded. It plays from that video's document with overlays
   (brand opener, chapter card, lower thirds, captions, feature reels, the
   cursor, highlights) and the exact mix after one draft or
   `previewPrepare {exactMix}`.
2. Sync: on a 60 s scene with three overlays and narration, A/V offset stays
   ≤ 40 ms and dropped frames < 1 % on the test laptop. On the VM, offset ≤ 80 ms
   and dropped frames < 5 %. Measured by `studio.preview.state`.
3. Seek: paused precise seek to the presented frame takes ≤ 200 ms (test laptop)
   and ≤ 400 ms (VM), measured over 50 random seeks. Scrubbing never shows
   black.
4. Memory: the WebKit web process stays ≤ 700 MB while playing chapter 1.
5. The Assistant can open the project, seek to a scene, play it, and read
   `frameState`, using catalogue commands only, through `os-cfg ui`.
6. Unit agreement tests pass for every evaluator imported. Conformance v0
   passes on five fixtures: overlay, camera, transition, redact, stage.
7. No request through the preview route can read a file outside the plan
   (negative tests for traversal, other documents and unlisted media).
8. Both paths:
   - By hand: play, pause, seek by clicking the scrubber, jump to a scene
     in the bin, frame-step with ←/→, switch format, toggle guides, create
     a video from Home.
   - By command: `studio.preview.*`, `studio.project.create`,
     `studio.mode.set`.
   - Each pair reaches identical `studio.preview.state`.
   - While the Assistant drives the preview, the person sees it move and can
     take over with any control.

### Phase 2 — Fullscreen, focus review and sharing

- **[0.3]** Fullscreen (`F`), the auto-hiding transport, captions toggle,
  loop range and keyboard transport (§10.2).
  - Acceptance: works at 390, 800 and 1200 px; reduced motion keeps
    controls visible; `Esc` returns focus to ⛶.
- **[0.3]** Exact scene parts (`studio.preview.exact`).
  - Acceptance: a scene whose part key matches plays the cached part.
  - Its conformance against itself is exact.
  - A scene edited after that shows Live within one second of the edit.
- After 0.3:
  - Share bundles, the portal route and viewer, and revocation, with
    §9 gates.
  - Acceptance:
    - The bundle contains no byte range of a raw take outside used ranges.
    - Every redaction region is burned in, checked by decoding the shared
      proxies at the redaction times.
    - A link expires on time and is revoked immediately.
    - The portal URL comes only from `getPortalUrl()`; a static check fails
      on a hardcoded portal host in Studio.
    - Both paths: create and revoke a link from Export by hand, and with
      `studio.share.create`/`revoke`. The Assistant's create always asks
      first (outward).
  - Needs decisions Q1 and Q2.

### Phase 3 — Timeline [0.3]

- **[0.3]** A read-only timeline v0:
  - the ruler, lanes derived from tracks (video, overlays, Spark, captions
    from compiled cues, narration, music, SFX), scene bands, take marks,
    markers;
  - click to seek, select, zoom and fit; it follows the playhead;
  - filmstrip sprites and waveform peaks from `previewPrepare`.
  - Acceptance:
    - Chapter 1 shows every clip at its compiled time (±1 frame), and
      anchored clips show their anchor.
    - Selecting, zooming, fitting and seeking work by mouse, by keyboard
      (clip focus with arrows, `+`/`-`, Shift+Z) and by
      `studio.timeline.*`, with equal state.
    - Editing gestures are visibly absent, not hidden behind agent-only
      commands. The parity ledger lists them for post-0.3 (open question
      Q10).
- **Built (2026-12-10), v0:**
  - `client/timeline/TimelineModel.js` (lanes, packing, zoom, fit, follow,
    selection, keyboard moves; no DOM), `TimelineView.js` and `timeline.css`,
    under the preview in Studio, built from the live preview's `plan.json`
    and redrawn on every hot-swap.
  - `plan.json` carries `timeline` (server `services/PreviewTimeline.js`):
    each track's kind and role, each clip's label, anchors (`after`, `with`,
    `until`, mark `in`/`out`, `beat`) and take marks in timeline seconds,
    `presentation.markers` (§7.2, now in the schema), and per source a
    filmstrip sprite (one 160×90 frame per second, at most 240, 10 per row)
    and waveform peaks (50 per second, 0–255). Sprites and peaks are made by
    ffmpeg when first asked for and served under `timeline/` on the preview
    route, cached immutable by the asset's sha.
  - Gestures: press the ruler or an empty lane to seek (drag scrubs),
    click a clip to select (Ctrl adds), double-click goes to it, Ctrl+wheel
    zooms around the pointer, the header has −, Fit and +. Keys while the
    timeline has focus: arrows move between clips, `+`/`-`, Shift+Z, Enter
    goes to the clip, Esc deselects. Each runs `studio.timeline.select`,
    `studio.timeline.zoom` or `studio.preview.seek`.
  - The header says "Read-only"; its tooltip names where edits go until the
    editing gestures exist.
  - `studio.timeline.check` measures the acceptance. On the local copy of
    chapter 1 (202 clips, 152 anchored, 9 scenes, 302 s), in headless Chrome:
    every clip drawn, the largest start and length offsets 0.11 frame at
    whole-video zoom and 0.001 frame at frame zoom, every anchor shown.
  - Not built in v0: the duck envelope on the bed, chapter flags, beats,
    comment pins, snapping guides, `studio.timeline.lane`, virtualised
    clips beyond 300 visible. The parity check (`tests/parity.test.js`
    with the ledger `tests/parity-gaps.json`) landed 2026-12-12.
- **[0.3]** (2026-12-12: the Studio app is completed, so editing moves into 0.3):
  - Editing through `clipEdit`: move, trim (in-point aware), split, delete,
    ripple, insert from Media, re-anchor.
  - Snapping to frames, clip edges, marks, scene starts, narration word
    boundaries, beats and the playhead (`Alt` to bypass).
  - Markers.
  - Undo and redo with `projectRevert`.
  - Generator-owned documents edit as proposals (§2.8).
  - Landed 2026-12-12 (first slice): `clipEdit` (engine/ClipEdit.js:
    move, trim, split, delete, ripple-delete, duplicate, insert, anchor;
    frame and clip-edge snapping), `projectRevert` (StudioDocument.revert,
    `STUDIO_REVERT_CONFLICT` with the later entries), `os-cfg studio
    clip-edit` and `studio revert`, the app commands `studio.timeline.edit`,
    `studio.edit.undo` and `studio.edit.redo`, and the gestures: drag to
    move, edge handles, `Ctrl+B`, Delete, Shift+Delete, `Ctrl+D`, Alt+←/→,
    Ctrl+←/→, `Ctrl+Z`/`Ctrl+Shift+Z`. The window signs its edits as
    `studio:<id>`, so its undo is its own. The gesture table test is
    `tests/clip-edit.test.js`. Still to come: snapping to marks, scenes,
    words, beats and the playhead; markers; insert by drag from Media;
    proposals for generator-owned documents; the Activity list.
  - Acceptance:
    - Every gesture produces the same ops as the equivalent
      `os-cfg studio clip-edit` call (one table-driven test).
    - Anchors are preserved.
    - Undo never reverts another actor's entry silently.
    - By hand: cut (`Ctrl+B`), trim by handles and by Alt+←/→, reorder
      by drag and by keyboard move, delete and ripple-delete, add and
      move markers, add a transition by drag. Each equals its
      `studio.timeline.edit`/`clipEdit` and `studio.marker.*` command.
    - The Assistant makes three edits while the person watches. The person
      sees each in the Activity list and on the timeline, adjusts one by
      hand and reverts one (§2.9). The Assistant then reads all three
      outcomes through `projectHistory`.

### Phase 4 — Effect equivalents at full fidelity

- Remaining rows: grade, vignette, Ken Burns, crop-zoom JS forms, blur
  fill, zoom-through and match-cut blending, half-rate Spark and the
  conformance harness for all of them.
- Plugin `preview` declarations; lint "unchecked in preview".
- CI conformance on fixtures.
- Inspector (§4.4) with the schema-driven effect stack, the keyframe track,
  and the redaction editor drawn on the frame.
- Acceptance:
  - Every §6.5 row meets its class threshold on fixtures, and the
    long scripted demo video's full cut passes sampled conformance or lists its A rows.
  - Both paths:
    - effects, keyframes, camera keys (dragging the frame box on the
      preview), stage, caption style, speed ramps;
    - a redaction region drawn with the mouse, or placed with the keyboard
      (arrow keys move it, Shift+arrows resize it);
    - each equal to `studio.effect.set`, `studio.keyframe.set`,
      `studio.redact.set` and the helper RPCs.
  - Every generating helper (auto-zoom, camera plan, cursor) has its
    settings dialog, and its result is adjustable key by key by hand.

### Phase 5 — The remaining modes and collaboration

- **Story:**
  - the outline from structure (or timeline scenes);
  - beat editor;
  - re-narrate bound to `generateNarration` with cost line;
  - caption wording;
  - words per second.
- **Media:**
  - library and licences;
  - TakeReview with marks and the event strip;
  - `privacyScan`;
  - clearance (human-only);
  - CapturePanel.
- **Review:**
  - Projects comments pinned to time;
  - compare (side by side, swap, wipe);
  - history with revert;
  - **sign-off**, and the final-render gate in `renderStart`.
- **Export:**
  - gates panel;
  - render queue with failure states (§9.4);
  - reveal in Files or Media.
- **Collaboration:**
  - proposals end to end;
  - attribution outline, announcement and toast;
  - the stale/rebase flow.
- Acceptance:
  - A person reviews chapter 1, leaves three pinned comments, and asks the
    Assistant to address them.
  - The Assistant answers with proposals that the person previews, accepts
    one, and rejects one.
  - The person signs off, and the final render runs.
  - A final render without sign-off is refused with
    `STUDIO_NOT_SIGNED_OFF`.
  - An uncleared take blocks a share and a final render.
  - Every step is reproducible by the Assistant except clearance,
    acceptance and sign-off, which are human-only.
  - Both paths for each mode's operations, all equal to their commands:
    - Story: edit narration and caption wording by typing; reorder beats by
      drag and by keyboard; Narrate.
    - Media: record a take, mark it, run a shot list, import with a
      licence, generate and place music, place a take.
    - Review: comment at the playhead with `C`, compare.
    - Export: render, cancel, reveal.
  - `tests/parity-gaps.json` is empty except share (phase 2), which closes
    there.

### 0.3 scope at a glance

The Phase 1 player and conformance v0, fullscreen, exact scene parts, and
the read-only timeline. That is enough to review a long scripted video chapter by
chapter in Studio instead of pulling drafts to a local review folder. Editing, sharing, sign-off gates
and the other modes follow 0.3.

Parity in 0.3: everything 0.3 ships works on both paths. Editing remains
agent-only through `os-cfg studio` until Phase 3, as it is today; this is
recorded in the gap ledger, not hidden. If manual editing is wanted in
0.3 (Q10), the smallest useful slice is:
- trim and move by handles and drag;
- split;
- delete;
- caption wording;
- marker add;
- revert from the Activity list.

That slice depends on `clipEdit` and `projectRevert`, so it trades against
conformance v0 and Exact parts in the three weeks.

## 9. Privacy

### 9.1 Principles

- Raw takes can contain test data, private mail or phone numbers. They never
  leave the machine.
- They are not shown in a share bundle or a final render until a person has
  cleared them.
- Redaction is a non-destructive effect (engine spec D4), burned in only in
  outputs.

### 9.2 Findings (the `privacyScan` primitive)

All detection runs locally:
- **Event log.**
  - `notify` events (a notification's bounds and time);
  - `window` events with titles that match personal patterns;
  - `ui.action` on fields marked sensitive (password, phone, email inputs);
  - human cues.
- **Local OCR.** Tesseract is in the image (`mkosi.conf`, `tesseract` and
  `tesseract-data-eng`). It runs on proxy frames at 1 fps, plus at every
  event time, matching:
  - phone numbers (E.164 and national formats);
  - email addresses other than an allowlist;
  - IBAN and card patterns;
  - and a private list of real names that the person supplies.
- **Region rules:** a scene's known regions (`manifest.regions`) give names
  to findings.
- **Optional cloud vision** through the central AI service is **off by
  default**. It sends frames off the machine, so it is opt-in per document
  with a stated reason.
- Each finding is `{asset, t, box (source shares), kind, text (masked:
  "+44 7… 3"), source}`.

### 9.3 Resolution

On a finding, the person or the Assistant can:
- **Redact here**: adds a `redact` region over the box for the finding's
  span, padded (`lib.mjs padRedaction` logic moves into the engine);
- **Cut**: a proposal to trim the clip around it.

Only a person can choose **Not private** (dismiss, human-only). Redaction
boxes show in the preview as frosted areas, and with the "redactions" guide
on they also get a dashed outline and label, so coverage is visible while
scrubbing.

### 9.4 Gates and failure states

| Gate | Blocks | Message |
| --- | --- | --- |
| Uncleared take on the timeline | final render, share | "2 takes are not cleared: s04, b1 [Review]" |
| Open findings in used ranges | final render, share | "3 private items are visible: 01:03, … [Resolve]" |
| No sign-off for this plan | final render, share | "Changed since sign-off: … [Review]" |
| Missing licence | final render, share | existing lint |
| Conformance failed (G/A rows) | sign-off (second confirmation) | "Preview and render differ in scenes s05, b2 [See frames]" |

Render failure states in the queue:
- **compile problems** (link to the clip);
- **overlay page error** (the page's error text plus "Open clip");
- **ffmpeg failure** (last stderr lines, folded);
- **join check failed** (`STUDIO_RENDER_JOIN_CHECK`, with the parts named);
- **audio timeline guard**;
- **cancelled**;
- **file missing** (`missing: true`);
- **disk full** (free space shown).

Every failure keeps the job's `details` copyable and offers **Retry**. The
render runs again with `force` only for the failing parts if the cache
allows, otherwise in full. Each failure also offers "Ask the Assistant to
fix", which opens the Assistant with the job id; nothing is automatic.

## 10. UX details

### 10.1 Timeline model

**Lanes are derived and never stored.** They come from the tracks:

| Lane | Comes from |
| --- | --- |
| Video | `kind: "video"` |
| Overlays | `composition` clips other than Spark |
| Spark | `template: "spark"` |
| Captions | the compiled cues, read-only |
| Narration | `role: "narration"`/`"dialogue"` |
| Music | `music` |
| SFX | `sfx`, `ambient` and template cues |

Several tracks of one lane kind stack inside the lane (BrimLight's greedy
lane packing, as display only).

**Clip visuals:**
- the label;
- an anchor chain icon when `after`/`with`/`until` or mark anchors apply;
- a filmstrip for video and a waveform for audio;
- a duck envelope drawn on the music bed;
- a stale-asset hatch;
- an uncleared-take dot.

**Rulers and bands:**
- scene bands (`presentation.scenes`) with their Exact or Live state;
- chapter flags (from chapter cards);
- take marks on take clips (`say`, `spark`, `done…`, `wake-n`, `human:`);
- beats when clips carry `beat`;
- markers;
- comment pins.

**Trims** are in-point aware: a left trim moves `in` (or a mark anchor's
`offset`) and `at` together, which is what BrimLight lacked.

**Snapping targets, in priority order:**
1. playhead;
2. clip edges;
3. take marks;
4. narration word boundaries;
5. scene starts;
6. markers;
7. frame grid.

Snapping is visual: a guide line plus a label ("snaps to: said-1").

**Zoom** ranges from the whole video to single frames. It is remembered per
document (`AppViewState`).

### 10.2 Keyboard shortcuts

All are registered through `registerHotkey` and scoped to the focused
region. None fires inside text fields, and they are listed in the menu and
in a `?` sheet.

| Keys | Action |
| --- | --- |
| Space / K | play-pause / pause |
| J / L | play backwards / forwards (repeat: faster) |
| ← / → | one frame |
| Shift+← / Shift+→ | one second |
| ↑ / ↓ | previous / next edit point |
| Home / End | start / end |
| I / O | range in / out |
| Shift+L | loop range |
| Ctrl+B | split at playhead |
| Delete / Shift+Delete | delete / ripple delete |
| Alt+← / Alt+→ | nudge selection one frame |
| S | toggle snapping |
| M | add marker |
| C | comment at playhead |
| F | fullscreen preview |
| Alt+1 … Alt+5 | Story, Edit, Media, Review, Export (Ctrl+1 … 9 select tabs) |
| Ctrl+F | find in project |
| `+` / `-` | timeline zoom |
| Shift+Z | fit |
| Ctrl+Z / Ctrl+Shift+Z | undo / redo (§5.4) |
| Ctrl+H | history |
| F6 | cycle tab strip → mode row → bin → preview → timeline → inspector |
| `?` | shortcut sheet |

Proposals have no accept shortcut: acceptance is a deliberate click.

### 10.3 Inspector

The inspector is contextual, in sections that fold:

| Selection | Sections |
| --- | --- |
| Clip | Source (asset, in/out, anchor), Placement (at/after/with/until), Fit and focus, Transform and keyframes, Camera (keys over a mini curve; "Plan camera…" → `cameraPlan apply:false` → proposal), Stage, Effects (schema-driven from `pluginsDescribe`, with each param's limits and defaults), Transition in, Audio (volume, music flag, caption on/off) |
| Template clip | Params form from the template schema, "Detach to composition" |
| Scene | Title, shared, music (mute/duck/dB+fade), Exact/Live state, render this scene (draft) |
| Asset | Facts, licence, provenance (`assetsWhy`), clearance |
| Track | Role, mute, effects (bed, duck) |

The inspector edits through commands and shows the actor and time of the
last change for that object.

### 10.4 Performance (test laptop, VM)

- **Proxies** are 540p, near-lossless and 15-frame GOP, with `+faststart`,
  made once per take and shared with drafts.
  - The preview never decodes full-resolution takes; pause-and-zoom uses the
    proxy at 2× zoom.
  - A future 1080p proxy tier is an open question.
- **Decoders:** the pool cap (4 on the test laptop, 3 on the VM) plus preload
  windows. Hardware decode follows the WebKitGTK/GStreamer path. Where a
  machine has no hardware decode (the VM, virtio-gpu), a **half-rate** mode
  (15 fps display, audio unaffected) is offered automatically when dropped
  frames exceed 5 % for 3 s.
- **Overlays** run at format size: 1080p pages cost GPU memory. At most 6
  live, and paused pages keep their last frame.
- **Tabs:** only the active tab has an engine; background tabs keep a poster
  and their document state (§1). Switching back to a tab is a warm
  reopen: the proxies and overlay pages come from the cache, so it is held to
  the same first-frame budget as opening Edit. 4K formats preview at half
  scale with a notice.
- **Lists:** thumbnails and waveforms are server-made sprites and peaks
  (cached by content key). No canvas decoding of video in the timeline.
  Virtualised clip rendering is used beyond 300 visible clips.
- **Budgets:**
  - Edit mode open to first frame ≤ 1.5 s (test laptop) and ≤ 3 s (VM) with
    proxies ready;
  - the timeline at 60 fps while scrubbing;
  - no main-thread task > 50 ms during playback (long-task observer logged
    via `this.log`).
- **Server:** every new path is async (`node:fs/promises`, `writeJsonAtomic`,
  `withFileLock` for proposals). Jobs reuse the serialized queue and cancel
  through `AbortSignal`.

### 10.5 Responsive, accessible and themed

- **Size classes** follow §2. The workspace uses the shared split layout,
  whose panels become drawers and sheets on tablet and phone. The app never
  needs more than 320 px for review. Editing below 600 px is limited to the
  compact timeline and the inspector sheet. It is checked at 390, 800 and
  1200 px, and at 200 % zoom (`tests/ui/eval/responsive-check.js`).
- **Accessibility:**
  - The playhead is a `slider` with `aria-valuetext` ("1 minute 12 seconds
    of 9 minutes 3").
  - Lanes are labelled groups; clips are focusable buttons named "Video
    clip take s04, 41.2 to 47.0 seconds, anchored after s03". Arrow keys
    move between clips, and `Enter` opens the inspector.
  - Every agent change is announced politely, and renders are announced
    when they finish or fail.
  - Captions can always show in the preview.
  - Lane and attribution colours always come with an icon or text.
  - The `data-contrast` high-contrast token set is honoured.
  - Orca reads the transport and timeline.
- **Theming:**
  - Studio uses only `--os-*` tokens and the kit classes.
  - The preview frame's surround is `--os-scrim-color` in every theme, so
    judging colour does not depend on the theme.
  - Lane colours are component tokens derived from OS tokens
    (`--studio-lane-video: var(--os-accent)`, others from the shared chart
    categorical tokens; confirm they exist, otherwise define them once in
    `themes.css`, never as literals).
  - Orion, Silk (Mac look), Slate (Windows look) and Yaru change only the
    shell-owned chrome (title bar height, window buttons), and Studio's
    layout follows `--os-ux-tb-height`. It is verified in light and dark,
    Orion and Slate at minimum.
- **Reduced motion:**
  - It follows the one switch (`data-reduced-motion` or the system
    preference).
  - The timeline jumps instead of auto-scrolling smoothly, attribution
    outlines are static, and transport fade-outs are disabled.
  - Hovering a transition does not play its motion preview.
  - Opening a project never autoplays.
  - Video playback is content and still plays when asked.

## 11. Documentation placement and manifest entries

**Where this spec lives.**
- App spec §5 keeps an app's *guides* (purpose, usage, workflows, safety,
  development for people and agents) in the app's `docs/`.
- AGENTS.md keeps general OS and architecture documents in `project/docs/`.
- This is a design specification that extends an architecture spec, so it
  sits beside that spec in
  `project/docs/architecture/design/subsystems/web-runtime/apps/`, and the
  engine spec links it from §8 and §14.

**Guides needed when phases ship** (canonical app guides in
`subsystems/web-runtime/apps/studio/docs/`):
- `preview.md`: watching, Exact versus Live, what is approximated, fullscreen
  and share. Linked from `docs/index.md`.
- additions to `workflows.md`: agents using `previewPlan`, `frameState`,
  proposals and `previewConform` in the loop instead of draft-render-and-look.
- additions to `usage.md`: the timeline, markers and redaction editing.
- update `index.md` "What works today" / "Not yet" (drift 6).

**Manifest.** No new `project/docs/ai-agent/manifest.json` topic is needed:
the existing `agent.studio` topic (`video-and-presentations.md`) covers
Studio. Its text gains one line pointing to
`org.appmage.Studio/preview` once that guide exists. App guides are
published by `just agent-catalogue`, not listed in the manifest.

## 12. Risks

| Risk | Mitigation |
| --- | --- |
| WebKitGTK `<video>` seek precision or `requestVideoFrameCallback` support differs from expectations | Measure in Phase 1 week 1; fall back to `seeked` + one rAF; frame mode for the check |
| Many overlay iframes at format size exhaust GPU memory on the VM | live-page cap, paused pages, half scale, Exact parts |
| CSS `backdrop-filter` blur inside transformed layers looks different from the frosted ffmpeg box | redaction is judged by coverage (R), not look; share bundles burn the real filter |
| The approximate mix misleads level judgement | the meter labels it; "Make exact mix" is one click; sign-off checks the audio key has an exact mix |
| Drift between JS forms and ffmpeg expressions | unit agreement tests (§6.6 step 6) in the same files; conformance frames |
| `build-cut` overwrites UI edits | generator-owned mode with proposals (§2.8); Q3 |
| Proposal rebases go stale under heavy agent activity | `test` ops, per-path conflict listing, small proposals (one intent each) |
| Portal storage cost and retention for share bundles | 540p bundles with used ranges only, expiry deletes objects, per-account quota (Q2) |
| OCR false negatives on private data | human clearance stays the gate; OCR only proposes |
| 0.3 time (three weeks) | 0.3 scope is the player, conformance v0, fullscreen, Exact parts and the read-only timeline; the rest is explicitly later |

## 13. Open questions

1. **Q1 Share audience.** Is "signed-in account members only" enough for
   0.3+1, or do you want anonymous expiring links from the start?
   Recommendation: account only first, links second.
2. **Q2 Hosting.** Can share bundles live in portal R2 storage, and with what
   quota and retention? The default proposal is 7 days, a 2 GB quota per
   account, and deletion on revoke.
3. **Q3 Generator-owned cuts.** Should a scene-script generator keep `build-cut` as the
   owner of the presentation, with UI edits as proposals to scene scripts
   (proposed for now)? Or should clips gain a `tuned` flag that `build-cut`
   preserves, which honours engine spec §7.2 fully but makes scripts and
   document diverge?
4. **Q4 Where sign-off and clearance live.** In the Studio Document (history
   entry and asset fact, as proposed, so standalone documents work), or only
   as Projects task state, which requires every video to have a task?
5. **Q5 Agent edits while you watch.** Should the Assistant's edits be
   proposals by default while the document is open (proposed), or applied
   directly with Undo (faster, noisier)?
6. **Q6 Sign-off and autonomy.** Sign-off is human-only, so overnight
   autonomous runs can make drafts but not finals. Is that right, or do you
   want a per-document delegation ("the Assistant may sign off drafts of
   this cut")? A delegation would bend the app spec's human-only rule.
7. **Q7 Cloud vision for privacy.** Keep it off by default (proposed)? It
   catches more, but sends raw frames to a provider.
8. **Q8 Shared split layout.** Studio needs a resizable split layout, and
   the guidelines want it shared. Who builds it: Studio's Phase 3 work in
   `app-shell/` (proposed), or a separate shell task first?
9. **Q9 1080p proxies.** Is 540p enough for judging UI text in screen
   recordings, or do you want an optional 1080p proxy tier (more disk, more
   decode) on the test laptop?
10. **Q10 Manual editing in 0.3.** Under the parity rule, 0.3 ships the
    preview and a read-only timeline with editing still only through agents
    (recorded as a gap). Do you want the minimal manual editing slice in 0.3
    instead (§8, "0.3 scope at a glance")? It costs conformance v0 and
    Exact parts.

### 13.1 Decisions (2026-12-10)

The recommendations were accepted:

1. **Share audience:** signed-in account only first; expiring links later.
2. **Hosting:** only the latest bundle per project is kept, deleted after 30 days or on revoke.
3. **Generator-owned cuts:** clips gain a `tuned` flag that `build-cut` preserves, so manual and Assistant edits survive a rebuild (engine spec §7.2).
4. **Sign-off and clearance:** they live in Projects (engine spec §7.1); the Studio Document references them.
5. **Agent edits while you watch:** proposals by default while the document is open; applied directly when it is not.
6. **Autonomy:** a person can delegate sign-off for a named cut to a named person or agent, logged.
7. **Cloud vision for privacy:** off by default; local scan only.
8. **Shared split layout:** built by Studio's work in the shared app shell, so other apps reuse it.
9. **Proxies:** 540p only; exact cached parts cover the rest.
10. **Manual editing in 0.3:** yes, a minimal manual slice (trim, reorder, caption text, mark moves). Read-only timeline polish is cut to make room; conformance v0 stays. Exact cached parts may slip past 0.3 if needed.

Also queued: shot lists, take setup and teardown become Studio commands with manual controls, after the preview.

Later decision (2026-12-12): Studio is tabbed, one tab per open project, with
the modes inside each tab and a Home tab (§1). It replaces the earlier "no
project tabs" recommendation.
