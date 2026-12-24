import { access, readFile, writeFile } from "node:fs/promises";
import { execFile } from "child_process";
import { xkbRegistry, LAYOUT_CODE, VARIANT_CODE } from "../xkb-registry.js";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** A layout or variant code as Wayfire and localed take it, or "" when it is not one. */
export const cleanLayout = (value) => (LAYOUT_CODE.test(String(value || "").toLowerCase()) ? String(value).toLowerCase() : "");
export const cleanVariant = (value) => (VARIANT_CODE.test(String(value || "")) ? String(value) : "");

/**
 * wayfire.ini text with [input] xkb_layout = LAYOUT and xkb_variant = VARIANT (removed when there
 * is none). A file without [input] gets one at the end.
 */
export function withXkbInput(text, layout, variant = "") {
  const lines = String(text || "").split("\n");
  const wanted = [`xkb_layout = ${layout}`, ...(variant ? [`xkb_variant = ${variant}`] : [])];
  const start = lines.findIndex((line) => line.trim() === "[input]");
  if (start === -1) {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    return [...lines, ...(lines.length ? [""] : []), "[input]", ...wanted, ""].join("\n");
  }
  let end = lines.findIndex((line, index) => index > start && /^\s*\[.+\]\s*$/u.test(line));
  if (end === -1) end = lines.length;
  const body = lines.slice(start + 1, end).filter((line) => !/^\s*xkb_(layout|variant)\s*=/u.test(line));
  return [...lines.slice(0, start + 1), ...wanted, ...body, ...lines.slice(end)].join("\n");
}

export default class KeyboardLayout {
  constructor(service, { registry = xkbRegistry } = {}) {
    this.service = service;
    this.registry = registry;
    this.boundSettingsName = "keyboard-layout";
  }

  async onInitialize(service) {
    // Initial setup if needed
  }

  async onSettingsChanged(settings, context) {
    const layout = cleanLayout(settings?.layout);
    if (!layout) return;
    const variant = cleanVariant(settings?.variant);

    // The keyboard is the person's own: only their compositor config changes.
    // The system keymap (localectl) is the greeter's and new users' default; the installer sets it
    // at install time and nothing changes it at runtime.
    const user = context?.user || this.service.identity.requireCurrentUser();
    // wayfire.ini [input]: Wayfire reloads the file, so the next key press uses the layout.
    const wayfireConfigPath = this.service.getCurrentUserPath(user, ".config", "wayfire.ini");
    if (await fileExistsSafe(wayfireConfigPath)) {
      const content = await readFile(wayfireConfigPath, "utf8");
      const next = withXkbInput(content, layout, variant);
      if (next !== content) await writeFile(wayfireConfigPath, next, "utf8");
      this.service.log.info("KeyboardLayout Helper: persisted the keyboard layout to wayfire.ini", { layout, variant });
    }
  }

  /** The person's own layout (their "keyboard-layout" settings), else the system default, and every
   *  layout of the system's XKB registry named in LANGUAGE (default: the person's language). */
  async getKeyboardState({ language } = {}) {
    const own = await Promise.resolve(this.service.getSettings?.("keyboard-layout")).catch(() => null);
    const layout = cleanLayout(own?.layout);
    const current = layout ? { layout, variant: cleanVariant(own?.variant) } : await this.systemKeyboard();
    let lang = language;
    if (!lang) {
      const locale = await Promise.resolve(this.service.getSettings?.("locale")).catch(() => null);
      lang = typeof locale?.language === "string" ? locale.language : "en";
    }
    const layoutsList = await this.registry.list(lang).catch(() => []);
    return this.layoutState(current.layout, current.variant, layoutsList);
  }

  /** The system's X11 layout and variant (localed; set by the installer), "us" when unknown. */
  systemKeyboard() {
    return new Promise((resolve) => {
      execFile("localectl", ["status"], (err, stdout) => {
        const field = (name) => (!err && stdout ? stdout.match(new RegExp(`X11 ${name}:\\s+(\\S+)`, "u"))?.[1] : "") || "";
        resolve({ layout: cleanLayout(field("Layout").split(",")[0]) || "us", variant: cleanVariant(field("Variant").split(",")[0]) });
      });
    });
  }

  async systemKeyboardState() {
    const { layout, variant } = await this.systemKeyboard();
    return this.layoutState(layout, variant, await this.registry.list("en").catch(() => []));
  }

  /** The layout, its variant ("" for the layout's own) and the layouts to choose from. */
  layoutState(currentLayout, variant = "", layoutsList = []) {
    return { layout: currentLayout, variant: variant || "", layoutsList };
  }
}
