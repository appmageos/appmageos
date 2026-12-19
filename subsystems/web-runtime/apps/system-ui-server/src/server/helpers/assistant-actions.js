// What the Assistant is doing, as the desktop shows it ("Assistant: Place window - files
// ✓"). Derived from the tool activity the agent loop already reports (started/finished per step);
// nothing here runs or decides anything. Reads (get/list/search...) and steps with nothing to see
// on screen (web search, memory) are left out: the strip shows what changes the desktop.

const READ_VERB = /^(get|list|read|search|find|describe|check|is|has|query|count|preview|lookup|status|whoami|ping|show|recent|suggest|explain|current)/u;
const READ_COMMAND = /(^|[.:_-])(read|list|get|search|find|status|describe|info|check|show-how)$/u;

/** Methods that move, size, focus, close or arrange a window: the overlay outlines that window. */
const WINDOW_METHODS = /^DesktopWindowRpc\.(windowAction|placeWindow|tileWindows|arrangeWindows|setWindowMode|restoreWindowLayout|toggleShowDesktop)$/u;
const SETTING_METHODS = /^OSConfigurationRpc\.(setSetting|saveSettings|setDesktopStyle|setPanel|undoSettingsChange)$/u;
const APP_LAUNCH = /^DesktopAppRegistryRpc\.(launchApp|openApp)$/u;

const words = (name) => String(name || "")
  .replace(/^(rpc|app|setting):/u, "")
  .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
  .replace(/[._-]+/gu, " ")
  .trim()
  .toLowerCase();

const sentence = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text);

const short = (value) => {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "object") return Array.isArray(value) ? "" : short(value.text ?? value.label ?? value.name ?? value.query ?? value.value);
  const text = String(value).replace(/\s+/gu, " ").trim();
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
};

/** An app as people name it: "org.appmage.Files" -> "Files", "org.appmage.TextEditor" -> "Text Editor"; a plain name is kept. */
export function appLabel(app) {
  const text = String(app || "").trim();
  if (!/^[a-z][\w-]*(\.[\w-]+){2,}$/iu.test(text)) return text;
  const last = text.split(".").pop().replace(/[-_]+/gu, " ").replace(/([a-z0-9])([A-Z])/gu, "$1 $2");
  return sentence(last);
}

/** The operation behind a step: { method, params } for an RPC, { command, value, appId } for an app command. */
function operationOf(toolName, args = {}) {
  if (toolName === "os_rpc_call") return { method: String(args.method || ""), params: args.params && typeof args.params === "object" ? args.params : {} };
  if (toolName === "os_semantic_ui") {
    const target = args.target && typeof args.target === "object" ? args.target : {};
    return { command: String(args.id || ""), value: args.value, appId: target.appId || target.surface || null };
  }
  if (toolName === "arrange_windows") return { method: "DesktopWindowRpc.arrangeWindows", params: args || {} };
  // A command run behind the os tool ("do controls:volume.set"); find/caps/docs are lookups.
  if (toolName === "os") {
    const id = /^do\s+(\S+)/u.exec(String(args.cmd || ""))?.[1];
    if (!id) return null;
    const inner = args.args && typeof args.args === "object" ? args.args : {};
    if (id.startsWith("rpc:")) return { method: id.slice(4), params: inner };
    if (id.startsWith("setting:")) {
      const [group, ...key] = id.slice(8).split(".");
      return { method: "OSConfigurationRpc.setSetting", params: { group, key: key.join("."), value: inner.value } };
    }
    const app = /^app:([^:]+):(.+)$/u.exec(id);
    if (app) return { command: app[2], value: inner.value, appId: app[1] };
    return { command: id, value: inner.value ?? inner.level ?? inner.to, appId: null };
  }
  return null;
}

function isRead(op) {
  if (op.method) {
    const verb = op.method.split(".").pop() || "";
    return READ_VERB.test(verb);
  }
  return READ_COMMAND.test(op.command);
}

/** Where on screen the step happens, for the overlay's highlight. */
function targetOf(op) {
  if (op.method && WINDOW_METHODS.test(op.method)) return { kind: "window", ...(op.params.app ? { app: String(op.params.app) } : {}) };
  if (op.method && APP_LAUNCH.test(op.method)) return { kind: "window", ...(op.params.appId || op.params.app ? { app: String(op.params.appId || op.params.app) } : {}) };
  if (op.method === "OSConfigurationRpc.setSetting") return { kind: "setting", group: String(op.params.group || ""), key: String(op.params.key || "") };
  if (op.method && SETTING_METHODS.test(op.method)) return { kind: "setting", ...(op.params.name ? { group: String(op.params.name) } : {}) };
  if (op.command && /^browser\.page\./u.test(op.command)) return { kind: "page" };
  if (op.appId) return { kind: "window", app: String(op.appId) };
  return { kind: "step" };
}

