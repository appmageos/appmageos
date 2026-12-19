import { OsWindowManager } from "../components/OsWindowManager.js";

// Served via the same http://localhost gateway origin as every other
// first-party WebGL surface (the avatar overlay, three.js, known-working
// in production) -- NOT file://. Confirmed live (2026-09-15 blank-window
// bug hunt): WebGL/Babylon content loaded via a raw file:// URL never
// visually composited on this hardware despite a real WebGL2 context,
// "first frame rendered", and zero errors; the identical content served
// over http://localhost renders correctly. See GatewayServer.js's
// experienceHostAssets route for the server side of this fix.
//
// FIXED 2026-09-15 (agent end-to-end validation pass): this used to only
// resolve a `project` value that's relative to experience-host/assets
// (e.g. "default-project") -- an editable project cloned elsewhere on
// disk (ExperienceRuntimeService.ensureDefaultProject's output, an
// absolute filesystem path) was NOT reachable through this route,
// confirmed live (createSession against a real cloned project's absolute
// path put the session in status ERROR). ExperienceRuntimeService now
// computes a `projectUrlBase` (see its own comment) that this handler
// substitutes in below -- GatewayServer.js's matching `/experience-project/`
// route serves it, with the same access-control guarantee (realpath +
// isInside canonicalization, fixed root, no arbitrary path passthrough)
// every other AssetServer route in this codebase already has.
// Audit F2: the Experience loads from its own origin, a different site from the
// system pages, so it can read neither their storage nor their session cookie. The gateway serves
// it there read-only (AppOrigins.js); the shell refuses any other URL for experience_overlay.
const EXPERIENCE_RUNTIME_URL = "http://experience.localhost:7070/experience-host/experience-runtime.html";

/**
 * Desktop-page client half of the Experience Runtime Bridge (Phase 1B).
 * Lives only in the trusted desktop page bundle -- the Experience WebView
 * itself never loads this file and has no access to `window.socket` or
 * `OsWindowManager`. Relays structured requests from the backend
 * (ExperienceRuntimeService, over the existing socket.io connection) into
 * native Rust (desktop.rs's "experience_request" action), and relays native
 * responses/events back out over the same socket. No arbitrary script ever
 * crosses this boundary in either direction.
 */
export class ExperienceRuntimeBridge {
  static _pending = new Map();
  static _nextId = 1;
  static _initialized = false;

