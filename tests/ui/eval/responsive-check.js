// Live phone/tablet check of one app window, in the real WebKit.
//   cp tests/ui/eval/responsive-check.js /tmp/  (or `just write` it into the instance)
//   os-cfg ui eval /tmp/responsive-check.js --surface app:files --uid <uid>
// Reports, at 390 px and 768 px: the width class the shell chose, elements reaching past the
// window's edge, whether the drawer/back buttons and panes behave, and touch-target sizes.
//
// The window itself is resized for a moment when it can be (an in-shell app window that is not
// maximized), then put back at its own size: an app's viewport `@media` rules and the shell's
// size class both apply, exactly as on a phone. Otherwise (no window bridge, or maximized) only
// the app shell's root is narrowed: the shell's size class applies but viewport `@media` rules do
// not, so `mode` says which was measured. The window flickers for a second or two.
const root = document.querySelector(".oas-root");
if (!root) return { ok: false, error: "No app shell window on this surface." };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const shown = (el) => { if (!el) return false; const s = getComputedStyle(el); const b = el.getBoundingClientRect(); return s.display !== "none" && s.visibility !== "hidden" && b.width > 0 && b.height > 0; };
const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${[...el.classList].slice(0, 2).map((c) => `.${c}`).join("")}`;

const desktop = window.webkit?.messageHandlers?.desktop;
const windowId = new URLSearchParams(location.search).get("windowInstanceId");
const realResize = Boolean(desktop && windowId && !window.AppMageWindow?.isMaximized?.());
const original = { width: window.innerWidth, height: window.innerHeight };
let frame = null; // the window's border: its size minus the page's, learned on the first resize
const resizeWindow = async (width, height) => {
  desktop.postMessage(JSON.stringify({ action: "configure_window", id: windowId, properties: { width, height } }));
  for (let i = 0; i < 30 && Math.abs(window.innerWidth - width) > 8; i++) await wait(100);
  await wait(300);
  frame ??= { width: width - window.innerWidth, height: height - window.innerHeight };
};

const saved = root.getAttribute("style") || "";
const results = {};
try {
  for (const width of [390, 768]) {
    if (realResize) await resizeWindow(width, original.height + (frame?.height || 0));
    else {
      root.style.setProperty("inline-size", `${width}px`, "important");
      root.style.setProperty("max-inline-size", `${width}px`, "important");
      await wait(350);
    }
    const edge = root.getBoundingClientRect().right + 1;
    // The shell's resize handles sit on the window edge by design.
    // Content scrolled or clipped inside a box that itself fits (a sideways-scrolling toolbar, a
    // carousel) is reachable by design, not overflow.
    const clippedInside = (el) => {
      for (let a = el.parentElement; a && a !== root; a = a.parentElement) {
        if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(a).overflowX) && a.getBoundingClientRect().right <= edge) return true;
      }
      return false;
    };
    const overflow = [...root.querySelectorAll("*")].filter((el) => shown(el) && !el.closest(".os-sidebar, [data-os-adaptive='sidebar'], .oas-resize-handle")
      && el.getBoundingClientRect().right > edge && getComputedStyle(el).position !== "fixed" && !clippedInside(el));
    const outermost = overflow.filter((el) => !overflow.includes(el.parentElement)).slice(0, 15).map(name);
    const small = [...root.querySelectorAll(".oas-workspace :is(button, [role='button'], a[href], input, select)")].filter(shown)
      .filter((el) => { const b = el.getBoundingClientRect(); return b.height < 32 && b.width < 32; }).length;
    results[width] = {
      size: root.dataset.osSize, pane: root.dataset.osPane || null, measuredWidth: Math.round(root.getBoundingClientRect().width),
      overflow: outermost, scrollsSideways: root.querySelector(".oas-workspace").scrollWidth > root.querySelector(".oas-workspace").clientWidth + 1,
      drawerButton: shown(root.querySelector(".oas-drawer-button")), backButton: shown(root.querySelector(".oas-back-button")),
      sidebarVisible: shown(root.querySelector(".oas-workspace :is(.os-sidebar, [data-os-adaptive='sidebar'])")) && root.hasAttribute("data-sidebar-open"),
      list: shown(root.querySelector("[data-os-adaptive='list']")), detail: shown(root.querySelector("[data-os-adaptive='detail']")),
      controlsUnder32px: small,
    };
  }
} finally {
  if (realResize) await resizeWindow(original.width + (frame?.width || 0), original.height + (frame?.height || 0));
  root.setAttribute("style", saved);
  if (!saved) root.removeAttribute("style");
}
const phone = results[390];
return { ok: phone.size === "phone" && !phone.overflow.length && !phone.scrollsSideways, mode: realResize ? "window" : "root", restoredTo: original, results };
