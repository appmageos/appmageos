---
title: Browser Engine Review (December 2026)
description: Measured state of the WebKitGTK-based Browser, causes of sluggishness, the WebRTC gap, engine alternatives and a phased recommendation for 0.3.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: planned
status: active
---

# Browser Engine Review (December 2026)

The question was whether WebKitGTK is the wrong engine. It feels sluggish, has no
WebRTC on Arch, and is weaker than Chrome. In 0.3 the Assistant and people will
share the Browser.

**Short answer:** keep WebKitGTK for the OS and first-party apps. Fix our
integration now. Build our own WebKitGTK for WebRTC and the font fix. Decide on
a Chromium-based Browser only after that build is measured.

Most of the sluggishness we measured was ours or fixable without changing
engines. The rest is the engine's: memory, the long tail of site compatibility,
and missing APIs.

## 0. Test setup and limits

- Measured on a dev VM: WebKitGTK 2.54.3 (Arch), GStreamer 1.28.9,
  6 vCPU, 8 GB RAM and virtio-gpu (no VA-API), running on a Ryzen 5 3550H laptop.
- The Browser was driven through `OsBrowserRpc` (`openTab`, `evaluateJs`,
  `listTabs`, `closeTab`) by a harness that reads Navigation/Paint Timing,
  `/proc/<pid>/smaps_rollup` PSS and `/proc/<pid>/stat` CPU, and paces a 4 s
  `requestAnimationFrame` scroll.
- The host was shared with other work. Its load average was 14-18 for most of
  the session, so wall-clock times are noisy. CPU-seconds of the tab process are
  the more reliable number.
- Gmail and Docs ran signed in to a test account. Only timings were read.
- **There is no same-hardware Chrome baseline yet.** The host-side reference run
  was stopped after host memory pressure made earlyoom kill the VM. A downloaded
  Chromium build was not run inside the VM. A same-VM Chromium
  baseline is still owed (section 7).

## 1. Measurements

### New-tab readiness contract (2026-12-13)

The plus button and Ctrl+T should focus the address immediately and show
an interactive local search page. Baseline plus-to-search medians were
218.5 ms on the remote test VM and 257 ms on the test laptop. Two already-loaded controls on the test laptop
took 11 and 13 ms to show at a cost of about 51–53 MiB apiece.

Allow one hidden start page per visible Browser window after a recent
normal memory sample and only with Memory saver off. Use the window's
ordinary content-tab creation path with the same private setting. A spare
has no entry in the strip, account sync, controller, history, saved session
or recently closed tabs. It makes no speculative external icon requests.
Populate shortcuts from current history only when the page becomes visible.

Only a foreground request for a fresh local start page can take a spare,
after confirming its exact internal address, hidden state and usable search
field. Preserve the native tab identifier and perform one normal switch.
Explicit URLs, popups, restored IDs and background opens retain their own
navigation. Never wait for a spare. Close an invalid spare, or one whose
window closes or loses memory headroom. Measure warm hits separately from
cold misses, including address focus and any memory overhead.

### Toolbar and page boundary (2026-12-13)

The page begins exactly at the visible toolbar's bottom border, or the
bookmarks bar's bottom border when present. Commit 81327163 applied
the shared toolbar minimum from 7c9412b6. Its height depends on text
size. The older fixed 104/76 allocation (891c2b40) no longer matched.
On the remote test VM the bottom edges were 124.6875 and 96.6875 CSS pixels.
The header viewport stayed at 104 when the spacer changed to 76.

Use whole logical pixels for the toolbar, respecting the shared minimum.
Observe the header and both bars for changes and report only changed
positive bottom edges, including initial attachment and font changes.
CSS and GTK coordinates are both logical pixels. Do not multiply by DPR.
The header and tab stack occupy adjacent rows of one vertical GTK box.
The header row sets the height. Its WebView fills the row without
contributing its natural height. A direct child stayed at 125 when asked
to shrink to 97 on the remote test VM. Measure synchronously on DOM attachment via
MutationObserver, since WebKit defers ResizeObserver during transparency. Fullscreen hides the header without resetting its measured
height. Link status stays an overlay and transient panels stay separate.
Remember the last measured height in process memory separately for normal
and private windows. Private windows always start with bookmarks visible,
so only their first measurement can update their seed. Never store a URL.
At first map, apply the matching seed before revealing the rows. Always
correct it on measurement. Without a seed, keep both rows transparent
while WebKit measures the first layout. Reveal
them together after requesting the measured size, before GTK paints.
If the bridge fails, warn and expose the recovery UI after five seconds.
Log map-to-reveal separately from time to actual measurement at debug
level. Target a cold reveal within 600 ms and a warm reveal under 50 ms
with a correction of at most 2 px for unchanged settings. Do not log URLs.
Verify the DOM border meets the first page pixel and the content height
changes by exactly the opposite amount for a bookmark toggle. Test normal
and private windows, restored and maximized, at DPR 1 and 2.
The internal overlay viewport may exceed its row. GTK clips it to that
row. Check rendered pixels and hit targets on both sides of the boundary.

### Tab selection

Ordinary Browser switches keep the strip and its rows mounted. Change
only the old and new buttons' selection and roving tab index, keeping
the selected button in view. Fall back to rendering the strip for a
missing or filtered row or a structural change. App shells opt in via
`updateTabSelection(previousId, nextId)`. The default still renders all
tabs. Keep UI registration, selection notifications, document editing,
discard recovery and native switching synchronous.

Coalesce session persistence and Browser controller publication for rapid
switches into a deferred write of the latest state. Never write a private
session. Flush pending selection before unload and cancel stale work when
closing or destroying a window. Compare row identity, synchronous handler
time and time to the second visible page frame on the same ten local tabs.

