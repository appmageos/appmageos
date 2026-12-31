//! Background-tab lifecycle for the Browser (browser engine review 2026-12 Phase 1).
//!
//! What WebKitGTK 2.54 already does for a tab whose WebView is not mapped (a background
//! GtkStack child, or a minimized window): the page is "hidden", its DOM timers are throttled
//! (`HiddenPageDOMTimerThrottling`, on by default) and CSS animations stop
//! (`HiddenPageCSSAnimationSuspension`). Measured on the dev VM: background Gmail, BBC and
//! YouTube tabs used 0-4% of a core each. There is no public "freeze page" API, so the
//! remaining costs are handled here:
//!
//! - `HiddenPageDOMTimerThrottlingAutoIncreases` (off by default in GTK): a page that stays
//!   hidden gets a growing timer-alignment interval, as Safari does.
//! - Silent media (muted or volume 0, typically autoplaying ads and previews) is paused while
//!   its page is hidden and resumed when it is shown. Audible media keeps playing.
//! - A per-tab record of unsaved form input, read before a tab is discarded. The discard itself
//!   (web view destroyed, title/favicon/URL/scroll kept by the chrome) is decided by the
//!   chrome's idle policy (`BrowserTabLifecycle.js`) or by memory pressure.

/// Runtime features enabled on the Browser's shared WebKitSettings.
pub const HIDDEN_PAGE_FEATURES: &[&str] = &["HiddenPageDOMTimerThrottlingAutoIncreases"];

/// Installed at document start in the page world. GTK capture indicators miss
/// data-only and receive-only peers. Signal a one-way retention veto to the
/// isolated world. A page can only opt itself out of discard, never opt in.
/// Retain the document until navigation, without keeping peer references.
pub const RTC_GUARD_SCRIPT: &str = r#"(() => {
  const signal = () => document.dispatchEvent(new Event("appmage-retain-peer"));
  const wrapped = new Map();
  for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
    const ctor = window[key];
    if (typeof ctor !== "function") continue;
    if (!wrapped.has(ctor)) wrapped.set(ctor, new Proxy(ctor, {
      construct(target, args, newTarget) {
        const peer = Reflect.construct(target, args, newTarget);
        // A capability check can create and immediately close a peer.
        // Keep no peer list or strong reference outside the event target.
        peer.addEventListener("connectionstatechange", function retain() {
          if (this.connectionState === "connecting" || this.connectionState === "connected") {
            signal();
            this.removeEventListener("connectionstatechange", retain);
          }
        });
        return peer;
      }
    }));
    try { window[key] = wrapped.get(ctor); } catch {}
    if (window[key] !== wrapped.get(ctor)) signal();
  }
})();"#;

/// Injected into every frame, in the Browser's private script world (pages cannot see it).
/// Pauses playing silent media when the page is hidden and resumes it when shown, and records
/// controls a person typed into or had filled in by the Assistant, so nothing unsaved is lost unasked.
pub const TAB_LIFECYCLE_SCRIPT: &str = r#"(() => {
  // One bit per document, never a URL, form value or identifier supplied by the page.
  const report = () => window.webkit?.messageHandlers?.retain_tab?.postMessage(true);
  // Somebody typed here: the chrome then tells the session there may be something to ask about.
  const typed = () => window.webkit?.messageHandlers?.tab_edited?.postMessage(true);
  const retain = () => {
    if (window.__appmageKeepDocument) return;
    window.__appmageKeepDocument = true;
    report();
  };
  window.addEventListener("pageshow", event => {
    if (event.persisted && window.__appmageKeepDocument) report();
    if (event.persisted && edited.length) typed();
  });
  document.addEventListener("appmage-retain-peer", retain, true);
  const pausedWhileHidden = new Set();
  const silent = (m) => m.muted || m.volume === 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      for (const m of document.querySelectorAll("video, audio")) {
        if (!m.paused && silent(m)) { m.pause(); pausedWhileHidden.add(m); }
      }
    } else {
      for (const m of pausedWhileHidden) if (m.isConnected && m.paused) m.play().catch(() => {});
      pausedWhileHidden.clear();
    }
  });
  const edited = [];
  window.__appmageEdited = edited;
  // Also called by the page control when the Assistant fills in a field for the person (BrowserPageControl.js).
  const record = window.__appmageTyped = (el) => {
    if (!el || edited.some((r) => r.deref() === el)) return;
    // Only the top frame and frames reachable from it can be probed at discard time.
    try { void window.top.document; } catch { retain(); }
    if (!edited.length) typed();
    edited.push(new WeakRef(el));
    if (edited.length > 64) { retain(); edited.shift(); }
  };
  document.addEventListener("input", (event) => {
    if (event.isTrusted) record(event.composedPath ? event.composedPath()[0] : event.target);
  }, true);
  // A submit event can be cancelled or fail. Only navigation resets the record.
})();"#;

/// Evaluated in the tab's top frame (private world) just before a discard. Returns JSON
/// `{dirty, x, y}`. A control counts as unsaved when a person typed into it and its value still
/// differs from its default; an edited rich-text area counts while it
/// is still in the page and not empty. Same-origin frames are checked too. Without the
/// recorder (scripts reset by a language change) every control is compared instead: a
/// false "dirty" only keeps a tab, never loses input.
pub const DISCARD_PROBE_SCRIPT: &str = r#"(() => {
  const changed = (el) => {
    if (!el || !el.isConnected) return false;
    if (el.isContentEditable) return (el.textContent || "").trim().length > 0;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "select") return [...el.options].some((o) => o.selected !== o.defaultSelected);
    if (tag !== "input" && tag !== "textarea") return false;
    const type = (el.type || "").toLowerCase();
    if (["hidden", "submit", "button", "reset", "image"].includes(type)) return false;
    if (type === "checkbox" || type === "radio") return el.checked !== el.defaultChecked;
    if (type === "file") return (el.files && el.files.length > 0);
    return el.value !== el.defaultValue;
  };
  const dirtyIn = (win) => {
    let doc;
    try { doc = win.document; } catch { return win === window; }
    if (!doc || win.__appmageKeepDocument) return true;
    const record = win.__appmageEdited;
    const dirty = Array.isArray(record)
      ? record.some((r) => changed(r.deref()))
      : [...doc.querySelectorAll("input, textarea, select")].some(changed);
    if (dirty) return true;
    for (let i = 0; i < win.frames.length; i++) {
      try { if (dirtyIn(win.frames[i])) return true; } catch { return true; }
    }
    return false;
  };
  return JSON.stringify({ dirty: dirtyIn(window), x: Math.round(window.scrollX), y: Math.round(window.scrollY) });
})()"#;