  static init(socket) {
    if (ExperienceRuntimeBridge._initialized) return;
    ExperienceRuntimeBridge._initialized = true;

    // Bug fixed 2026-09-15 (caught live): `experience:invoke`/`experience:
    // create`/`experience:destroy` are broadcast via appServer.io.emit to
    // EVERY connected client -- desktop, shell:panel, shell:system_overlay
    // are all separate WebViews/socket connections running this same
    // module. Native always replies via evaluate_javascript on the
    // window_map "desktop" entry specifically (desktop.rs's
    // "experience_request" handler), so a non-desktop page's own pending
    // Promise for the same requestId never resolves -- it hangs until its
    // own client-side timeout, and depending on event-delivery ordering
    // that stuck listener can be the one whose (never-sent) response the
    // server waits on. Only the true primary desktop page (no `?overlay=`
    // query param) may act on these events.
    const isPrimaryDesktopPage = window.location.pathname.replace(/^\//, "") === "desktop"
      && !new URLSearchParams(window.location.search).get("overlay");
    if (!isPrimaryDesktopPage) return;

    // Called by native code (desktop.rs's "experience_request" handler)
    // with the JSON string window.__appmageRuntimeDispatch returned inside
    // the Experience WebView -- resolves/rejects the matching pending
    // Promise by requestId. Fixed, well-known global; never redefined per
    // request.
    window.__appmageExperienceBridgeResolve = (responseJsonString) => {
      let response;
      try {
        response = JSON.parse(responseJsonString);
      } catch {
        return;
      }
      const pending = ExperienceRuntimeBridge._pending.get(response.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      ExperienceRuntimeBridge._pending.delete(response.requestId);
      if (response.ok) {
        pending.resolve(response.result);
      } else {
        const error = new Error(response.error?.message || "Experience runtime error");
        error.code = response.error?.code || "RUNTIME_ERROR";
        pending.reject(error);
      }
    };

    // Called by native code (experience_bridge.rs's relay_event_to_desktop)
    // whenever the Experience WebView pushes a runtime.emit event.
    window.__appmageExperienceEventDispatch = (eventJsonString) => {
      let envelope;
      try {
        envelope = JSON.parse(eventJsonString);
      } catch {
        return;
      }
      socket.emit("experience:event", envelope);
    };

    socket.on("experience:create", (message) => {
      const surfaceMode = message.surfaceMode || "bounded";
      // `project` is a real filesystem path (session identity); experience-
      // runtime.html needs a URL it can actually load scripts from, which
      // for an editable project (outside the runtime host's own served
      // tree) is NOT the same string -- see ExperienceRuntimeService's
      // computeProjectUrlBase() for why. The template-relative shorthand
      // ("default-project") has no projectUrlBase and is passed through
      // unchanged, exactly as before this fix.
      const projectForUrl = message.projectUrlBase || message.project;
      const url = `${EXPERIENCE_RUNTIME_URL}?session=${encodeURIComponent(message.sessionId)}&project=${encodeURIComponent(projectForUrl)}&entrypoint=${encodeURIComponent(message.entrypoint)}&mode=${encodeURIComponent(surfaceMode)}&quality=${encodeURIComponent(message.qualityProfile || "BALANCED")}`;
      // Root cause found live (2026-09-15, blank-window bug hunt): EVERY
      // surfaceMode was hardcoded to `layer: "overlay"` here (a
      // gtk4-layer-shell surface), regardless of what was actually
      // requested. Confirmed by direct comparison against the standalone
      // appmage-experience-host binary (whose own surface.rs treats only
      // "overlay" as layer-shell -- everything else is a normal
      // ApplicationWindow/xdg_toplevel): the standalone host's "bounded"
      // mode renders WebGL correctly on this exact hardware, the
      // shared-shell path's layer-shell "bounded" window never visually
      // composited anything despite a real WebGL2 context and zero errors.
      // `layer: "toplevel"` is already a real, working native code path
      // (desktop.rs's `is_layer_shell` check) -- this was a simplification
      // introduced when Experience moved to shared-shell hosting, not a
      // deliberate design choice, and it silently broke accelerated
      // rendering for every non-overlay surface mode ever since.
      const isOverlaySurface = surfaceMode === "overlay";
      // "fullscreen" found live (2026-09-15) to need the SAME native
      // geometry mechanism as "overlay" (a gtk4-layer-shell surface,
      // full-anchored) -- calling the real Wayland window.fullscreen()
      // request on a top-level window (the naive approach) left WebGL
      // rendering into a real, correctly-filled GPU buffer (confirmed via
      // pixel readback) that never reached the screen, even after a
      // generous 2s settle window -- almost certainly the compositor
      // handing a true-fullscreen toplevel surface a direct-scanout path
      // WebKit's accelerated compositing doesn't participate in correctly
      // here. Layer-shell "overlay"-style full-anchor windows are already
      // proven to render reliably (same mechanism "overlay" surfaceMode
      // itself uses), so "fullscreen" reuses that geometry -- opaque
      // background and normal (non-passthrough) input distinguish it from
      // true "overlay" below.
      const useLayerShellGeometry = isOverlaySurface || surfaceMode === "fullscreen";
      OsWindowManager.createWindow({
        id: "experience_overlay",
        layer: useLayerShellGeometry ? "overlay" : "toplevel",
        ...(useLayerShellGeometry ? { anchors: "top,bottom,left,right" } : { width: 1280, height: 800 }),
        // Bug found live (2026-09-15): "experience_overlay" matches
        // desktop.rs's is_transparent_overlay_surface() (same helper the
        // avatar overlay uses), whose default keyboard mode is Exclusive --
        // correct for the avatar's chat interactions, wrong for a
        // decorative "overlay" Experience, which per the surface-model
        // spec should default to click-through/no-keyboard-grab
        // (passthrough) unless the Experience itself asks for exclusive
        // input via surface.setInputMode. The pointer-input half of this
        // (also missing -- nothing ever called surface.setInputMode at
        // all) is fixed in experience-runtime.html's boot(). "fullscreen"
        // deliberately keeps normal keyboard focus -- it's a real
        // interactive app/game surface, not a click-through overlay.
        ...(isOverlaySurface ? { keyboardMode: "none" } : {}),
        title: "Experience",
        url,
        // Bug found live (2026-09-15): desktop.rs's createWindow handler
        // defaults an unspecified backgroundColor to "transparent" for any
        // layer-shell window -- fine for surfaceMode "overlay" (the whole
        // point), but every OTHER mode (bounded/window/presentation/
        // fullscreen) rendered into a fully see-through native window: the
        // WebView reported real "first frame rendered"/"ready" events (no
        // error anywhere), yet nothing was ever visible on screen -- the
        // Babylon canvas's own alpha:false only controls what its WebGL
        // context composites INTO the page, not what the page's own
        // (transparent-by-default) background shows through around/behind
        // it. Only "overlay" mode should get a transparent native window.
        backgroundColor: isOverlaySurface ? "transparent" : "black",
      });
    });

    socket.on("experience:destroy", () => {
      OsWindowManager.destroyWindow("experience_overlay");
    });

    socket.on("experience:invoke", (message) => {
      ExperienceRuntimeBridge.sendRequest(message.sessionId, message.operation, message.params, message.timeoutMs)
        .then((result) => {
          socket.emit("experience:invoke:response", { correlationId: message.correlationId, ok: true, result });
        })
        .catch((error) => {
          socket.emit("experience:invoke:response", {
            correlationId: message.correlationId,
            ok: false,
            error: { code: error.code || "ERROR", message: error.message },
          });
        });
    });
  }

  static sendRequest(sessionId, operation, params = {}, timeoutMs = 5000) {
    if (!window.webkit?.messageHandlers?.desktop) {
      return Promise.reject(Object.assign(new Error("Native desktop bridge not available"), { code: "NATIVE_UNAVAILABLE" }));
    }
    const requestId = `req-${ExperienceRuntimeBridge._nextId++}`;
    const envelope = { requestId, sessionId, operation, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ExperienceRuntimeBridge._pending.delete(requestId);
        reject(Object.assign(new Error("Runtime Bridge request timed out"), { code: "TIMEOUT" }));
      }, timeoutMs);
      ExperienceRuntimeBridge._pending.set(requestId, { resolve, reject, timer });
      window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({ action: "experience_request", ...envelope }));
    });
  }
}
