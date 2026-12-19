// Shows an installed widget or panel applet a person wrote (UserExtensionRpc) in a
// sandboxed iframe: scripts run, but with an opaque origin (no access to the desktop page, its
// RPC or storage) and, from the server-applied policy, no network. Shared by the desktop canvas
// (widgets "ext:<id>") and the panel (applets "ext:<id>").

// The theme colours an extension can use as CSS variables, read from the desktop as it is now.
const THEME_TOKENS = ["--os-surface-0", "--os-surface-1", "--os-surface-2", "--os-text-primary", "--os-text-secondary", "--os-text-muted",
  "--os-accent-default", "--os-accent", "--os-accent-text", "--os-border-color", "--os-radius-sm", "--os-radius-md", "--os-radius-lg",
  "--os-font-family", "--os-text-2xs", "--os-text-xs", "--os-text-sm", "--os-text-base", "--os-text-md", "--os-text-lg", "--os-text-xl",
  "--os-text-2xl", "--os-text-3xl", "--os-font-size-xs", "--os-font-size-sm", "--os-font-size-md", "--os-font-size-lg",
  "--os-font-size-xl", "--os-font-size-xxl", "--os-font-size-2xl", "--os-font-size-3xl",
  "--os-space-1", "--os-space-2", "--os-space-3", "--os-space-4", "--os-space-6", "--os-space-8",
  // The creation-facing surface, border, accent and motion names (themes.css), so a widget that
  // uses them gets the theme's values, not its fallbacks.
  "--os-surface-3", "--os-surface-window", "--os-surface-card", "--os-surface-raised", "--os-border-subtle", "--os-on-accent", "--os-text-on-accent",
  "--os-success", "--os-warning", "--os-danger", "--os-font-ui", "--os-font-size-2xs", "--os-motion-duration-fast", "--os-motion-duration-base", "--os-motion-duration-normal"];

export const EXTENSION_PREFIX = "ext:";
export const extensionId = (type) => (String(type || "").startsWith(EXTENSION_PREFIX) ? String(type).slice(EXTENSION_PREFIX.length) : null);

export function themeCss(root = document.documentElement) {
  const style = getComputedStyle(root);
  const vars = THEME_TOKENS.map((name) => [name, style.getPropertyValue(name).trim()]).filter(([, value]) => value && !/[<>{};]/u.test(value));
  const font = style.getPropertyValue("--os-font-family").trim() || "system-ui, sans-serif";
  return `:root{${vars.map(([n, v]) => `${n}:${v}`).join(";")};color-scheme:${root.dataset.theme === "light" || root.classList.contains("theme-light") ? "light" : "dark"}}`
    + `html,body{margin:0;height:100%;background:transparent;color:var(--os-text-primary);font-family:${/[<>{};]/u.test(font) ? "system-ui, sans-serif" : font}}`;
}

/**
 * The iframe for one installed extension; resolves once its markup is loaded. `rpc` is the
 * component's own RPC call. Throws when the extension is missing or invalid (the caller shows it).
 */
export async function createExtensionFrame(rpc, id, { title = "", className = "" } = {}) {
  const { extension, srcdoc } = await rpc("UserExtensionRpc.read", { id, themeCss: themeCss() });
  const frame = document.createElement("iframe");
  frame.className = `os-extension-frame ${className}`.trim();
  // allow-scripts only: never allow-same-origin (it would give the page the desktop's origin).
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("title", title || extension?.name || id);
  frame.dataset.extensionId = id;
  frame.style.cssText = "display:block;inline-size:100%;block-size:100%;border:0;background:transparent;color-scheme:normal";
  const loaded = new Promise((resolve) => frame.addEventListener("load", () => { frame.dataset.loaded = "true"; resolve(); }, { once: true }));
  frame.srcdoc = srcdoc;
  return { frame, extension, loaded };
}