### 1.1 Load time and memory per tab (Browser, one new tab per site)

Run 1 used the stock fontconfig and no sandbox. Run 2 used the sandbox and the
font fix under heavier host load.

| Site | FCP run 1 | load run 1 | FCP run 2 | Tab PSS (run 1 / run 2) |
|---|---|---|---|---|
| www.wikipedia.org (portal) | 8.6 s | 8.6 s | 6.0 s | 283 / 253 MB |
| Gmail (signed in) | 1.9 s | 15.1 s | 4.2 s | 597 / 452 MB |
| Docs list (signed in) | 2.8 s | 7.2 s | 4.9 s | 317 / 304 MB |
| YouTube home | 1.4 s | 4.2 s | 6.9 s | 515 / 526 MB |
| GitHub repo page | 2.6 s | 4.0 s | 2.2 s | 211 / 215 MB |
| BBC News | 1.0 s | 1.7 s | 1.9 s | 351 / 279 MB |
| Excalidraw (SPA) | 2.6 s | 3.8 s | 6.7 s | 119 / 124 MB |
| en.wikipedia.org/wiki/Linux | - | - | 1.7 s | 146 MB |

- **Totals:** with 8 tabs open, all WebKit processes plus the shell came to
  3.0-3.1 GB PSS.
  - The desktop's own surfaces (desktop, panel, overlays and the Browser chrome)
    cost about 600 MB in 6 web processes of 55-115 MB each.
  - The shell process is about 95 MB, and the Browser's network process 70-90 MB.
- **Idle CPU:**
  - The Gmail tab kept using 50% of a core while idle; YouTube home used 86%
    right after load.
  - The BBC tab used 67-75% while idle, mostly ad and measurement iframes.
  - The network process used 18-28% while Gmail and BBC were open.

### 1.2 Scrolling (4 s, 40 px per frame)

| Site | fps | p95 frame | frames over 33 ms |
|---|---|---|---|
| Docs, Excalidraw, WebRTC sample | 60 | 18-20 ms | 0-1 |
| YouTube, Wikipedia | 57-58 | 19-21 ms | 1-3 |
| GitHub | 47 | 46 ms | 22 |
| Gmail | 49 | 40 ms | 14 |
| BBC News | 18 | 201 ms | 44 |

- Smooth pages stay at 60 fps.
- Heavy pages jank while their web process is busy with script, as BBC shows.
- The shell process itself used 10-16% CPU during every scroll. That is the
  compositing of the browser window plus our chrome WebView.

### 1.3 Video

- YouTube Big Buck Bunny 1280x720 played through MSE: 312 frames in 7.8 s, 31
  dropped (10%). This used software decode, because the VM has no VA-API.
- On the test laptop, GStreamer reports AMD Radeon VA-API decoders for H.264, HEVC
  and VP9 (`vah264dec`, `vah265dec`, `vavp9dec`) and no `vaav1dec`.
  Decoder availability alone does not establish which decoder a tab used.
- On the test laptop, a synthetic 10 s 1080p30 VP9 WebM over loopback HTTP
  stopped after two frames even with all 10 s buffered. The same bytes
  reached the end as a Blob. This is separate from decoder availability.

#### HTTP video acceptance

