// A screen reader (Orca, over AT-SPI) reads a control by its accessible name. An icon-only
// button, a field with only a placeholder or a control whose visible label is not tied to it is read
// as "button" or "edit text" and nothing else. This runs on every first-party surface (installed with
// the UI Controller) and gives such controls a name from what a sighted person sees: the tooltip, the
// placeholder, the row's own label, or a well-known icon. It never replaces a name a control already
// has, so a fix in the app's own markup always wins. The audit (tests/ui/eval/a11y-check.js) still
// reports what the markup lacks, as an app-level fix is better than this safety net.

const CONTROLS = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=switch], [role=checkbox], [role=tab], [role=menuitem], [role=slider]";

// What well-known icons mean when a button shows nothing else (Bootstrap Icons names, as used across
// our apps). The first matching class wins.
export const ICON_NAMES = Object.freeze([
  [/^bi-arrow-left(-short)?$|^bi-chevron-left$/u, "Back"],
  [/^bi-arrow-right(-short)?$|^bi-chevron-right$/u, "Forward"],
  [/^bi-arrow-up(-short)?$|^bi-arrow-90deg-up$/u, "Up"],
  [/^bi-arrow-clockwise$|^bi-arrow-repeat$/u, "Refresh"],
  [/^bi-x(-lg|-circle(-fill)?)?$/u, "Close"],
  [/^bi-search$/u, "Search"],
  [/^bi-(gear|sliders)(-fill|-wide-connected)?$/u, "Settings"],
  [/^bi-trash3?(-fill)?$/u, "Delete"],
  [/^bi-plus(-lg|-circle|-square)?(-fill)?$/u, "Add"],
  [/^bi-three-dots(-vertical)?$/u, "More options"],
  [/^bi-list(-ul)?$/u, "List view"],
  [/^bi-grid(-3x3-gap|-fill)?(-fill)?$/u, "Grid view"],
  [/^bi-play(-fill|-circle(-fill)?)?$/u, "Play"],
  [/^bi-pause(-fill|-circle(-fill)?)?$/u, "Pause"],
  [/^bi-skip-forward(-fill)?$|^bi-skip-end(-fill)?$/u, "Next"],
  [/^bi-skip-backward(-fill)?$|^bi-skip-start(-fill)?$/u, "Previous"],
  [/^bi-volume-(up|down|mute|off)(-fill)?$/u, "Volume"],
  [/^bi-pencil(-fill|-square)?$/u, "Edit"],
  [/^bi-download$/u, "Download"],
  [/^bi-upload$/u, "Upload"],
  [/^bi-share(-fill)?$|^bi-box-arrow-up$/u, "Share"],
  [/^bi-heart(-fill)?$|^bi-star(-fill)?$/u, "Favourite"],
  [/^bi-info-circle(-fill)?$/u, "Details"],
  [/^bi-funnel(-fill)?$/u, "Filter"],
  [/^bi-sort-(alpha|numeric|down|up)(-alt|-down|-up)*$/u, "Sort"],
  [/^bi-zoom-in$/u, "Zoom in"],
  [/^bi-zoom-out$/u, "Zoom out"],
  [/^bi-arrows-fullscreen$|^bi-fullscreen$/u, "Full screen"],
  [/^bi-rotate-(left|right)$/u, "Rotate"],
  [/^bi-hdd(-fill)?$|^bi-house(-door)?(-fill)?$/u, "Home"],
  [/^bi-folder(-plus)?(-fill)?$/u, "Folder"],
  [/^bi-copy$|^bi-clipboard$/u, "Copy"],
  [/^bi-send(-fill)?$/u, "Send"],
  [/^bi-mic(-fill|-mute(-fill)?)?$/u, "Microphone"],
  [/^bi-camera(-fill|-video(-fill)?)?$/u, "Camera"],
]);

const text = (value) => String(value || "").replace(/\s+/gu, " ").trim();

/** True when the control already has a name a screen reader would read. */
export function hasOwnName(el) {
  if (text(el.getAttribute("aria-label"))) return true;
  const labelledby = el.getAttribute("aria-labelledby");
  if (labelledby && labelledby.split(/\s+/u).some((ref) => text(el.ownerDocument.getElementById(ref)?.textContent))) return true;
  if (el.labels?.length && [...el.labels].some((label) => text(label.textContent))) return true;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    if (tag === "INPUT" && /^(submit|button|reset)$/u.test(el.type) && text(el.value)) return true;
    return false;
  }
  if (text(el.getAttribute("title"))) return true;
  if ([...el.querySelectorAll("img[alt]")].some((img) => text(img.getAttribute("alt")))) return true;
  return Boolean(text(el.textContent));
}

