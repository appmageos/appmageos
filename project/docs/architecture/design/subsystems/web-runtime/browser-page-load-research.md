---
title: Browser page-load speed research (WebKitGTK vs mainstream browsers)
description: Why os.appmage.online loads slower in the AppMageOS Browser (WebKitGTK 2.54.3 + libsoup 3.8.1) than in Chrome, what is under our control, and how to measure it.
guide: architecture
version: 0.1.0
last_updated: 2026-12-13
maturity: concept
---

# Browser page-load speed research

The question: os.appmage.online opens instantly in Chrome but feels sluggish in our Browser.
Slowness is acceptable only if we know exactly why and it is technically unfixable.

This report is research only. No product code was changed.

## 0. Summary

The gap is **not** in JavaScript or graphics throughput. Speedometer and MotionMark are within 2 %, and compile flags
barely matter. The measured cold load on the test laptop is a **request-scheduling and connection problem on WebKit's network
path**, made worse by **site-side startup work**. Two WebKit/libsoup behaviours are confirmed in source, and the
per-resource timings show both:

1. **libsoup opens a new TCP+TLS connection for every POST, even when an HTTP/2 connection to the same origin is
   already open** ([§2.1](#21-confirmed-every-post-gets-its-own-tls-connection-and-gets-queue-behind-it)). The site's
   four startup `POST /rpc` calls each paid connect+TLS. Same-origin GETs issued at the same moment
   (`ConsentManager.js`, 1 KB, TTFB about 60 ms) then took about 420 ms, because libsoup makes a GET wait for a
   connection that is still connecting. This is about 370 ms of the stock load event. Chrome multiplexes these requests
   on its one HTTP/2 connection.
2. **WebKit limits low-priority loads (images) to two at a time per host while the page is parsing, even over
   HTTP/2** ([§2.2](#22-confirmed-images-are-throttled-to-two-in-flight-per-host-even-on-http2)). In both builds, the
   15 above-the-fold images loaded in pairs from 213 to 590 ms, each needing a full round trip. Chromium's
   `ResourceScheduler` exempts origins that support multiplexing (HTTP/2 and HTTP/3).

The 0.55–0.9 s gap between the end of the HTML response and DOMContentLoaded (DCL) is mostly **site module-graph and
main-thread work**. WebKit adds to it because it has no off-thread script streaming and no persistent JavaScript code
cache ([§3](#3-the-html-end--domcontentloaded-gap-055-09-s)).

Chrome's "instant" feel adds four more things on top:

- QUIC/HTTP/3 on the first connection: Cloudflare publishes an HTTPS DNS record with `alpn="h3,h2"`;
- a learned preconnect and loading predictor;
- prerendering from the address bar;
- a spare renderer process.

None of these four exists in WebKitGTK ([§6](#6-closed-or-chrome-only-tricks)).

### Ranked lever table (summary; full table in §9)

| # | Lever | Expected gain (test laptop, cold) | Effort | Control | Confidence |
|---|---|---|---|---|---|
| 1 | Reuse the HTTP/2 connection for POST and stop GETs waiting on connecting sockets (libsoup patch) | 150–400 ms on load; removes 4 TLS handshakes | S–M | libsoup patch (upstreamable) | High (source + data) |
| 2 | Site: no startup POST RPCs, no duplicate scripts, no editor modules for anonymous visitors | 200–600 ms on DCL and load | S | site | High |
| 3 | Turn off or relax WebKit `ResourceLoadScheduling` for HTTP/2 origins (runtime feature toggle, then a WebKit patch) | 100–300 ms of image waterfall | XS to test, M to patch | shell setting / WebKit patch | High (source + data) |
| 4 | Site/CDN: edge-cache HTML, hashed immutable assets, bundle modules, Early Hints not useful for us (see §2.4) | 50–200 ms TTFB and revalidation | S | server/CDN | Medium |
| 5 | Address-bar DNS prefetch and preconnect; a prewarmed spare Browser web process | 50–150 ms on typed and new-tab navigations | S–M | shell / small WebKit patch | Medium |

Things that are **not** worth doing: removing the sandbox, chasing compiler flags, or HTTP/3. HTTP/3 is impossible
without a new libsoup QUIC stack; see §2.3.

## 1. Inputs and scope

### Sources inspected

- **WebKitGTK 2.54.3** release tarball (`webkitgtk-2.54.3.tar.xz`, sha256
  `2779c1b46f88762e8400650271ba14452dc4e30b37059981552d8b562b7d0862`, <https://webkitgtk.org/releases/>). In this
  report, `WK:` means a path inside it.
- **libsoup**, GNOME GitLab `master` at `a320c105a94dfb5e050e9cbda8f1450ec12632fd` (meson version 3.8.1). Our pinned Arch
  snapshot (`archive.archlinux.org/repos/2026/11/30`, from `mkosi.conf`) ships `libsoup3-3.8.1-1`. `SOUP:` means a path
  here.
- **glib-networking** `master` at `c099f2ab096df05a5ec626f83e77142e294fcf01` (2.90.1). The snapshot ships
  `glib-networking 2.90.1-1`, `glib2 2.90.2-1` and `gnutls 3.8.14-1`. `GN:` means a path here.
- **Epiphany** `main` at `4782fc55aebaa915c2438dc9c57c5bca91f8e5cd`.
- **Chromium** `main` at `3ac7e128c7f0677af0fc5e846b53014c5ccef8d4` (GitHub mirror).
- **Firefox** `main` at `4a6d5e67e2d8dc7efb009e2213ef8391d84ff784` (`mozilla-firefox/firefox`).
- **Our build:** `.runtime/webkit/b1b39cca496e/CMakeCache.txt` (2.54.3-1.5) and
  `mkosi.custom-packages/webkitgtk-6.0/`.
- **Our shell:** `subsystems/web-runtime/shell/src/browser.rs`, `browser_process.rs`, `bridge.rs`, `desktop.rs` and
  `spare_view.rs`.

### Measurements used

- **n=5 cold loads, test laptop, stock 2.54.3-1 vs tuned 2.54.3-1.5:**
  - load 1275 vs 1427 ms; FCP 462 vs 455 ms;
  - HTML responseEnd to DCL 553 vs 895 ms;
  - 55 resources; HTTP/2 throughout; a new TLS handshake on every cold load; connect about 42 ms.
- **Per-resource CSVs:** `{stock,tuned}-phases.csv` from those runs (not in the repo). The analysis below uses them directly.
- **Earlier runs:**
  - warm loads: WebKit's FCP was *earlier* than headless Chrome (107 vs 312 ms), but its load event was later;
  - the Chrome comparison used headless Chrome at DPR 1 against WebKit at DPR 2, on different machines and connection
    states, so it is not an attribution baseline (the runs' own report says the same).

The earlier ranked site experiments say connection reuse costs
"at most ~42 ms". The per-resource data contradicts that for POSTs and for the GETs queued behind them (§2.1).

## 2. Network stack: what libsoup/WebKitGTK does and does not do

### 2.1 Confirmed: every POST gets its own TLS connection, and GETs queue behind it

**Source:**

- `SOUP:libsoup/soup-connection-manager.c`, `soup_connection_manager_get_connection_locked()`:

  ```c
  need_new_connection =
          (soup_message_query_flags (msg, SOUP_MESSAGE_NEW_CONNECTION)) ||
          (soup_message_is_misdirected_retry (msg)) ||
          (!soup_message_query_flags (msg, SOUP_MESSAGE_IDEMPOTENT) &&
           !SOUP_METHOD_IS_IDEMPOTENT (soup_message_get_method (msg)));
  ...
  case SOUP_CONNECTION_IN_USE:
          if (!need_new_connection && http_version == SOUP_HTTP_2_0 && ...) return conn;
  ...
  case SOUP_CONNECTION_CONNECTING:
          ...
          /* Always wait if we have a pending connection as it may be
           * an h2 connection which will be shared. */
          if (force_http_version > SOUP_HTTP_1_1 && !need_new_connection && ...) return NULL;
  ```

- New connections are *prepended* to `host->conns` (`g_list_prepend`, same file). A GET that arrives while a
  POST-triggered connection is `CONNECTING` therefore meets that entry first and waits for it. It does not use the
  established HTTP/2 connection further down the list.
- WebKit never sets `SOUP_MESSAGE_IDEMPOTENT`. Grepping `WK:Source/WebKit` and `WK:Source/WebCore` finds no hit.
- `max-conns-per-host` is 6 (`WK:Source/WebCore/platform/network/soup/SoupNetworkSession.cpp`, the
  `SoupNetworkSession` constructor). Each POST therefore also consumes one of the six slots.

**Data** (stock CSV; the tuned build is the same):

| Request | Start | End | dns / connect / tls | TTFB |
|---|---|---|---|---|
| `POST /rpc` ×4 | 708–738 | 1077–1139 | connect 57–86, tls 35–57 **each** | 56–61 |
| `GET ConsentManager.js` ×2 | 709 / 713 | 1150 / 1135 | 0 (reused) | 59–73 |

A 1 KB same-origin script with a 60 ms TTFB took about 430 ms, and it finished just after the POSTs' connections
were done. The site's `core/HttpRpcClient.js` uses `method: 'POST'` (checked on the live site).

**Chrome:** HTTP/2 streams are multiplexed regardless of method. The "new connection for non-idempotent requests" rule
is an HTTP/1.1 retry-safety heuristic and has no reason to apply to HTTP/2. HTTP/2 has `REFUSED_STREAM` and `GOAWAY`
for safe retry (RFC 9113 §8.7, <https://www.rfc-editor.org/rfc/rfc9113#section-8.7>).

**Fix options:**

- **(a)** A libsoup patch: apply the non-idempotent rule only to HTTP/1.x connections, and prefer an `IN_USE`
  reusable HTTP/2 connection over waiting on a `CONNECTING` one. This is upstreamable; check the libsoup tracker first
  (<https://gitlab.gnome.org/GNOME/libsoup/-/issues>).
- **(b)** A WebKit patch that sets `SOUP_MESSAGE_IDEMPOTENT` on fetch/XHR POSTs. This is cruder: it also changes
  HTTP/1.1 retry semantics. Prefer (a).
- **(c)** Site side: don't issue four POSTs at DCL (§8).

Confidence: **high**. Verify with `G_MESSAGES_DEBUG=libsoup-http2` (it shows connection IDs `[C<n>-S<m>]`) and with the
`connectStart` of each POST in Resource Timing.

### 2.2 Confirmed: images are throttled to two in flight per host, even on HTTP/2

**Source:**

- `WK:Source/WebKit/NetworkProcess/NetworkLoadScheduler.cpp`:
  - `maximumActiveCountForLowPriority = 2`;
  - `HostContext::schedule()` delays any load with priority ≤ Low while two or more loads to that host are active;
  - `contextForLoad()` applies to every HTTP(S) host of a page in "Prioritized" mode. There is **no protocol check**:
    the HTTP/1.x tracking in that file is used only for main-resource preconnect.
- `WK:Source/WebCore/page/Page.cpp`:
  - `didStartProvisionalLoad()` enters `LoadSchedulingMode::Prioritized` when `resourceLoadSchedulingEnabled()`;
  - the mode stays on while the document is parsing, has pending async scripts, or has visible resources still
    loading.
- The preference is `ResourceLoadSchedulingEnabled` (`WK:Source/WTF/Scripts/Preferences/UnifiedWebPreferences.yaml`).
  Its status is `internal` and its WebKit default is `true`. Internal features are exposed through
  `webkit_settings_get_all_features()` (`WK:Source/WebKit/UIProcess/API/glib/WebKitFeature.cpp` maps
  `FeatureStatus::Internal`). The shell can therefore toggle it the same way it already toggles `StorageAPI` in
  `browser.rs`.

**Data:** in both CSVs, the 15 network-loaded images have a **maximum concurrency of 2**. They run back to back from
213 to 590 ms (stock) and 212 to 641 ms (tuned), each paying about 43 ms TTFB. On a multiplexed connection, they would
all have been requested at about 213 ms.

**Chrome:** `services/network/resource_scheduler/resource_scheduler.cc` (Chromium `3ac7e128`), in
`ShouldStartRequest()` and the delayable-attribute logic. A request to a server where
`HttpServerProperties::SupportsRequestPriority()` is true (HTTP/2 or QUIC) gets `START_REQUEST` immediately, unless
the slow-network experiment `delay_requests_on_multiplexed_connections` is active. The limit of 6 delayable requests
per host (`kMaxNumDelayableRequestsPerHostPerClient`) applies only to HTTP/1.x.

**Fix options:**

- Quick A/B test: disable the `ResourceLoadScheduling` feature in the Browser's shared `webkit6::Settings`, then
  measure. The risk is losing WebKit's "visible first" ordering on HTTP/1.1 sites.
- Proper fix (WebKit patch, upstreamable): skip `HostContext` throttling when the origin's last-seen ALPN is `h2`. The
  scheduler already records ALPN per origin in `updateOriginProtocolInfo()`, so this is cheap.

Confidence: **high**. The expected gain is 100–300 ms off the image waterfall. That moves `load`, and it moves
`spark-*` and hero visuals, not FCP.

### 2.3 HTTP versions, TLS, DNS and connection setup

| Item | WebKitGTK 2.54.3 / libsoup 3.8.1 / glib-networking 2.90.1 | Chrome / Firefox | Status |
|---|---|---|---|
| HTTP/2 | On by default: ALPN advertises `h2,http/1.1,http/1.0` unless there is a proxy or `SOUP_FORCE_HTTP1` (`SOUP:libsoup/soup-connection.c` `new_tls_connection()`; `soup-connection-manager.c`). The measurement saw h2 on every request. | Same | Confirmed |
| HTTP/3 / QUIC | **Absent**: no QUIC code anywhere in libsoup `master`. | Chrome: QUIC via `net/quic`, raced against TCP in `net/http/http_stream_factory_job_controller.cc`. Firefox: neqo, `netwerk/protocol/http/Http3Session.cpp`, with `network.http.http3.enable` and `enable_0rtt` true (`modules/libpref/init/StaticPrefList.yaml`). | Confirmed. Effectively impossible for us short term. |
| First-visit h3 | n/a | `os.appmage.online` publishes `HTTPS 1 . alpn="h3,h2" ipv4hint=… ech=…` (`dig HTTPS`, 2026-12-13), so a client that reads HTTPS records can use h3 on the very first connection. Firefox enables `network.dns.native_https_query` by default (prefs file above). Chrome also consumes HTTPS records (RFC 9460, <https://www.rfc-editor.org/rfc/rfc9460>). | Record confirmed; Chrome's use is likely, verify in `chrome://net-export` |
| TLS session resumption | Yes, in memory only: `GN:tls/base/gtlssessioncache.c`, 50 hosts, 10 min max age, up to 32 TLS 1.3 tickets. It is lost when the network process restarts. The measurement saw a full handshake on every cold load, which is expected with a fresh profile and network process. | Chrome and Firefox also keep tickets in memory; they keep their network process long-lived. | Confirmed |
| 0-RTT / early data | **No**: `GN:tls/gnutls/gtlsconnection-gnutls.c` calls `gnutls_init()` without `GNUTLS_ENABLE_EARLY_DATA`. | Firefox: 0-RTT for TLS 1.3 and h3. Chrome: 0-RTT on QUIC. | Confirmed |
| TLS False Start | **No**: no `GNUTLS_ENABLE_FALSE_START` (same file). It only matters for TLS 1.2; Cloudflare uses TLS 1.3. | — | Confirmed, irrelevant |
| Happy Eyeballs | Provided by `GSocketClient` (GLib), which libsoup uses for connects. | Chrome and Firefox have their own implementations. | Likely equivalent |
| DNS cache | `WK:Source/WebKit/NetworkProcess/glib/DNSCache.cpp`: 400 entries, fixed 60 s lifetime regardless of TTL. Below it is the system resolver (`GThreadedResolver`, then nss-resolve, then systemd-resolved with its cache). | Chrome uses its own async resolver and HostCache (`net/dns/host_resolver_manager.cc`), optionally DoH. | Confirmed. Our DNS was 0–2 ms in the data, so it is not a bottleneck. |
| `<link rel=dns-prefetch>` and `preconnect` | Both supported (`LinkPreconnect` is on when `ENABLE(SERVER_PRECONNECT)`, which `WK:Source/WTF/wtf/PlatformEnableGlib.h` sets). | Same | Confirmed |
| Preconnect on `load_uri` | Yes: `WebPageProxy::loadRequest` calls `preconnectTo()` in parallel with process launch (`WK:Source/WebKit/UIProcess/WebPageProxy.cpp`). | Chrome also preconnects predicted origins (§5). | Confirmed |
| `<link rel=prefetch>` | **Off**: `LinkPrefetchEnabled` is `testable`, default false. | On | Confirmed |
| Speculation rules (prefetch) | `SpeculationRulesPrefetchEnabled` is `stable`, default true. There is no prerender. | Chrome supports prefetch and prerender (<https://developer.chrome.com/docs/web-platform/prerender-pages>). | Confirmed |
| HTTP/2 priorities | Old RFC 7540 weights (`SOUP:libsoup/http2/soup-client-message-io-http2.c` `message_priority_changed()`), mapped from WebKit priorities in `WK:…/soup/ResourceRequestSoup.cpp`. | Chrome sends the RFC 9218 `priority` header (<https://www.rfc-editor.org/rfc/rfc9218>). | Confirmed; impact on Cloudflare unmeasured |
| Content encodings | gzip, deflate, br, zstd and dictionary transport (`SOUP:libsoup/content-decoder/soup-content-decoder.c`). The site serves zstd. | Same | Confirmed, not a gap |

### 2.4 Early Hints (103), Alt-Svc and NEL

- **Early Hints: not consumed by WebKitGTK.**
  - `NetworkDataTask::didReceiveInformationalResponse()` exists (`WK:Source/WebKit/NetworkProcess/NetworkDataTask.cpp`),
    but `soup/NetworkDataTaskSoup.cpp` never connects libsoup's informational-response signal. Its `g_signal_connect`
    list is `got-headers`, `wrote-body-data`, `authenticate` and so on.
  - Even on Cocoa, WebKit acts only on `rel=preconnect` from 103 (`LinkPreconnectEarlyHintsEnabled`).
  - Enabling Cloudflare Early Hints (<https://developers.cloudflare.com/cache/advanced-configuration/early-hints/>)
    helps Chrome and Firefox (`network.early-hints.enabled` is true) but not us.
- **Alt-Svc** (`h3=":443"`) is ignored, because there is no h3.
- **NEL / `report-to`:** Cloudflare sends these. WebKitGTK does not implement Network Error Logging, so it costs
  nothing.

### 2.5 Disk cache, revalidation and reload

- **NetworkCache:** `WK:Source/WebKit/NetworkProcess/cache/`, GIO channel I/O on GLib.
  - **Speculative revalidation and preloading** (`NetworkCacheSpeculativeLoadManager`) is **on by default on GLib**:
    `m_networkCacheSpeculativeValidationEnabled { true }` under `USE(GLIB)` in
    `WK:Source/WebKit/UIProcess/WebsiteData/WebsiteDataStoreConfiguration.h`.
  - **It turns itself off in power-saver mode.** `Cache::shouldUseSpeculativeLoadManager()` checks
    `LowPowerModeNotifier`, which on GLib is `GPowerProfileMonitor` (`WK:Source/WebCore/platform/glib/LowPowerModeNotifierGLib.cpp`).
    We ship power-profiles-daemon (`mkosi.conf`). In power-saver mode WebKit also adds
    `ThrottlingReason::LowPowerMode` to every page (`WK:Source/WebCore/page/Page.cpp`).
  - Check `powerprofilesctl get` on the test laptop before every benchmark.
- **Reload:** `webkit_web_view_reload()` passes empty options, so it revalidates every subresource. Our
  `0003-webkit-reload-expired.patch` changes this to `ExpiredOnly`, which matches Chrome's 2017 reload behaviour
  (<https://blog.chromium.org/2017/01/reload-reloaded-faster-and-leaner-page_26.html>). Reload is measured at
  1162 → 737 ms.
- **`Cache-Control: immutable`** is honoured for HTTPS (`WK:Source/WebCore/loader/cache/CachedResource.cpp`). The site
  sends it only for `/_ab/vendor/*`. `/assets/*` uses `max-age=14400`, and Cloudflare often answers it with
  `REVALIDATED`/`MISS` (§8).

## 3. The HTML-end → DOMContentLoaded gap (0.55–0.9 s)

### 3.1 What the timeline shows (stock CSV, ms from navigation start)

| Time | Event |
|---|---|
| 0–146 | HTML (23 KB, h2, TTFB 42) |
| 148–214 | All CSS and all top-level scripts, both classic and module. They are found early by the preload scanner (`WK:Source/WebCore/html/parser/HTMLPreloadScanner.cpp` handles `type=module`, `crossorigin`, `integrity` and `fetchpriority`). **Every first-party script has arrived by 214 ms.** |
| 148–492 | Cross-origin async script, gtag (`googletagmanager.com`). It runs as soon as it arrives, interrupting other work. |
| 213–590 | Image pairs (§2.2) |
| 322–367 | Fonts, including `bootstrap-icons.woff2` (134 KB) |
| ~462 | FCP |
| **645–691** | **Static imports of `StaticSiteEditor.js`** (Toolbar, SelectionManager, Inspector, EditorNotifier) and `/core/*.js`. They start **430 ms after** their parent module arrived. |
| ~699 | DCL (146 + 553) |
| 708–1150 | DCL handlers: dynamic `import(ConsentManager.js)` twice, plus 4 × `POST /rpc` (§2.1) |
| 1279 | Cloudflare RUM beacon; load follows |

### 3.2 Interpretation

1. **The module graph is gated by the main thread.** WebKit starts a module's dependency fetches from JSC's module
   loader. That is promise-driven (`ScriptModuleLoader`, plus JSC's builtin module-loader pipeline), and the promise
   jobs run on the main thread at microtask checkpoints. Between 214 and 645 ms the main thread was busy with:
   - HTML parsing and the inline scripts;
   - the synchronous `bootstrap.bundle.min.js` (80 KB raw);
   - the first style, layout and paint (FCP at 462 ms), with four stylesheets, three `@fontsource` sheets and the
     bootstrap-icons sheet;
   - gtag execution after 492 ms.

   So the imports started only at 645 ms. Chrome has the same dependency on the main thread, but with less work on
   it (§3.3). **Likely**: no WebKit trace has been taken yet, see §7.
2. **DCL then waits for that module graph.** Module scripts are deferred, and DCL fires only after they run. So the
   critical path is: parent arrives, the main thread frees up, imports are fetched (one round trip, about 45 ms),
   the modules run, DCL fires.
3. **The tuned build's larger gap (895 ms) has the same shape, shifted.** It is n=5 against n=5 on a real network,
   and the per-request network phases are identical, so this is main-thread variance or noise, not network. The
   build flags (`-flto=thin`, `_GLIBCXX_ASSERTIONS`) do not plausibly add 340 ms. Treat this as unexplained until it
   is traced (§7).

### 3.3 Site vs WebKit: who owns the gap

| Part of the gap | Owner | Evidence | Rough share |
|---|---|---|---|
| Editor modules (`StaticSiteEditor.js` and 5 imports, `/core/*`) load for every anonymous visitor and gate DCL | **Site** | HTML and CSV | 50–150 ms directly, plus their main-thread cost |
| Duplicate classic + module copies of `theme-switcher.js` and `site-common.js`; `ConsentManager.js` imported twice | **Site** (fixed, not deployed) | CSV rows doubled | 20–80 ms of main thread |
| Synchronous `bootstrap.bundle.min.js` at the end of `<body>`, no `defer` | **Site** | HTML | 20–60 ms parse and run in JSC per cold process |
| Four render-blocking font/icon stylesheets plus a 134 KB icon font | **Site** | HTML and CSV | Style and layout cost before FCP |
| Four startup POSTs, each a new TLS connection, plus GETs stalled behind them | **libsoup** (and the site for issuing them) | §2.1 | about 370 ms of `load` (after DCL) |
| Two-at-a-time image fetches during parsing | **WebKit** | §2.2 | 100–300 ms of `load`, and of when images appear |
| No off-thread script streaming or parsing; no persistent bytecode cache for web content | **WebKit** | §3.4 | about 20–100 ms on this page, more on heavy JS sites |
| Main thread shared with the shell UI process (only in `browserProcess: "shell"` mode) | **Ours** | §4 | Unknown; the test laptop measurements used `"own"` |

Rough conclusion: **about 60 % of the DCL gap is the site, about 30 % is WebKit's main-thread JS pipeline, and about
10 % is noise.** The **post-DCL gap to `load` is mostly libsoup and WebKit scheduling** (§2.1 and §2.2). These are
estimates; §7 shows how to replace them with a trace.

### 3.4 JavaScript pipeline: what Chrome does that WebKit does not

- **Script streaming** (parsing and compiling off the main thread while bytes arrive). Chrome does this in
  `third_party/blink/renderer/bindings/core/v8/script_streamer.cc`, for classic, async/defer and module scripts.
  Firefox has off-thread compile (`dom/script/ScriptLoader.cpp`, `mOffThreadCompilingRequests`) and
  `javascript.options.parallel_parsing`, which is true.
  **WebKit:** there is no equivalent in WebCore. `WK:Source/WebCore/bindings/js` and `html/parser` contain no
  streaming or background-parse path. JSC parses lazily, which partly compensates.
- **Persistent code cache.** Chrome stores V8 code cache in the HTTP disk cache after a script's second or third
  execution (`third_party/blink/renderer/bindings/core/v8/v8_code_cache.cc`; <https://v8.dev/blog/code-caching-for-devs>).
  Firefox stores a bytecode cache in the HTTP cache's alternate-data stream (`dom.script_loader.bytecode_cache.enabled`
  is true; `ScriptLoader.cpp`).
  **WebKit:** JSC's disk cache (`Options::diskCachePath`, `WK:Source/JavaScriptCore/runtime/OptionsList.h`) is a
  `Restricted` option that only the `jsc` shell uses (`jsc.cpp`). WebCore never uses it. Only JSC's in-memory
  `CodeCache` (`runtime/CodeCache.h`) is reused, and only within one web process. A cold process, such as a new tab or
  a process swap, re-parses everything. Adding a bytecode cache to WebKitGTK would be a large WebKit project: not
  practical for us.
- **Preload scanner:** both engines have one, so this is not a gap. Chromium's is
  `third_party/blink/renderer/core/html/parser/html_preload_scanner.cc`; WebKit's is `HTMLPreloadScanner.cpp`. Neither
  speculatively fetches the *static imports* of a module without `<link rel=modulepreload>`.
- **WebKit-specific traps for this site:**
  - WebKit does not ship `requestIdleCallback` (`RequestIdleCallbackEnabled` is `testable`, default false).
    Feature-detecting code falls back to `setTimeout`, which runs earlier and competes with loading.
  - WebKit's load event waits for every non-raw subresource, including dynamic `import()` module fetches started
    before load (`CachedResource::ignoreForRequestCount()` excludes only main, prefetch, beacon, ping, icon and raw
    fetch/XHR; `FrameLoader::checkCompleted()`).
  - Initial IntersectionObserver delivery before `readyState == complete` can be deferred by up to 2 s
    (`intersectionObserversInitialUpdateDelay`, `Document::scheduleInitialIntersectionObservationUpdate()`). Any
    `Document::scheduleRenderingUpdate()` cancels that timer, so during a real load it usually fires on the next
    rendering update. The site's scroll-reveal (`.hm-js .rv { opacity: 0 }`, revealed by an IntersectionObserver) makes
    this visible if it ever happens. Measure it (§7) rather than assume it.

## 4. Process model, sandbox and the shell

- **No prewarmed web process for the Browser.**
  - WebKitGTK enables the web-process cache (`setUsesWebProcessCache(true)` in
    `WK:Source/WebKit/UIProcess/API/glib/WebKitWebContext.cpp`, effective only with cache model `WebBrowser` →
    `PrimaryWebBrowser`, `WK:Source/WebKit/UIProcess/WebProcessCache.cpp` `updateCapacity()`).
  - Automatic prewarming is off: `m_clientWouldBenefitFromAutomaticProcessPrewarming { false }` in
    `APIProcessPoolConfiguration.h`, and `didReachGoodTimeToPrewarm()` returns early. The only prewarm entry point is
    `webkitWebContextPrewarmProcessForTesting()`.
  - With the sandbox on, a prewarmed process must also match the `WebsiteDataStore` (`WebProcessPool::prewarmProcess`).
  - Our `spare_view.rs` already prewarms for app windows, and states that the Browser never takes the spare.
  - Chrome keeps a spare renderer: `content/browser/renderer_host/spare_render_process_host_manager_impl.cc`,
    `SpareRenderProcessHostManagerImpl::WarmupSpare()`.
- **Lever:** a Browser-side spare `WebView` per profile session. It would be a hidden view on `about:blank` with the
  profile's `NetworkSession`, handed to the next new tab. Gain: the process-spawn cost (bubblewrap, seccomp,
  xdg-dbus-proxy and web-process init) on new tabs and typed URLs. **Unmeasured**; §7 shows how.
- **Sandbox:** always on in WebKitGTK 6.0. It can be disabled only with `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS`
  (`WK:Source/WebKit/UIProcess/glib/WebProcessPoolGLib.cpp`). Its cost is paid once per process launch, not per load.
  **Do not disable it**; prewarm instead.
- **Process model:** `browserProcess` defaults to `"shell"`
  (`system-ui-server/src/server/defaults/desktop-behavior.json`). In that mode the Browser's UI-process main thread is
  the desktop shell's, which also handles every navigation-policy decision (`connect_decide_policy` in `browser.rs`),
  IPC and DMA-BUF frame presentation. The test laptop runs used `"own"` (`appmage-browser.service`). Compare both modes before
  shipping a default.
- **What our shell sets**, compared with Epiphany:

| Setting | AppMageOS Browser (`browser.rs`, `browser_process.rs`) | Epiphany (`embed/ephy-embed-shell.c`, `embed/ephy-embed-prefs.c`) |
|---|---|---|
| Cache model | `WebBrowser`, set explicitly. The 6.0 default is already `WEB_BROWSER` (`WebKitWebContext.cpp` doc comment), so the code comment saying "default DocumentViewer" is stale. `desktop.rs` `set_cache_model` can switch the **global** model to `DocumentViewer` through `AppMageMemory` (no caller today). That would also disable the web-process cache. | Default |
| Network session | One persistent `NetworkSession::new(dir, dir)` per profile; data and cache in the same dir; ITP on | `webkit_network_session_new(profile, cache_dir)`, ITP from settings |
| DNS prefetch while typing | **None** | `webkit_network_session_prefetch_dns()` from `src/ephy-location-entry.c` `do_dns_prefetch()` |
| Memory pressure | Own context limit of RAM/3 (768–4096 MB), thresholds 0.5/0.75/1.0 | Defaults |
| Console | `enable-write-console-messages-to-stdout` on every content tab (`bridge.rs` `setup_webview_logging`): a synchronous write per page console message | Off |
| User scripts | Several `AllFrames` scripts at document start (language override, tab lifecycle, RTC guard, password manager) | One web-process extension |
| Hardware acceleration | `Always` | Policy from settings |

## 5. What fast open-source browsers do (portable parts marked)

- **Chromium:**
  - `chrome/browser/predictors/loading_predictor.cc`: `LoadingPredictor::PrepareForPageLoad()` learns, per host, which
    origins and subresources a page needs. It preconnects them through `content/public/browser/preconnect_manager.h`
    and prefetches them (`prefetch_manager.h`). It even prewarms the HTTP disk cache:
    `lcp_critical_path_predictor/prewarm_http_disk_cache_manager.h`.
    *Portable in part:* WebKit's speculative revalidation already does the per-page subresource learning (§2.5). The
    missing piece is **origin preconnect on navigation start and on address-bar typing**. That needs a small
    WebKitGTK API patch that exposes `NetworkProcess::preconnectTo` on `WebKitNetworkSession`.
  - `services/network/resource_scheduler/resource_scheduler.cc`: the HTTP/2 exemption (§2.2). *Portable as a WebKit
    patch.*
  - V8 code cache and script streaming (§3.4): *not portable.*
  - Spare renderer (§4): *portable as a shell-side spare WebView.*
  - Prerender from the address bar (<https://developer.chrome.com/docs/web-platform/prerender-pages>): *partly
    portable* as a hidden WebView prerender. That is heavy and has privacy and side-effect concerns. Defer it.
- **Firefox:**
  - Speculative connect from the address bar:
    `browser/components/urlbar/UrlbarUtils.sys.mjs` `setupSpeculativeConnection()` calls
    `Services.io.speculativeConnect`, implemented in `netwerk/protocol/http/nsHttpHandler.cpp` (`nsISpeculativeConnect`).
    *Portable* through the preconnect API above.
  - HTTP/3 and 0-RTT (§2.3): *not portable.*
  - Early Hints preconnect and preload (`network.early-hints.*` prefs): *not portable* until libsoup surfaces 1xx
    responses.
  - The old Necko network predictor (`netwerk/base/Predictor.cpp`) is absent at the commit checked. Only
    `network.predictor.enable-hover-on-ssl` remains in the prefs, so it is likely removed.
- **Epiphany:** DNS prefetch while typing (above), a single web-process extension, and an explicit cache directory.
  Everything else is WebKit defaults. *Portable:* DNS prefetch.

## 6. Closed or Chrome-only tricks

| Trick | What is public | Available to us? |
|---|---|---|
| QUIC to Google and Cloudflare, first connection via HTTPS records | Alt-Svc and HTTPS records are public standards. Chrome's QUIC stack is open source. | No: libsoup has no QUIC |
| Loading Predictor with learned origins and LCP critical-path prediction | Open in Chromium (§5). The training data stays local to the profile. | Partly: preconnect and DNS prefetch |
| Omnibox prerender and preconnect | Documented by Chrome (prerender-pages article) | Partly: preconnect yes; prerender is heavy |
| Spare renderer | Open | Yes, in the shell |
| Safari/CFNetwork: HTTP/3, 0-RTT, a shared long-lived connection pool, extra HTTP/1.1 preconnect (`ENABLE_ADDITIONAL_PRECONNECT_ON_HTTP_1X`, Mac-only in `WK:Source/WTF/wtf/PlatformEnableCocoa.h`), Early Hints preconnect | CFNetwork is closed; WebKit's Cocoa glue is open | Only the WebKit-side parts |

## 7. Diagnosis plan (test laptop)

Every step goes through `just run --instance <test-laptop>`, under a test reservation.

1. **Normalise the comparison.**
   - Run `powerprofilesctl get` and use `balanced` or `performance` (§2.5).
   - Use headed Chrome **on the test laptop**, at the same window size and DPR 2, against the Browser in `"own"` mode.
   - For each browser, record fresh-profile cold, warm, and reload runs, n ≥ 10, interleaved A/B/A/B.
   - Disable gtag on a test copy of the page to separate third-party noise.
   - Record `chrome://net-export` for Chrome so you can see h2/h3, reused sockets and HTTPS-record use.
2. **Main-thread attribution in WebKitGTK.**
   - **Web Inspector Timelines** (best; `ENABLE_REMOTE_INSPECTOR=ON` in our CMakeCache):
     - Start the Browser with `WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:9222` through a unit drop-in. Open the frontend
       from a browser on the same machine, or use the in-app inspector, since `developer-extras` is already on.
     - Timelines: record "JavaScript & Events", "Layout & Rendering", "Network" and "CPU", with *Reload*. That gives
       script evaluate/compile per URL, style/layout/paint durations and the network waterfall with initiators.
     - Use `WEBKIT_INSPECTOR_SERVER` only for the legacy remote protocol.
     - The env var names are read in `WK:Source/WebKit` (see the env-var list in this research).
   - **Sysprof:** `USE_SYSPROF_CAPTURE=ON`, so WebKit emits marks (page-load milestones, rendering updates, IPC) into a
     sysprof capture. Record a load with `sysprof-cli` as root, through the privilege path in
     `privilege-elevation-and-root-execution.md` rather than sudo. Open the capture on the host to get CPU stacks for
     the web process alongside WebKit marks. This is the best way to explain the unexplained part of the tuned build's
     895 ms.
   - **Logging:** `WEBKIT_DEBUG=Loading,ResourceLoading,NetworkScheduling,NetworkCache,NetworkCacheSpeculativePreloading,Process,ProcessSwapping,RenderBlocking`
     with `WEBKIT_DEBUG_OUTPUT=stderr`.
     - This is a release build: only `RELEASE_LOG` lines appear (`WK:Source/WTF/wtf/unix/LoggingUnix.cpp`), and they go
       to journald by default (`ENABLE_JOURNALD_LOG=ON`).
     - **Do not add `Network`** for timing runs. It installs a `SoupLogger` with `SOUP_LOGGER_LOG_BODY`
       (`SoupNetworkSession::setupLogger()`), which logs whole bodies and distorts timing.
   - **libsoup and TLS:** `G_MESSAGES_DEBUG=libsoup-http2,GLib-Net` shows HTTP/2 connection and stream IDs (§2.1) and
     TLS handshakes and resumption. libsoup has no `SOUP_DEBUG` variable. `SOUP_FORCE_HTTP1=1` is useful as an A/B
     control.
3. **Experiments in priority order**, one variable at a time, n ≥ 10:
   - **(a)** `ResourceLoadScheduling` off. Expect the image waterfall to collapse to about 213 ms plus one round trip.
   - **(b)** A libsoup patch for POST reuse on h2 in a scratch build. Expect `/rpc` connect = 0 and `ConsentManager.js`
     at about 60–70 ms.
   - **(c)** Site variants: no editor modules for anonymous visitors, deduplicated scripts, no startup POSTs.
   - **(d)** Spare WebView for new tabs. Measure tab-open to first request.
   - **(e)** `browserProcess` `"shell"` vs `"own"`.
4. **The IntersectionObserver check:** log `performance.now()` at `io.observe` and in the first callback, in both
   browsers. Do it with `os-cfg ui eval` against the Browser chrome, or from a test page.

## 8. Server/site levers (os.appmage.online on Cloudflare)

Observed on 2026-12-13 with `curl` from the host:

- **HTML:** `cf-cache-status: DYNAMIC`, TTFB 110–175 ms from the edge, `cache-control: public, max-age=0`. Every
  navigation goes to the origin (the production server).
  - Lever: a Cloudflare Cache Rule with a short edge TTL or stale-while-revalidate for anonymous HTML
    (<https://developers.cloudflare.com/cache/how-to/cache-rules/>).
- **Assets:** `/assets/*` is `max-age=14400` with `REVALIDATED`/`MISS` at the edge. The editor modules and `/core/*`
  are not content-hashed.
  - Lever: hash everything and serve `immutable, max-age=31536000`, as `/_ab/vendor/*` already does.
- **Render-blocking:** six stylesheets (three `@fontsource` sheets, bootstrap-icons, theme, styles) plus a sync
  `bootstrap.bundle` at the end of `<body>`, and a 134 KB icon font.
  - Lever: inline the critical CSS, subset the icons to an SVG sprite, and `defer` bootstrap.
- **Module graph:** `StaticSiteEditor.js` and five imports, plus `/core/*`, for every visitor.
  - Lever: load the editor only for signed-in editors, bundle first-party modules, or add `<link rel=modulepreload>`.
- **Startup:** `ConsentManager.js` imported twice; four `POST /rpc` at DCL.
  - Lever: one GET, or defer until after `load` or idle. This also avoids the libsoup bug for every WebKitGTK
    visitor.
- **Early Hints:** helps Chrome and Firefox; ignored by WebKitGTK and only used for preconnect by WebKit in general
  (§2.4). This is low priority for us.
- **HTTP/3:** already on (Alt-Svc and HTTPS record). It is part of Chrome's edge, not something we can match.

## 9. Ranked lever table

| Rank | Lever | Expected gain | Effort | Control | How to verify |
|---|---|---|---|---|---|
| 1 | libsoup: don't force a new connection for non-idempotent requests on HTTP/2; prefer reusable h2 over waiting on `CONNECTING` | 150–400 ms on `load` on pages that POST during load; fewer TLS handshakes | S–M (C patch + test; upstream) | **libsoup patch** | `G_MESSAGES_DEBUG=libsoup-http2`; RT `connectStart` of POSTs = 0; `ConsentManager.js` ≈ TTFB |
| 2 | Site: drop editor modules for anonymous visitors, deduplicate scripts (done, deploy), no startup POSTs, `defer` bootstrap | 200–600 ms DCL/load in **every** browser | S | **site** | Per-resource CSV diff; Inspector Timeline |
| 3 | WebKit: exempt HTTP/2 origins from `NetworkLoadScheduler` low-priority throttling (test first by disabling the `ResourceLoadScheduling` feature) | 100–300 ms image waterfall / `load` | XS to test (shell feature toggle), M to patch | **shell setting** then **WebKit patch** | Max image concurrency > 2 in CSV; LCP timing |
| 4 | Edge-cache anonymous HTML; hashed immutable assets | 50–150 ms TTFB, fewer revalidations | S | **server/CDN** | `cf-cache-status: HIT`; TTFB |
| 5 | Spare Browser WebView per profile (prewarmed process) | Process spawn cost on new tabs (unmeasured, probably 50–200 ms) | M | **shell** | `WEBKIT_DEBUG=Process` timestamps; tab-open → first request |
| 6 | Address-bar DNS prefetch (`webkit_network_session_prefetch_dns`, as Epiphany does) plus a preconnect API patch | 1–2 RTT on typed navigations to new origins | S (DNS), M (preconnect API) | **shell** / **WebKit patch** | RT `connectStart` vs `fetchStart` on typed loads |
| 7 | Benchmark hygiene: power profile, `"own"` vs `"shell"`, headed Chrome on the same machine, n ≥ 10 | Removes false gaps (the tuned-build DCL regression) | XS | **process** | Reproducible medians |
| 8 | Turn off `enable-write-console-messages-to-stdout` for content tabs | Small; large on console-spamming sites | XS | **shell setting** | Web-process CPU on noisy pages |
| 9 | Persistent TLS session tickets (keep the network process alive; it already lives with the Browser service) | 1 RTT on the first connection per origin after a restart | — | Already mostly true | `GLib-Net` debug |
| 10 | Early Hints (103) on Cloudflare | Chrome/Firefox only | S | **server** | Chrome waterfall |
| — | HTTP/3 / QUIC, 0-RTT, V8-style code cache, script streaming | Real but large | L–XL | **impossible short term** (new libsoup QUIC stack; JSC/WebCore architecture) | — |
| — | Disable the sandbox; compiler flags (ThinLTO/-O3) | ≈0 per load (measured: Speedometer +1.9 %) | — | Not worth it | Already measured |

### Most likely root cause of the remaining gap

**Confirmed in source and data:**

- the libsoup POST-on-HTTP/2 connection behaviour (§2.1);
- WebKit's two-per-host low-priority throttling (§2.2).

**Likely (needs one trace):**

- a main-thread-bound module graph inflated by site startup work (§3).

**Context:** Chrome's network advantages (h3 via the HTTPS record, predictor, spare process) make it feel instant on a
machine that has visited the site before.