[WebKitGTK 2.54.3 pipeline selection](https://github.com/WebKit/WebKit/blob/webkitgtk-2.54.3/Source/WebCore/platform/graphics/gstreamer/MediaPlayerPrivateGStreamer.cpp#L3563-L3569)
uses playbin3 for Blob, Media Source Extensions and MediaStream. Ordinary
HTTP uses legacy playbin unless `WEBKIT_GST_USE_PLAYBIN3=1`. Evaluate
the switch in the shared `appmage-web-shell.conf` environment installed by
both the image build and live sync. Cover the desktop shell and the
standalone Browser. Keep the sandbox and decoder priorities unchanged.

Require the same VP9 bytes to reach the end with byte-range support.
Compare servers without ranges against the existing backend. Check VP8,
segmented VP9 via Media Source Extensions, audio-only playback, repeated
seeks and five minutes of playback with browser memory samples. Do not
enable this across the shell if a previously working control regresses.
Remove the override when the packaged WebKit defaults to playbin3 for
ordinary HTTP and passes the same playback checks without it.

**Test laptop results, 2026-12-13.** Keep the packaged defaults. With playbin3,
range-capable VP9 reached 300/300 frames and 9,000/9,000 in five minutes.
Browser service PSS measured 114 MiB before playback, 387 MiB near the
end and 123 MiB after close. Segmented VP9, VP8, Opus and 16 seeks passed.
However, VP8 with a known length and `Accept-Ranges: none` stalled before
the first frame. Omitting that header and ignoring range requests produced
media error 4. Both VP8 controls reached 300/300 with the default pipeline.
Chunked VP9 without a declared length finished with either pipeline.

In a temporary Browser-only control, WebKit processes inherited
`GST_PLUGIN_FEATURE_RANK=vavp9dec:0`. The same ranged VP9 stalled after
two frames at 33 ms, compared with 23 ms at default rank. This rules out
that setting as a fix. The user manager and Browser were verified clear
of the override after restoration.

**Buffering controls on the stock test laptop.** At 2,088,734 and 2,137,176 bytes,
both sides of the 2 MiB uridecodebin setting, immediate `play()` stalled
with either `auto` or `metadata` preload. The 3,639,128-byte original
stalled too. Slowing HTTP delivery with a known length let all 300 frames
play. With metadata preload, waiting for either `loadedmetadata` or
`canplay` before calling `play()` also worked. With automatic preload,
both event gates still stalled. A seek to zero after 1.5 s recovered
playback once. Assigning the current time back to itself on `stalled`
left all four trials at two frames through the observation window.
These results implicate buffering and timing. They do not identify a
specific engine defect. Avoid scripted retries that change site behavior.

The local reproducer uses a muted inline VP9 video served from loopback
with byte ranges. Immediate playback stalled at 40 ms with all 10 s
buffered and readyState 2. Delaying playback 1.8 s finished the clip.
Keep this case open for upstream investigation. No engine override shipped.

### 1.4 Web platform coverage (Browser tab, WebKitGTK 2.54.3)

| Area | State |
|---|---|
| WebRTC (`RTCPeerConnection`) | Missing: compiled out (section 3) |
| getUserMedia / getDisplayMedia | APIs present; no peer connection to use them with |
| WebAuthn / passkeys (`PublicKeyCredential`) | Missing; no runtime feature to enable in this build |
| EME / Widevine (`requestMediaKeySystemAccess`) | Missing: Netflix, Disney+ and Spotify web will not play |
| WebCodecs | Present; H.264, VP9 and AV1 decoders report supported |
| MSE, MediaRecorder | Present |
| Codecs (canPlayType) | H.264, HEVC, VP9, AV1, Opus, AAC all "probably" |
| WebGPU | Off in the Browser; on but non-functional in app views (no GPU process) |
| File System Access pickers | Missing (same as Safari) |
| `navigator.storage` | Was missing; **now enabled** (section 2.4) |
| Service workers, Notifications, CompressionStream, ViewTransition | Present |
| Push API, Web Share, Speech recognition, WebTransport | Off |
| PDF viewer | Present (pdf.js) |
| Downloads, print | Implemented in our chrome; open edge cases are tracked separately |

- User agent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like
  Gecko) Version/60.5 Safari/605.1.15`.
- Sites that sniff for Chrome treat us as Safari. Google services serve their
  Safari builds.

## 2. Causes of sluggishness in our integration, and fixes

### 2.1 Fixed today: web content ran without the sandbox (security)

- **What was wrong:** `appmage-desktop-shell.service` set
  `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1`. Commit 6e82cca8 (2026-07-02)
  added it for webcam getUserMedia (WebKit bug 274730). That bug is closed as a
  duplicate of the Camera-portal fix (244004). The commit assumed web content
  ran in a separate browser, but Browser tabs and remote web-app windows run in
  this shell process. So every web page ran unsandboxed.
- **Why it can be on:** the image already has everything the sandbox needs.
  - bwrap and xdg-dbus-proxy are installed, and unprivileged user namespaces
    work.
  - xdg-desktop-portal (gtk and wlr backends) and PipeWire are active.
  - WebKitGTK 2.54's launcher binds `/dev/video*`, `/dev/dri`, `/dev/udmabuf`,
    Pulse/PipeWire and fonts into the sandbox.
- **Fix:**
  - Removed the variable from the unit.
  - Added `bridge::bind_shader_cache_into_sandbox()`, which binds
    `MESA_SHADER_CACHE_DIR` into the sandbox so web processes keep the Mesa
    disk shader cache.
- **Verified live on the VM:**
  - Every WebKitWebProcess has its own mount and PID namespace.
  - Working sandboxed: desktop, panel, overlays, Settings, Browser tabs, YouTube
    playback, WebGL2 and the Mesa cache bind.
- **Still to verify:** the Camera app on real hardware.

### 2.2 Fixed today: font fallback (WebKit bug 315135)

- **What was slow:** the Wikipedia portal took 8.6-10.4 s to first paint, with
  the tab process CPU-bound the whole time.
- **What the instrumentation showed:** an `LD_PRELOAD` timer around fontconfig,
  on a host WebKitGTK 2.52 run, found this per web process:
  - FcFontMatch: 2,200 calls, 2.5 s.
  - FcConfigSubstitute: 2,283 calls, 1.6 s.
  - **FcFontSetMatch: 543,527 calls, 7.4 s**, plus one FcConfig created per
    call.
- **Why:** Skia's `SkFontMgr_fontconfig::onMatchFamilyStyle` runs `remove_weak()`.
  That calls `is_weak()` once per family name in the substituted pattern, and
  each call does an FcFontSetMatch. WebKit repeats the lookup per CSS locale;
  the portal uses about 350.
- **The real driver is the length of the alias list:** the stock Arch config
  expands `sans-serif` to 103 names (Arial 116, system-ui 132). The number of
  installed fonts barely matters: trimming 794 fonts to 418 changed nothing.
- **Fix:** `/usr/share/appmage/fontconfig/web-fonts.conf`, used as
  `FONTCONFIG_FILE` by the desktop shell and therefore by every web process it
  starts.
  - It keeps all stock rules except the long generic lists.
  - It adds short ones: Noto/DejaVu/Noto CJK/Noto Color Emoji, plus lang rules
    for SC, TC, HK, JP and KR.
  - The lists drop to sans-serif 12, serif 8, monospace 12 and Arial 19.
- **Matches are unchanged:**
  - Generic families: sans-serif, serif, monospace, system-ui.
  - Web names: Arial, Helvetica Neue, Times New Roman, Courier New.
  - Scripts: Devanagari, Tamil and emoji.
  - CJK now resolves to the right regional face. Before, every CJK lang fell to
    the KR face.
- **Measured on the VM (Browser tab, cold process):** CPU went from 10.6-17.6 s to
  5.9-7.5 s, and FCP from 10.5-16.2 s to 4.0-9.1 s.
- **What remains:** about 2,200 FcFontMatch calls at about 2 ms each. Removing
  them needs the WebKit-side cache, a ~25-line change in `FontCacheSkia.cpp`
  (section 6). That cache belongs in our own WebKitGTK build.

### 2.3 Found: the font cache is rebuilt after every boot

- `/var/cache` is a tmpfs. The `fc-cache` run in `mkosi.postinst` writes a
  `/var/cache/fontconfig` that is hidden at boot.
- *Update (0.3):* `/var/cache` is now a persistent subvolume on every
  persistent install, so the system and per-user fontconfig caches survive a
  reboot there. It is still a tmpfs in the live session. Where caches live:
  [where things live](../storage/user-home-persistence.md#0-where-things-live-the-one-table).
- So every user, and the first web process of a session, scans all 794 fonts
  again after each boot.
- **Fix (image change, not done):** generate the cache into a read-only `/usr`
  path at build time and add that `<cachedir>`.

### 2.4 Fixed today: `navigator.storage`

- WebKit lists `StorageAPI` and `StorageAPIEstimate` as stable but ships them off
  in GTK.
- The Browser now enables both; Excalidraw now sees a 1000 MB quota.
- Sites such as Docs offline, PWAs and editors feature-detect this API.

### 2.5 Remaining integration costs (not changed today)

1. **One process for the whole UI.**
   - The Browser's UI runs inside the desktop shell process, so any stall in its
     signal handlers stalls the whole desktop.
   - Phase 5 of the Browser work (a separate `shell --browser-mode` process) is still
     open. It is also the cleanest way to give the Browser its own environment
     and sandbox policy later.
2. **The chrome is a full WebView.**
   - The tab strip and omnibox are an AppBuilder page at
     `localhost:7070/browser` in their own web process (about 100 MB).
   - Every tab event is an `evaluate_javascript` round trip. Phase 1 of the Browser work
     batched these.
3. **Two network processes.**
   - The Browser uses its own persistent `NetworkSession`. App views and the
     chrome use the default one.
   - That is correct for isolation, but it costs about 70-90 MB more.
4. **Background tabs (re-measured 2026-12-08; idle discard added).**
   - **Hidden tabs are already throttled.** A background tab is an unmapped
     GtkStack child, so WebKit marks its page hidden (`visibilityState`
     "hidden"; a minimized window too). WebKitGTK 2.54 ships
     `HiddenPageDOMTimerThrottling` and `HiddenPageCSSAnimationSuspension` on.
     Measured with 8 tabs: background Gmail 0.4-1.6%, BBC 2.6-4.4%, YouTube
     1.4-2.5%, the rest 0-0.4% of a core. The 50-75% figures above were the
     *visible* tab: BBC in front used 17.6% plus 22% in the shell process
     compositing it; minimized, 4% plus 4%.
   - **What costs is memory.** Every hidden tab keeps its web process: 8 tabs
     were 2.43 GB of tab PSS, 3.2 GB in all.
   - **WebKitGTK has no freeze API.** `webkit_web_view_terminate_web_process()`
     is the only lever, so idle tabs are discarded. `WebKitMemoryPressureSettings`
     exists (since 2.34) but is a construct-only property of a `WebKitWebContext`;
     the Browser shares `WebContext::default()` with the desktop, so a per-tab
     memory limit needs the Browser's own context (natural in its own process,
     Phase 5).
   - **Policy revision, 2026-12-13.** On the remote test VM, nine hidden tabs
     reloaded after 11 minutes with no pressure. Median reload to first
     contentful paint was 637 ms. The same nine resident tabs reached
     their first animation callback in 26 ms. The two measures describe
     different stages of rendering.
     - Memory saver defaults off, even for profiles with a previously
       saved ten-minute interval. Explicit opt-in allows timed discard
       after 5, 10, 30 or 60 minutes hidden.
     - Otherwise the controller may request one least recently used tab
       across windows per reclaim or critical cooldown (6 or 2 seconds).
       Require current memory PSI (some avg10 ≥3% or full avg10 ≥2%) or
       available memory below the producer's reclaim threshold (20%,
       12% with healthy zram). A retained pressure level alone cannot
       trigger a discard. Never accelerate timers across windows.
     - Both paths protect the three most recently used tabs per window,
       including the active tab, plus pinned, Keep active, loading,
       playing audio, recording, sharing, WebRTC, fullscreen and downloading
       tabs. Recheck at dispatch. Native code must veto unsent edits or
       uncertain page state. Leave form data in the live view and never
       copy it into the session file. Resolve tied or missing activation
       times by tab order so only three recent slots are reserved.
     - Each isolated frame can signal a retention veto to its own native
       tab without sending values or origins. Cross-origin frames alone
       do not veto a discard. Keep an edited cross-origin document or a
       connecting or connected peer until top-level navigation. Restore
       vetoes on return from the page cache.
     - The chrome keeps title, favicon and URL, and the probe's scroll
       position; selecting the tab reloads it and scrolls back.
     - `HiddenPageDOMTimerThrottlingAutoIncreases` is enabled (growing timer
       alignment for long-hidden pages), and silent (muted or volume 0) media
       is paused while its page is hidden and resumed when shown, in every
       frame. Audible media keeps playing.
     - A language change no longer removes every page script of a tab (it
       dropped TLS-proceed and password scripts before); only the language
       script is swapped.
     - **Previous timed policy on the dev VM (same 8 sites + example.com):** after 10 min
       idle, 6 of 7 background tabs were discarded; Docs, holding a test
       draft, was kept (`unsaved-input`) and the active Gmail tab stayed. Tab
       PSS went from 2.43 GB to 0.97 GB and all WebKit processes plus shell
       from 3.2 GB to 1.84 GB (16 to 10 web processes); background tab CPU
       from about 8% of a core in total to 0.1%. A discarded Wikipedia tab
       came back on its URL and title at its old scroll position (3000 px). A
       muted video paused when its tab was hidden and resumed when shown.
5. **Settings to review:**
   - `HardwareAccelerationPolicy::Always` is correct.
   - `enable-page-cache` (back/forward cache) is on.
   - The `WebBrowser` cache model is set only on `WebContext::default()`. The
     Browser uses that same context, so it is fine.
   - `MultiProcessBackForwardCache` and `SiteIsolation` are off, as upstream
     leaves them.
6. **GPU process and WebGPU.**
   - WebGPU needs the GPU process, which never starts here.
   - Leave WebGPU off in the Browser until 2.56 is tested.

### 2.6 Measured, not changed: a covered Browser keeps drawing (2026-12-17)

**Decision, 2026-12-17:** the cost is the page's own animations; we don't pause covered pages. The `appmage-occlusion` plugin described below was built and tested, then left out of the product (source archived outside the repo). The measurements stay as the record.

Reported: with the Browser open, CPU stayed above about 15%, depending on the
active tab. Measured on a dev VM (6 vCPUs, virtio-gpu; Browser in its own
process; % of one core over 20-30 s):

| State | Tab web process | `shell --browser-mode` | Wayfire |
|---|---|---|---|
| Browser closed | 0 | 0 | 0.2 |
| Front, New Tab page | 0.7 (chrome) | 0.7 | 0.4 |
| Front, github.com (16 infinite SVG/CSS animations) | 79-84 | 12 | 5 |
| Front, os.appmage.online (16 infinite animations) | 54 | 6 | 4 |
| github.com, window minimized | 0.2 | 0 | 0 |
| github.com, on another workspace | 0 | 0 | 0 |
| github.com, covered by a maximized window | **64** | **13** | **10** |
| github.com, half covered, unfocused | 66 | 12 | 10 |

- **The chrome is idle.** The tab strip, omnibox, panels and New Tab page run no
  timers or animations when nothing happens. The cost is the visible page. A page
  with infinite animations is drawn at the display rate: WebKit's main thread
  restyles and repaints it on every frame (47% of a core for github.com), and the
  Browser process and Wayfire composite each frame. Epiphany costs the same: it
  does nothing about visibility itself and relies on WebKit and the compositor.
- **Minimized and other-workspace windows were already idle.** Wayfire stops
  frame callbacks to surfaces it does not draw, and WebKit waits for them.
- **Root cause: a covered window kept drawing.** Wayfire 0.11 keeps sending frame
  callbacks to a covered window. It subtracts only client-declared opaque regions,
  behind `workarounds/enable_opaque_region_damage_optimizations` (off), and our
  windows are transparent web views that declare none. It also never sends the
  xdg_toplevel `suspended` state, although it offers xdg_wm_base version 6.
  WebKitGTK 2.54 counts a suspended toplevel as not visible
  (`webkitWebViewBaseUpdateVisibility`: in a monitor, not minimized, not
  suspended), like GNOME and KDE compositors expect.
- **Fix: the `appmage-occlusion` Wayfire plugin**
  (`subsystems/wayfire-remote/src/occlusion/`).
  - It suspends a window that the overview lists and that is fully covered by the
    window geometry of listed windows above it on its output's current workspace.
    It also suspends every listed minimized window.
  - A window is suspended after 0.4 s hidden, so Alt+Tab or a drag never flips
    it. It is resumed at once.
  - It never suspends a window someone watches through a dock preview, overview
    card or per-window capture (`frame_renderer_t` marks it, `common/view-watch.hpp`).
    It also never suspends windows on an output while expo, scale, the switcher or
    a workspace slide is active.
  - It leaves other workspaces alone, since a remote session may stream them.
  - The page then sees `visibilityState` "hidden": rAF and CSS animations stop,
    and timers are throttled.
  - `appmage-occlusion/get-state` (IPC) lists the windows and their state.
- **Test:** `just test-occlusion-plugin`, in a headless Wayfire.
  - Probe windows report the state, and a real WebKitGTK page (MiniBrowser) with
    150 animated boxes is covered.
  - With the plugin, the covered page reports "hidden" and its web process drops
    from 81% to 0.3% of a core.
  - With `--plugin-ref HEAD` (no plugin), it stays "visible" at 82%.
- **Known limit:** a translucent window over another counts as covering it, so
  what shows through is the other window's last frame.
- **Follow-up outside this repo:** os.appmage.online runs 16 infinite animations,
  including `hm-shine` (an animated gradient that repaints the text). It costs
  about half a core while visible on the VM.

## 3. WebRTC

### 3.1 Why Arch has none

- **Arch builds with upstream defaults.** Its PKGBUILD for 2.54.4 passes no
  WebRTC flag.
- **WebKitGTK 2.54 turns WebRTC off by default.** `OptionsGTK.cmake` sets
  `ENABLE_WEB_RTC PRIVATE OFF`; "PRIVATE" only hides the option.
  `USE_GSTREAMER_WEBRTC` defaults ON, `USE_LIBRICE` ON.
- **Upstream switched backends after 2.54:**
  - "[WPE][GTK] Enable libwebrtc" landed on 2026-07-23.
  - "[GStreamer] Remove the GstWebRTC backend" landed on 2026-07-24.
  - On `main` (2.55.x), `ENABLE_WEB_RTC` follows `ENABLE_EXPERIMENTAL_FEATURES`
    and always means LibWebRTC.
- **Upstream plans WebRTC on by default in 2.56** (Igalia status, autumn 2026).
  2.56 is expected around March 2027.
- **The runtime setting is already on.** `enable-webrtc` defaults to false;
  our app views set it, and the Browser should too once WebRTC is built in.

### 3.2 Options

| Option | What | Risk |
|---|---|---|
| A. Rebuild 2.54.x with `-DENABLE_WEB_RTC=ON -DUSE_GSTREAMER_WEBRTC=ON -DUSE_LIBRICE=OFF` | GstWebRTC (webrtcbin, libnice, OpenSSL 3+) | Backend is deprecated and was removed upstream; "incomplete" per WebKit; enough for our own streams, weaker for Meet/Zoom |
| B. Build 2.55.x/main or the 2.56 betas with `-DENABLE_WEB_RTC=ON` | LibWebRTC (Chrome's stack) with GStreamer hardware codecs | Unstable branch until March; build is longer (libwebrtc) |
| C. Wait for Arch to ship 2.56 | Upstream default | Probably April-May 2027, after 0.3 |

- Recommended: **B for 0.3 if 0.3 is after February, otherwise A as a bridge.**
- Both ship the same way:
  - Package our own `webkitgtk-6.0` with the Arch PKGBUILD plus our flags (and
    the font patch).
  - Put it in our pinned package mirror, so the image installs our build instead
    of Arch's. This is cleaner than a sysext overlay of `/usr/lib`, because
    every WebKit consumer in the image (shell, greeter, MiniBrowser) must use
    the same libwebkitgtk.

### 3.3 Build cost and a free place to build it

- **Size of the build:** about 70 MB of source (xz), about 1-1.5 GB unpacked.
  - A Release build with no debug info needs about 6-10 GB of build tree and
    about 4 GB of RAM per compile job.
  - LFS rates 2.50 at 26 SBU at `-j8`, about 45-90 min on a modern 8-core
    machine. LibWebRTC adds roughly 20-30%.
- **GitHub Actions (free for public repos):**
  - Runner: `ubuntu-24.04`, 4 vCPU, 16 GB RAM, 14 GB SSD, 6 h per job, 10 GB
    cache per repo.
  - Inside an `archlinux` container on our pinned snapshot, `-j4` fits in RAM.
    Disk fits after the usual cleanup of the runner's preinstalled toolchains,
    which frees 20-30 GB.
  - Expected 2.5-4 h cold, under 1 h with a ccache restored from Actions cache.
  - A cold LibWebRTC build may get close to 6 h. If so, split it into two
    chained jobs: JSC and WebCore objects first (cache the build directory as
    an artifact), then the rest.
  - Needs a public repo (for example `appmage/webkitgtk-build`) that holds only
    the PKGBUILD and patches; the WebKit source is already public.
  - Output: a signed package uploaded as a release asset and pulled into our
    mirror.
- **A laptop dev host** (Ryzen 5 3550H, 21 GB RAM) has only 4-8 GB free while a
  dev VM runs. Do not build WebKit there alongside the VM.
- **Default:** GitHub Actions, as above.

### 3.4 Remote desktop without browser WebRTC

- In-OS remote viewing uses `RTCPeerConnection` in
  `MachinesConsoleView.js`.
- The server side (`appmage-streamd`, `remote-sessiond/media_worker.py`)
  already uses GStreamer `webrtcbin`.
- A native viewer is the robust path whatever the engine:
  - A small `appmage-stream-viewer`: gstreamer-rs `webrtcbin` →
    `gtk4paintablesink` (Arch `gst-plugin-gtk4`).
  - Signalling over the existing OSPortal worker protocol.
  - Opened as a native window or as a surface the Machines app embeds.
- Effort: about 1-2 weeks, reusing `appmage-streamd`'s webrtc and signalling
  code.
- Local VMs already have a native path (`spice-viewer`).

## 4. Engine comparison for an OS-default browser (December 2026)

| | WebKitGTK (ours, Epiphany) | CEF embedded in our shell | Chromium / ungoogled as separate app | Servo | Ladybird | Gecko |
|---|---|---|---|---|---|---|
| Site compatibility | Good; Safari-class; Google serves Safari builds | Chrome-class | Chrome-class | Poor for daily use (0.8, Nov 2026) | Alpha (Nov 23, 2026) | Firefox-class |
| WebRTC | Not in Arch build; LibWebRTC in 2.56 | Yes | Yes | No | Partial | Yes |
| DRM (Widevine) | No (no CDM path) | Possible, licensing hard | Chrome yes; Arch Chromium via component updater | No | No | Firefox yes |
| Passkeys (WebAuthn) | No in GTK | Yes | Yes | No | No | Yes |
| Memory per tab (measured / typical) | 120-600 MB PSS | Similar to Chrome | Chrome typical, not measured here | n/a | n/a | n/a |
| Embedding in our GTK4 shell | Native widget (today) | Off-screen rendering into a dmabuf texture (Linux shared-texture paint exists; `purego-cef2gtk` shows it in GTK4) or CEF top-level windows; we own input, IME, a11y, popups | None: separate window and process; we drive it via CDP | Rust crate embedding API, immature | None | No Linux embedding (no GeckoView); separate Firefox only |
| Our automation (`os-cfg ui`, Assistant `evaluateJs`) | Works today | Re-implement on CEF API or CDP | CDP (mature, what Assistant tools expect) | n/a | WebDriver | Marionette/BiDi |
| App windows, app scope, site permissions | Implemented (`app_scope.rs`, `site_permissions.rs`) | Re-implement | Chromium's own; policies via JSON | n/a | n/a | n/a |
| Image size | ~130 MB (libwebkitgtk 90 MB + JSC 38 MB) | +383 MB (Arch `cef` 158) | +250-350 MB | small | ~100 MB | +250 MB |
| Update burden | Distro or our build twice a year | CEF tracks Chromium about every 4 weeks; we rebuild or ship binaries | Distro package or Flatpak | High | High | Distro |
| Licence | LGPL/BSD | BSD (proprietary codecs need care) | BSD | MPL | BSD | MPL |

- **Notes on CEF:**
  - ANGLE's Wayland backend merged in May 2026, so CEF can run on Ozone/Wayland.
  - Embedding into our GTK4 widget tree still means off-screen rendering:
    Chromium paints into dmabufs and we import them as `GdkDmabufTexture`.
  - We would also write input, IME, accessibility, drag-and-drop and popup
    plumbing. That is 2-3 engineer-months to reach today's Browser feature
    level, plus a Chromium-sized update cycle every 4 weeks.
- **Notes on a separate Chromium app:**
  - It is the cheapest way to get full compatibility.
  - It does not share our chrome, app scope, permission UI, password manager or
    `os-cfg ui` surfaces.
  - The Assistant would drive it over CDP, which is reliable but a second
    automation path.
- **Servo and Ladybird** are not candidates for 0.3.

## 5. Recommendation and phased plan

### Phase 0: now (done today, on the VM; needs staging and commit)

1. The web process sandbox is back on. This is a security fix; do not ship 0.3
   without it.
2. Short fontconfig alias lists for web processes: about 2x less CPU on
   multi-script pages.
3. `navigator.storage` enabled in the Browser.
4. The Mesa shader cache is bound into the sandbox.

### Phase 1: 0.3 integration fixes (1-2 weeks, no engine change)

- Generate the font cache under `/usr` at image build (2.3). Half a day.
- Discard background tabs: done 2026-12-08 (section 2.5, item 4).
- Phase 5: the Browser in its own `shell --browser-mode` process. This
  isolates desktop stalls and gives the Browser its own environment and
  sandbox. 3-5 days.
- Set `enable-webrtc` and `enable-media-stream` on the Browser settings, ready
  for the new build. 1 hour.
- Verify the camera with the sandbox on real hardware (test laptop).
- Native WebRTC stream viewer for in-OS remote desktop (3.4). 1-2 weeks.

#### Phase 1b plan: the Browser in its own process (Phase 5)

Today a Browser window is a desktop-shell window: `desktop.rs` builds it on
`desktop-launch-app` and calls `browser::attach_browser_engine()`, so the
chrome WebView, every tab's signal handlers and the GTK compositing of the
page run on the desktop's one main loop (10-22% shell CPU while a busy page
is visible). `shell --browser-mode` already runs `browser::run()` standalone.

1. **Single Browser process.** `--browser-mode` registers the unique
   GApplication `org.appmage.Browser` (today `NON_UNIQUE`) with
   `HANDLES_COMMAND_LINE`. A second `shell --browser-mode --window-instance X
   --browser-url U` forwards its arguments over D-Bus and exits; the primary
   opens window X (or a tab in it). One UI process for all Browser windows,
   as Chrome does.
2. **Same chrome page and bridges.** `browser::run()` loads the same
   `/browser?windowInstanceId=...&startup=...&url=...` route the desktop
   builds, with `setup_window_bridge`, the token and `attach_browser_engine`,
   so `OsBrowserApp`, `BrowserControllerService`, `os-cfg ui` (`app:browser`
   surface) and transients (`shell:system_overlay` panels stay in the desktop
   process, positioned by the server) work unchanged.
3. **Its own unit and environment.** `appmage-browser.service` (user unit,
   `PartOf=graphical-session.target`) with the desktop shell's environment
   moved into a shared drop-in (`FONTCONFIG_FILE`, `XDG_CACHE_HOME`,
   `XDG_DATA_HOME`, `RUST_BACKTRACE`, GSK/Vulkan settings), so no caller
   re-derives it (the 2026-08-26 standalone test crashed on radv without
   them). Sandbox stays on. `Restart=on-failure`; a Browser crash no longer
   takes the desktop with it.
4. **Routing.** `DesktopAppRegistryService.launchApp("org.appmage.Browser")`
   runs `systemctl --user start appmage-browser.service` when needed and then
   the forwarding command, instead of emitting `desktop-launch-app`. Placement
   (`prepareLaunchPlacement`) and focus (`appmage/focus-view`) stay as they
   are: they key on the app id, not the process. Behind a setting first
   (`browser.process: "own" | "shell"`) so it can be switched back live.
5. **Then:** the Browser's own `WebKitWebContext`, built with
   `WebKitMemoryPressureSettings` (per-tab memory limit), and its own
   `enable-webrtc` once the WebRTC build lands.

Verification: a busy page (BBC) scrolling while the desktop panel clock and a
Settings window stay responsive; shell CPU no longer rises while the Browser
paints; `kill -STOP` of the Browser process leaves the desktop usable.

**As built (2026-12-08, dev VM).** Items 1-5 are in place, behind the
`desktop-behavior` key `browserProcess` (`"shell"` by default until the own
process is qualified on every machine; `"own"` routes Browser launches to it,
read at each launch, so it switches back live).

- `shell/src/browser_process.rs`: the primary instance (`--browser-mode
  --service`, `HANDLES_COMMAND_LINE`) and the launcher (`IS_LAUNCHER`, never a
  second Browser). A window is built as the desktop builds a Browser window;
  only `http://localhost:7070/browser` loads as chrome. Its own
  `WebKitWebContext` sets `WebKitMemoryPressureSettings`: a tab may use a
  third of RAM (768 MB-4 GB), caches are freed from 50% and 75%, and a tab is
  ended at 100% ("This page used too much memory").