/** The name a sighted person would give this control, or "" when nothing on screen says. */
export function nameFromScreen(el, translate = (s) => s) {
  const own = text(el.getAttribute("title")) || text(el.dataset?.tooltip) || text(el.getAttribute("data-bs-original-title")) || text(el.getAttribute("placeholder"));
  if (own) return own;
  // A tooltip on the icon inside ("<button><i title='Locked (Click to Unlock)'>").
  const inner = [...el.querySelectorAll("[title]")].map((node) => text(node.getAttribute("title"))).find(Boolean);
  if (inner) return inner;
  // A setting row: its visible label names the control (".settings-row" is the shared UI kit's row).
  const row = el.closest(".settings-row, .form-group, .setting-item, .os-field, .theme-row, [data-setting-key]");
  if (row) {
    const controls = row.querySelectorAll(CONTROLS);
    // The shared settings row puts its label first: <div class="settings-row"><span>Contrast</span>…
    const first = row.children?.[0];
    const leading = first && first !== el && /^(SPAN|DIV|P|STRONG)$/u.test(first.tagName) && !first.querySelector(CONTROLS) ? first : null;
    const label = row.querySelector("label, .settings-label, .setting-label, .form-label, .os-field-label, .a11yp-label, h3, h4") || leading;
    if (controls.length === 1 && label && !label.contains(el) && text(label.textContent)) return text(label.textContent);
  }
  // A field inside a small group that says what it is: <div>Stroke: <input type=color></div>.
  if (/^(INPUT|SELECT|TEXTAREA)$/u.test(el.tagName)) {
    for (let node = el.parentElement || el.parent, depth = 0; node && depth < 2; node = node.parentElement || node.parent, depth += 1) {
      const own = text([...(node.childNodes || [])].filter((child) => child.nodeType === 3).map((child) => child.textContent).join(" ")).replace(/[:：]\s*$/u, "");
      if (own) return own;
    }
  }
  for (const icon of el.querySelectorAll("i[class*='bi-'], .bi")) {
    for (const cls of icon.classList) {
      const hit = ICON_NAMES.find(([pattern]) => pattern.test(cls));
      if (hit) return translate(hit[1]);
    }
  }
  return "";
}

/** Names every unnamed control under `root` that can be named from the screen. Returns how many. */
export function nameControls(root, translate) {
  let named = 0;
  for (const el of root.querySelectorAll(CONTROLS)) {
    const ours = el.hasAttribute("data-a11y-named");
    if (!ours && hasOwnName(el)) continue;
    // A name this module gave is refreshed when the screen changes (a lock icon becomes an unlock icon).
    const name = nameFromScreen(el, translate);
    if (!name || (ours && el.getAttribute("aria-label") === name)) continue;
    el.setAttribute("aria-label", name);
    el.setAttribute("data-a11y-named", "");
    named += 1;
  }
  return named;
}

/** Keeps names filled in as the page changes, batched into idle time so typing and scrolling never wait. */
export function installAccessibleNames(win = typeof window !== "undefined" ? window : null) {
  if (!win?.document || win.__appmageAccessibleNames) return win?.__appmageAccessibleNames || null;
  const translate = (s) => (win.translationManager?.t ? win.translationManager.t(s) : s);
  let pending = false;
  const idle = win.requestIdleCallback ? (fn) => win.requestIdleCallback(fn, { timeout: 1000 }) : (fn) => win.setTimeout(fn, 200);
  const run = () => {
    pending = false;
    try {
      nameControls(win.document, translate);
    } catch {
      // A page mid-teardown; the next change runs again.
    }
  };
  const schedule = () => {
    if (pending) return;
    pending = true;
    idle(run);
  };
  const observer = new win.MutationObserver(schedule);
  const start = () => {
    observer.observe(win.document.documentElement, { childList: true, subtree: true });
    schedule();
  };
  if (win.document.documentElement) start();
  else win.addEventListener("DOMContentLoaded", start, { once: true });
  win.__appmageAccessibleNames = { observer, run };
  return win.__appmageAccessibleNames;
}
