import { readFile } from "node:fs/promises";
import { applyToWayfireIni, wayfireIniPath } from "../../desktop/WayfireIni.js";
import { execFile } from "node:child_process";
import { childEnvironment } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { xkbRegistry, LAYOUT_CODE, VARIANT_CODE } from "../xkb-registry.js";

/** What an xkb keymap can hold. */
export const MAX_LAYOUTS = 4;
/** The keys that can switch the layout (appmage_keyboard.py SWITCH_KEYS): the settings' name -> the xkb option. */
export const SWITCH_KEYS = Object.freeze({
  "super-space": "grp:win_space_toggle", "alt-shift": "grp:alt_shift_toggle",
  "ctrl-shift": "grp:ctrl_shift_toggle", "caps-lock": "grp:caps_toggle",
});
const HELPER = "/usr/lib/appmage/appmage_keyboard.py";

/** A layout or variant code as Wayfire and localed take it, or "" when it is not one. */
export const cleanLayout = (value) => (LAYOUT_CODE.test(String(value || "").toLowerCase()) ? String(value).toLowerCase() : "");
export const cleanVariant = (value) => (VARIANT_CODE.test(String(value || "")) ? String(value) : "");

/**
 * The layouts of "keyboard-layout" settings, in their order. `layout` and `variant` are the first of
 * `layouts`; where they differ, only the one layout was picked (older settings, the installer), and it counts.
 */
export function cleanLayouts(settings) {
  const many = Array.isArray(settings?.layouts) && settings.layouts.length ? settings.layouts : null;
  const single = Boolean(settings?.layout) && (!many || !sameLayout({ layout: settings.layout, variant: settings.variant || "" }, { layout: many[0]?.layout, variant: many[0]?.variant || "" }));
  const listed = many && !single ? many : [settings];
  const layouts = listed.map((entry) => ({ layout: cleanLayout(entry?.layout), variant: cleanVariant(entry?.variant) })).filter((entry) => entry.layout);
  return layouts.filter((entry, index) => layouts.findIndex((other) => sameLayout(other, entry)) === index).slice(0, MAX_LAYOUTS);
}
const sameLayout = (a, b) => a.layout === b.layout && a.variant === b.variant;

/** [start, end] of the [input] body's lines, or null. */
function inputSpan(lines) {
  const start = lines.findIndex((line) => line.trim() === "[input]");
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && /^\s*\[.+\]\s*$/u.test(line));
  return [start + 1, end === -1 ? lines.length : end];
}

/** The layouts, and the options, of a wayfire.ini's [input]. */
export function readXkbInput(text) {
  const lines = String(text || "").split("\n"), span = inputSpan(lines), found = {};
  for (const line of span ? lines.slice(...span) : []) {
    const match = line.match(/^\s*xkb_(layout|variant|options)\s*=\s*(.*?)\s*$/u);
    if (match) found[match[1]] = match[2];
  }
  const variants = (found.variant || "").split(",").map((value) => value.trim());
  const layouts = (found.layout || "").split(",").map((value, index) => ({ layout: cleanLayout(value.trim()), variant: cleanVariant(variants[index]) })).filter((entry) => entry.layout);
  return { layouts, options: found.options || "" };
}

/**
 * wayfire.ini text with LAYOUTS (a code, or [{ layout, variant }]) in [input], and SWITCHING, the xkb
 * option of the key that switches between them, among the person's other options. A file without
 * [input] gets one at the end. appmage_keyboard.py with_layouts writes the same.
 */
export function withXkbInput(text, layouts, variant = "", switching = "") {
  const list = Array.isArray(layouts) ? layouts : [{ layout: layouts, variant }];
  const lines = String(text || "").split("\n"), span = inputSpan(lines);
  const kept = readXkbInput(text).options.split(",").map((option) => option.trim()).filter(Boolean);
  const options = [...(switching ? kept.filter((option) => !option.startsWith("grp:")) : kept), ...(switching ? [switching] : [])].join(",");
  const variants = list.map((entry) => entry.variant || "").join(",");
  const wanted = [`xkb_layout = ${list.map((entry) => entry.layout).join(",")}`,
    ...(variants.replaceAll(",", "") ? [`xkb_variant = ${variants}`] : []), ...(options ? [`xkb_options = ${options}`] : [])];
  if (!span) {
    while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    return [...lines, ...(lines.length ? [""] : []), "[input]", ...wanted, ""].join("\n");
  }
  const body = lines.slice(...span).filter((line) => !/^\s*xkb_(layout|variant|options)\s*=/u.test(line));
  return [...lines.slice(0, span[0]), ...wanted, ...body, ...lines.slice(span[1])].join("\n");
}

function run(file, args) {
  return new Promise((resolve, reject) => execFile(file, args, { timeout: 5000, env: childEnvironment() }, (error, stdout) => (error ? reject(error) : resolve(stdout))));
}

export default class KeyboardLayout {
  constructor(service, { registry = xkbRegistry, helper = HELPER } = {}) {
    this.service = service;
    this.registry = registry;
    this.helper = helper;
    this.boundSettingsName = "keyboard-layout";
  }

  async onInitialize(service) {
    // Initial setup if needed
  }

  /** The person's own compositor configuration. */
  _wayfireIni(user) {
    return wayfireIniPath(this.service, user || this.service.identity.requireCurrentUser());
  }