- `appmage-browser.service` (`Type=dbus`, `BusName=org.appmage.Browser`, log
  `~/shell-browser.log`). The environment it shares with the desktop shell
  is one file, `systemd/appmage-web-shell.conf`, installed as
  `<unit>.d/50-appmage-web-shell.conf` for both units.
- `DesktopAppRegistryService.openInBrowserProcess`: `systemctl --user start`
  then the launcher; result `mode: "process"` so the dock and launcher do not
  open a second window in the shell. If the process cannot be reached, the
  window opens in the desktop shell.
- The desktop page carries location and not-responding reports for the
  shell's windows. In the Browser process the Browser's own page does this
  (`BrowserProcessBridge.js`), through a `browserProcess` handler that takes
  only those messages.

Measured on the dev VM, BBC home page visible, the same binary, 25 s windows:

| | desktop shell CPU, idle page | desktop shell CPU, scrolling | Browser process CPU, scrolling |
|---|---|---|---|
| `browserProcess: "shell"` | 19-24% | 16-22% | none |
| `browserProcess: "own"` | 0.2-1.9% | 0.3-0.7% | 13-22% |

With the Browser process stopped (`kill -STOP`), the desktop, the panel, the
Camera window and server RPCs all answered in 170-250 ms. A tab running a
20-second busy loop left the desktop and the Browser chrome answering in
220-290 ms. Checked live in own-process mode: reuse of the open window with a
new tab, New Window and Open With (both windows in the one process),
minimise then relaunch (shown and focused), idle discard, a download, the
password store, the location permission panel then a real position, TLS
proceed, and the Assistant's `browser.navigate` and `browser.page.scroll`.