/** A setting's name as the settings contract labels it, without its explanation ("Solid windows (0 = …)"). */
const settingName = (spec) => String(spec?.label || "").split(/\s*[(:]/u)[0].trim();

/**
 * A setting change in the contract's own words (settings-schema.json): "Make interface text
 * bigger" for a step, "Solid windows: 60%" for a number with its unit, a value by its own label.
 * null when the setting is not in the contract.
 */
function settingLabel({ group, key, value }, schema) {
  const spec = schema?.groups?.[group]?.settings?.[key];
  const name = settingName(spec);
  if (!name) return null;
  const step = typeof value === "string" && /^[+-]\d+$/u.test(value.trim()) ? Math.sign(Number(value)) : 0;
  if (step) {
    const lower = name.charAt(0).toLowerCase() + name.slice(1);
    const sized = /^(.+?)\s+size$/iu.exec(lower);
    return sized ? `Make ${sized[1]} ${step > 0 ? "bigger" : "smaller"}` : `${step > 0 ? "Raise" : "Lower"} ${lower}`;
  }
  if (typeof value === "boolean") return `${name}: ${value ? "on" : "off"}`;
  if (spec.type === "enum") return `${name}: ${String(spec.valueLabels?.[value] || words(value)).split(",")[0].trim()}`;
  const shown = short(value);
  if (!shown) return name;
  return `${name}: ${shown}${/^\d+(\.\d+)?$/u.test(shown) ? spec.unit || "" : ""}`;
}

function labelOf(op, schema) {
  if (op.method === "OSConfigurationRpc.setSetting") {
    const plain = settingLabel(op.params, schema);
    if (plain) return plain;
    if (typeof op.params.value === "boolean") return `Turn ${op.params.value ? "on" : "off"} ${words(op.params.key)}`;
    const value = short(op.params.value);
    return `Change ${words(op.params.key)}${value ? ` to ${value}` : ""}`;
  }
  if (op.method) {
    const verb = sentence(words(op.method.split(".").pop()));
    const p = op.params || {};
    const app = p.app || p.appId;
    // "Launch app · org.appmage.Files" read as an id on camera (2026-12-10 default b2): an app is
    // named as people know it, and opening one says so.
    if (APP_LAUNCH.test(op.method) && app) return `Open ${appLabel(app)}`;
    const detail = [app ? appLabel(app) : p.name || p.style, p.action, p.slot, p.mode].map(short).filter(Boolean).join(" · ");
    return detail ? `${verb} · ${detail}` : verb;
  }
  // "browser.page.click" -> "Page click", "controls:volume.set" -> "Volume set".
  const value = short(op.value);
  const name = String(op.command).split(/[.:]/u).filter(Boolean).slice(-2).join(" ");
  return `${sentence(words(name))}${value ? ` · ${value}` : ""}`;
}

/** Whether a finished step did what it set out to do, read from its result text. */
export function stepSucceeded(entry = {}) {
  if (entry.outcome !== "executed") return false;
  const text = String(entry.formattedOutput || entry.resultSummary || "");
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  const failed = (r) => Boolean(r) && typeof r === "object"
    && (r.ok === false || r.success === false || Boolean(r.error) || r.refused === true || r.denied === true || r.verified === false);
  if (parsed && typeof parsed === "object") {
    const inner = parsed.dispatched === true && parsed.result && typeof parsed.result === "object" ? parsed.result : null;
    return !(inner ? failed(inner) || parsed.ok === false : failed(parsed));
  }
  return !/^(error|refused|blocked)\b/iu.test(text);
}

/**
 * The on-screen action for one tool-activity entry, or null when it has nothing to show. A setting
 * change is named from the settings contract (schema) when it is given.
 * { callId, status: "working" | "done" | "failed" | "stopped", label, target }
 */
export function assistantActionFrom(entry = {}, { schema = null } = {}) {
  // A root command: its plain words, whole (what changes, and whether it can be undone).
  if (entry.toolName === "run_privileged") {
    const done = entry.phase === "finished";
    if (!done && entry.phase !== "started") return null;
    if (done && ["refused", "blocked", "denied", "skipped"].includes(entry.outcome)) return null; // it never started
    const status = !done ? "working" : ["interrupted", "withdrawn"].includes(entry.outcome) ? "stopped" : stepSucceeded(entry) ? "done" : "failed";
    return { callId: String(entry.callId || ""), label: String(entry.description || ""), whole: true, target: { kind: "step" }, status };
  }
  const op = operationOf(entry.toolName, entry.args || {});
  if (!op || (!op.method && !op.command) || isRead(op)) return null;
  const base = { callId: String(entry.callId || ""), label: labelOf(op, schema), target: targetOf(op) };
  if (entry.phase === "started") return { ...base, status: "working" };
  if (entry.phase !== "finished") return null;
  if (entry.outcome === "interrupted" || entry.outcome === "withdrawn") return { ...base, status: "stopped" };
  return { ...base, status: stepSucceeded(entry) ? "done" : "failed" };
}

const squash = (text) => String(text || "").toLowerCase().replace(/^org\.appmage\./u, "").replace(/[\s_.-]+/gu, "");

/**
 * The compositor view an app name points at ("files", "Text Editor", org.appmage.Files), or the
 * window in front when no app is named. In-shell app windows carry the shell's app id and end
 * their title with " - <appId>". Minimized and unmapped windows have nothing to outline.
 */
export function viewForApp(views, app) {
  const list = (Array.isArray(views) ? views : []).filter((v) => v && v.mapped !== false && v.toplevel !== false && !v.minimized && v.width > 0 && v.height > 0);
  if (!app) return list.find((v) => v.activated) || null;
  const want = String(app).toLowerCase();
  const simple = squash(app);
  const score = (v) => {
    const title = String(v.title || "").toLowerCase();
    const id = String(v.appId || "").toLowerCase();
    const tail = title.includes(" - ") ? title.split(" - ").pop() : "";
    if (id === want || tail === want) return 3;
    if (simple && (squash(tail) === simple || squash(id) === simple)) return 2;
    if (simple && squash(title.split(" | ")[0]) === simple) return 2;
    if (simple && simple.length >= 3 && squash(title).includes(simple)) return 1;
    return 0;
  };
  let best = null;
  for (const v of list) {
    const s = score(v);
    if (s > 0 && (!best || s > best.s || (s === best.s && v.activated && !best.v.activated))) best = { v, s };
  }
  return best?.v || null;
}

/** A view's rectangle on its output, in logical pixels. */
export function rectOfView(view) {
  if (!view) return null;
  return { x: Math.round(view.localX ?? view.x ?? 0), y: Math.round(view.localY ?? view.y ?? 0), width: Math.round(view.width), height: Math.round(view.height), ...(view.output ? { output: view.output } : {}) };
}

/**
 * "show me how": what the overlay shows -- a caption, optional numbered steps, and where
 * to point (an app's window, a setting's row in Settings, or a spot on the screen). Nothing acts.
 */
export function showHowPayload({ caption, steps = [], app = null, setting = null, rect = null, control = null } = {}, { schema = null, views = [] } = {}) {
  const payload = { id: `how-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, caption: String(caption || "").trim(), steps: (steps || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 8) };
  const notes = [];
  if (app) {
    const view = viewForApp(views, app);
    if (view) payload.window = { app: String(app), ...rectOfView(view) };
    else notes.push(`No ${app} window is open, so nothing is outlined; the caption says what to open.`);
  }
  if (setting) {
    const [group, ...rest] = String(setting).replace(/^setting:/u, "").split(".");
    const key = rest.join(".");
    const spec = schema?.groups?.[group]?.settings?.[key] || null;
    payload.setting = { group, key, ...(spec?.label ? { label: spec.label } : {}) };
    if (!spec) notes.push(`${setting} is not a known setting; its row may not be found.`);
  }
  // A panel or dock control (the panel outlines it itself): an applet id, "dock:<appId>" or "dock:apps".
  if (control) {
    const name = String(control).trim();
    payload.targets = /^(applet|dock):/u.test(name) ? [name] : [`applet:${name}`, `dock:${name}`];
  }
  if (rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) payload.rect = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  return { payload, notes };
}

/**
 * A window's rectangle in the system overlay's own coordinates. The overlay is anchored to every
 * edge but keeps clear of the panel and dock (their exclusive zones), so it covers exactly the
 * output's workarea: subtract the workarea's origin (seen live: outlines sat a dock-width right
 * and a panel-height low). The compositor's geometry query gives both; without it, the view's
 * own rectangle is used.
 */
export async function overlayRectOf(compositor, view) {
  const rect = rectOfView(view);
  if (!rect || typeof compositor?.call !== "function") return rect;
  try {
    const g = await compositor.call("appmage/set-view-geometry", { id: Number(view.id), query: true });
    const wa = g?.workarea;
    if (!g || g.error || !wa || !Number.isFinite(wa.x) || !Number.isFinite(wa.y)) return rect;
    const own = [g.x, g.y, g.width, g.height].every(Number.isFinite) ? { x: g.x, y: g.y, width: g.width, height: g.height } : rect;
    return { ...rect, x: Math.round(own.x - wa.x), y: Math.round(own.y - wa.y), width: Math.round(own.width), height: Math.round(own.height) };
  } catch {
    return rect;
  }
}