  /**
   * LAYOUTS as they are used, and the xkb option of the switch key. A list in which no layout types a-z
   * gets English (US) at the end, so nobody is locked out of user names, passwords and shortcuts
   * (appmage_keyboard.py, which asks libxkbcommon).
   */
  async complete(layouts, switchKey = "") {
    const part = (name) => layouts.map((entry) => entry[name] || "").join(",");
    try {
      const answer = JSON.parse(await run("python3", ["-I", this.helper, "--complete", part("layout"), part("variant"), switchKey]));
      return { layouts: cleanLayouts(answer), switching: String(answer.options || ""), unknown: answer.layouts.filter((entry) => !entry.known).map(({ layout, variant }) => ({ layout, variant })) };
    } catch (error) {
      this.service.log?.warn?.("The keyboard layouts could not be checked", { code: error?.code || "HELPER_FAILED" });
      // Not checked: a US layout next to them is never wrong.
      const safe = layouts.some((entry) => entry.layout === "us") ? layouts : [...layouts.slice(0, MAX_LAYOUTS - 1), { layout: "us", variant: "" }];
      return { layouts: safe, switching: safe.length > 1 ? SWITCH_KEYS[switchKey] || SWITCH_KEYS["super-space"] : "", unknown: [] };
    }
  }

  async onSettingsChanged(settings, context) {
    const chosen = cleanLayouts(settings);
    if (!chosen.length) return;
    const switchKey = SWITCH_KEYS[settings?.switchKey] ? settings.switchKey : "";
    const { layouts, switching } = await this.complete(chosen, switchKey);

    // The keyboard is the person's own: only their compositor config changes.
    // The system keymap (localectl) is the greeter's and new users' default; the installer sets it
    // at install time and nothing changes it at runtime.
    // wayfire.ini [input]: Wayfire reloads the file, so the next key press uses the layout.
    const user = context?.user || this.service.identity.requireCurrentUser();
    const written = await applyToWayfireIni(this.service, user, (content) => {
      // A switch key somebody wrote into the file by hand stays until one is picked in the settings.
      const byHand = !switchKey && readXkbInput(content).options.split(",").some((option) => option.trim().startsWith("grp:") && !Object.values(SWITCH_KEYS).includes(option.trim()));
      return withXkbInput(content, layouts, "", byHand ? "" : switching);
    });
    if (written) this.service.chownToUser?.(wayfireIniPath(this.service, user), user);
    // One layout was picked to type with now (the installer): it is active at once. A changed list
    // keeps the active one.
    let later = null;
    if (written && !settings.layouts) await this.service.activateKeyboardLayout?.(layouts[0]).catch((error) => {
      this.service.log.warn("The picked keyboard layout is not active yet", { code: error?.code });
      later = "NEXT_SIGN_IN"; // it is the first one in wayfire.ini, which every sign-in starts with
    });
    this.service.log.info("KeyboardLayout Helper: persisted the keyboard layouts to wayfire.ini", { layouts: layouts.map(({ layout, variant }) => (variant ? `${layout}(${variant})` : layout)), switching });
    return later ? { later } : undefined;
  }

  /** The layouts in use and the xkb options: the person's compositor configuration, else their settings,
   *  else the system's. */
  async configured() {
    const ini = await Promise.resolve().then(() => readFile(this._wayfireIni(), "utf8")).then(readXkbInput).catch(() => null);
    if (ini?.layouts.length) return ini;
    const own = cleanLayouts(await Promise.resolve(this.service.getSettings?.("keyboard-layout")).catch(() => null));
    if (own.length) return { layouts: own, options: "" };
    return { layouts: [await this.systemKeyboard()], options: "" };
  }

  async _language(language) {
    if (language) return language;
    const locale = await Promise.resolve(this.service.getSettings?.("locale")).catch(() => null);
    return typeof locale?.language === "string" ? locale.language : "en";
  }

  /** The person's layouts (else the system's), the switch key, and every layout of the system's XKB
   *  registry named in LANGUAGE (default: the person's language). `layout` and `variant`: the first one. */
  async getKeyboardState({ language } = {}) {
    const [{ layouts, options }, lang] = await Promise.all([this.configured(), this._language(language)]);
    const layoutsList = await this.registry.list(lang).catch(() => []);
    const option = options.split(",").find((entry) => entry.trim().startsWith("grp:"))?.trim() || "";
    const switchKey = Object.keys(SWITCH_KEYS).find((key) => SWITCH_KEYS[key] === option) || (option ? "other" : "");
    return { ...this.layoutState(layouts[0].layout, layouts[0].variant, layoutsList), layouts, switchKey };
  }

  /**
   * The compositor's answer (AppMageCompositorService.keyboard) for a person: each layout's name in
   * their language, a short label ("en", "ta") that differs from the others', and its code.
   */
  async describeActive(state, { language } = {}) {
    if (!Array.isArray(state?.layouts)) return { layouts: [], index: 0, latinKeys: {} };
    const lang = await this._language(language);
    const details = await Promise.all(state.layouts.map((entry) => this.registry.named(entry.name, lang)));
    const short = details.map((entry) => entry.short);
    return {
      layouts: details.map((entry, index) => ({
        ...entry, latin: state.layouts[index].latin === true,
        short: short.filter((label) => label === entry.short).length > 1 ? `${entry.short}${short.slice(0, index + 1).filter((label) => label === entry.short).length}` : entry.short,
      })),
      index: Number(state.index) || 0,
      latinKeys: state.latinKeys && typeof state.latinKeys === "object" ? state.latinKeys : {},
    };
  }

  /** The system's X11 layout and variant (localed; set by the installer), "us" when unknown. */
  async systemKeyboard() {
    const status = await run("localectl", ["status"]).catch(() => "");
    const field = (name) => status.match(new RegExp(`X11 ${name}:\\s+(\\S+)`, "u"))?.[1] || "";
    return { layout: cleanLayout(field("Layout").split(",")[0]) || "us", variant: cleanVariant(field("Variant").split(",")[0]) };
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