Known gap: the not-responding report for a frozen Browser chrome goes through
another Browser window's page. With one window open, the local Wait / Reload
prompt still shows, but the server and the Assistant do not hear about it.

### Phase 2: own WebKitGTK build (2-3 weeks including CI)

- Public GitHub Actions repo that builds the Arch PKGBUILD with:
  `-DENABLE_WEB_RTC=ON`, the 315135 font cache patch (section 6), and WebAuthn
  checked.
  - Use LibWebRTC (2.55.x) if 0.3 ships after February; otherwise 2.54.x with
    GstWebRTC.
- Publish the package to our pinned mirror. The image picks it up through the
  normal package list.
- Gate: Meet, Jitsi and Teams calls; our remote desktop; the Browser checklist.
  Re-run this review's harness.

### Phase 3: decide after the Phase 2 numbers (early 0.4)

- If WebKit with WebRTC still fails the Assistant's or people's everyday sites
  (passkeys, DRM video, Google Workspace edge cases), add Chromium as an
  **optional separate browser app**. Use the distro package or Flatpak, with
  managed policies and CDP for the Assistant.
- Keep WebKitGTK for the OS shell, first-party apps and web-app windows.
- Do **not** embed CEF in the shell. The integration cost and the 4-weekly
  update burden are not justified while WebKit covers first-party surfaces and
  a separate Chromium covers the long tail.