/// Evaluated in the tab's top frame (private world) before the person's tab or window closes: true
/// when closing would lose writing worth a question. As in GNOME Web, one short single-line field
/// (a search, a filter) is not; a text area, a rich-text area, two filled fields or one long one is.
/// Unlike the discard probe, what it cannot see is no reason to ask.
pub const TYPED_TEXT_SCRIPT: &str = r#"(() => {
  const lines = [];
  const search = (el) => el.type === "search" || /^(combobox|searchbox)$/.test(el.getAttribute("role") || "") || Boolean(el.closest("[role=search], search"));
  const writing = (win) => {
    let record;
    try { void win.document; record = win.__appmageEdited; } catch { return false; }
    for (const ref of Array.isArray(record) ? record : []) {
      const el = ref.deref();
      if (!el || !el.isConnected) continue;
      if (el.isContentEditable) { if ((el.textContent || "").trim()) return true; continue; }
      const tag = (el.tagName || "").toLowerCase();
      const text = String(el.value || "").trim();
      if (!text || el.value === el.defaultValue || search(el)) continue;
      if (tag === "textarea") return true;
      if (tag === "input" && /^(text|email|tel|url|number)$/.test(el.type)) lines.push(text);
    }
    for (let i = 0; i < win.frames.length; i++) {
      try { if (writing(win.frames[i])) return true; } catch {}
    }
    return false;
  };
  return writing(window) || lines.length > 1 || lines.some((text) => text.length > 50);
})()"#;

/// Capture state of a tab, as WebKit reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TabActivity {
    pub active: bool,
    pub playing_audio: bool,
    pub capturing: bool,
}

/// Why a tab must not be discarded now, or None when it may be.
pub fn discard_block_reason(activity: TabActivity) -> Option<&'static str> {
    if activity.active {
        Some("active")
    } else if activity.capturing {
        Some("capturing")
    } else if activity.playing_audio {
        Some("audible")
    } else {
        None
    }
}

/// Result of `DISCARD_PROBE_SCRIPT`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct DiscardProbe {
    pub dirty: bool,
    pub scroll_x: i64,
    pub scroll_y: i64,
}

/// An unavailable or malformed answer must never authorize a discard.
pub fn parse_discard_probe(json: Option<&str>) -> DiscardProbe {
    let Some(value) = json.and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok()) else {
        return DiscardProbe { dirty: true, ..Default::default() };
    };
    // The probe returns a JSON string; evaluate_javascript may hand it over still quoted.
    let value = match value {
        serde_json::Value::String(inner) => serde_json::from_str(&inner).unwrap_or(serde_json::Value::Null),
        other => other,
    };
    DiscardProbe {
        dirty: value["dirty"].as_bool().unwrap_or(true),
        scroll_x: value["x"].as_i64().unwrap_or(0).max(0),
        scroll_y: value["y"].as_i64().unwrap_or(0).max(0),
    }
}

/// Turns on `HIDDEN_PAGE_FEATURES` that this WebKit build knows.
pub fn enable_hidden_page_features(settings: &webkit6::Settings) {
    crate::view_profile::features(settings, HIDDEN_PAGE_FEATURES, true);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn idle() -> TabActivity {
        TabActivity { active: false, playing_audio: false, capturing: false }
    }

    #[test]
    fn audible_capturing_and_active_tabs_are_never_discarded() {
        assert_eq!(discard_block_reason(TabActivity { active: true, ..idle() }), Some("active"));
        assert_eq!(discard_block_reason(TabActivity { capturing: true, ..idle() }), Some("capturing"));
        assert_eq!(discard_block_reason(TabActivity { playing_audio: true, ..idle() }), Some("audible"));
    }

    #[test]
    fn idle_tabs_may_be_discarded() {
        assert_eq!(discard_block_reason(idle()), None);
    }

    #[test]
    fn probe_result_is_read_whether_or_not_it_is_still_quoted() {
        let plain = parse_discard_probe(Some(r#"{"dirty":true,"x":0,"y":840}"#));
        assert_eq!(plain, DiscardProbe { dirty: true, scroll_x: 0, scroll_y: 840 });
        let quoted = parse_discard_probe(Some(r#""{\"dirty\":false,\"x\":5,\"y\":10}""#));
        assert_eq!(quoted, DiscardProbe { dirty: false, scroll_x: 5, scroll_y: 10 });
        assert!(parse_discard_probe(None).dirty);
        assert!(parse_discard_probe(Some("{}")).dirty);
    }

    #[test]
    fn scripts_pause_only_silent_media_and_check_typed_input() {
        assert!(TAB_LIFECYCLE_SCRIPT.contains("m.muted || m.volume === 0"));
        assert!(TAB_LIFECYCLE_SCRIPT.contains("event.isTrusted"));
        assert!(DISCARD_PROBE_SCRIPT.contains("el.value !== el.defaultValue"));
    }
}