**Should app windows and the Browser share the engine?** Yes for 0.3.

- First-party apps, web-app windows and the Browser should all stay on WebKitGTK.
  App scope, site permissions, `os-cfg ui` and the Assistant tools exist only
  there.
- Remote web apps that need Chrome-only APIs can later open in the optional
  Chromium app through `DesktopAppRegistryRpc.openUrl` routing.

## 6. WebKit patch outline for bug 315135

In `Source/WebCore/platform/graphics/skia/FontCacheSkia.cpp`,
`FontCache::createFontPlatformData` calls
`fontManager().matchFamilyStyle(familyName, skFontStyle)` for every
`FontPlatformData` cache miss. That cache's key includes locale, so the same
(family, style) is resolved hundreds of times. The fix:

- Keep a `HashMap<std::tuple<String, int weight, int width, int slant>,
  sk_sp<SkTypeface>>` on `FontCache`. Cache misses as null as well, because web
  CSS often asks for Segoe UI or BlinkMacSystemFont.
- Look up there before calling `matchFamilyStyle`.
- Clear the map in `platformInvalidate()` when fontconfig reloads.

This is what Shubham Kapoor proposed and Michael Catanzaro agreed to on the bug.
Upstream has no fix as of 2026-12-08.

## 7. Open measurements

- A same-VM Chromium baseline (load, PSS, Speedometer 3.1) needs approval to
  run a Chrome for Testing binary inside the VM, or an Arch `chromium` package
  in a dev image.
- Hardware decode and power on the test laptop (VA-API), and camera with the sandbox.
- Speedometer 3.1 in our Browser, on a quiet host.

## Sources

- Arch `webkitgtk-6.0` PKGBUILD 2.54.4: gitlab.archlinux.org/archlinux/packaging/packages/webkitgtk-6.0
- WebKit `Source/cmake/OptionsGTK.cmake` and `GStreamerChecks.cmake` (tags `webkitgtk-2.54.4`, `main`); commits "[WPE][GTK] Enable libwebrtc" (2026-07-23) and "[GStreamer] Remove the GstWebRTC backend" (2026-07-24)
- WebKit bugs [315135](https://bugs.webkit.org/show_bug.cgi?id=315135), [274730](https://bugs.webkit.org/show_bug.cgi?id=274730), 244004
- [Igalia and WebKit status update 2026](https://speakerdeck.com/mariospr/igalia-and-webkit-status-update-and-plans-2026)
- [Tauri WebRTC on Linux: why we ship Chromium](https://blogs.lupyd.com/blog/tauri-webrtc-video-calls-linux-cef/)
- [GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), [Actions limits](https://docs.github.com/en/actions/reference/limits)
- [BLFS WebKitGTK](https://linuxfromscratch.org/blfs/view/svn/x/webkitgtk.html)
- [Arch cef package](https://archlinux.org/packages/extra/x86_64/cef/), [ANGLE Wayland for CEF](https://phoronix.com/news/angle-merges-wayland), [purego-cef2gtk](https://pkg.go.dev/github.com/bnema/purego-cef2gtk)
- [Servo](https://en.wikipedia.org/wiki/Servo_(software)), [Ladybird alpha](https://www.omgubuntu.co.uk/2026/11/ladybird-browser-enters-alpha)
