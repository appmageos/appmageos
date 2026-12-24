// The starting files of a full app (own window, sandboxed backend,
// commands) that the Assistant then edits. The starter is the default template: it uses the OS
// app shell (/app-sdk/app-shell: our window controls, menu, single view or tabs), theme tokens,
// commands with risk, a state reader, translations, docs, an icon, screenshot scenes and example
// calls, so it scores fully on the compliance check (AppCompliance.js) as generated
// (tests/app-compliance.test.js). The agent then changes the view and the backend logic.
//
// fullAppStarter({ id, name, description?, shell?: "single"|"tabs", commands? })
//   commands: the app's backend commands, [{ id, title, description, intents, risk, input? }].
//   Without them it is a small notes app. Each command gets a working default:
//     read                 returns the saved items (the window's list),
//     local-write          saves its input as an item,
//     destructive + id     deletes that item (destructive without input: clears them),
//     outward              is refused until the agent writes it (it leaves the machine).

const RISKS = new Set(["read", "local-write", "outward", "destructive"]);
const DEFAULT_COMMANDS = Object.freeze([
  { id: "add-note", title: "Add a note", description: "Save a short note; answers how many notes there are.", intents: ["add a note", "write down"], risk: "local-write",
    input: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 500, title: "Note" } }, required: ["text"], additionalProperties: false } },
  { id: "list-notes", title: "List notes", description: "The saved notes, newest first.", intents: ["show my notes", "what notes do I have"], risk: "read" },
  { id: "delete-note", title: "Delete a note", description: "Delete one note by its id (from list-notes).", intents: ["delete a note", "remove that note"], risk: "destructive",
    input: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 64, title: "Note id" } }, required: ["id"], additionalProperties: false } },
]);

const js = (value) => JSON.stringify(value);
const humanize = (key) => String(key).replace(/[-_]+/gu, " ").replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/^./u, (c) => c.toUpperCase());
const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "") || "app";
const tick = (text) => String(text).replace(/[`$\\]/gu, "");

/** A plain icon: a rounded square in a colour from the app id, with the name's first letter. */
export function starterIcon({ id, name }) {
  let hash = 0;
  for (const ch of String(id)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  const hue = hash % 360;
  const letter = (String(name).match(/[\p{L}\p{N}]/u)?.[0] || "A").toUpperCase().replace(/[<&>"]/gu, "");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 72% 58%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 70% 42%)"/></linearGradient></defs>
  <rect x="8" y="8" width="112" height="112" rx="28" fill="url(#g)"/>
  <rect x="8" y="8" width="112" height="56" rx="28" fill="white" opacity="0.10"/>
  <text x="64" y="84" text-anchor="middle" font-family="sans-serif" font-size="60" font-weight="700" fill="white">${letter}</text>
</svg>
`;
}

function example(schema) {
  if (!schema || schema.type !== "object") return {};
  const out = {};
  for (const key of schema.required || Object.keys(schema.properties || {}).slice(0, 1)) {
    const p = schema.properties?.[key] || {};
    out[key] = p.enum ? p.enum[0] : p.type === "number" || p.type === "integer" ? Math.max(1, p.minimum ?? 1) : p.type === "boolean" ? true : key === "id" ? "example-id" : "Example";
  }
  return out;
}

function field(key, p, required, keys) {
  const label = p.title || humanize(key);
  keys.add(label);
  if (p.enum) return `<label class="app-field">\${this.t(${js(label)})}<select name="${key}">${p.enum.map((v) => `<option value="${String(v).replace(/[<&>"`$\\]/gu, "")}">${String(v).replace(/[<&>"`$\\]/gu, "")}</option>`).join("")}</select></label>`;
  if (p.type === "boolean") return `<label class="app-field"><input type="checkbox" name="${key}" value="true"> \${this.t(${js(label)})}</label>`;
  const type = p.type === "number" || p.type === "integer" ? "number" : "text";
  const attrs = [`name="${key}"`, `type="${type}"`, required ? "required" : "",
    p.minimum !== undefined ? `min="${p.minimum}"` : "", p.maximum !== undefined ? `max="${p.maximum}"` : "",
    p.type === "integer" ? "step=\"1\"" : p.type === "number" ? "step=\"any\"" : "", p.maxLength ? `maxlength="${p.maxLength}"` : ""].filter(Boolean).join(" ");
  if (p.unit) keys.add(p.unit);
  const unit = p.unit ? `<span class="app-unit">\${this.t(${js(p.unit)})}</span>` : "";
  return `<label class="app-field grow">\${this.t(${js(label)})}<span class="app-row"><input class="grow" ${attrs}>${unit}</span></label>`;
}

function normaliseCommands(commands) {
  const list = Array.isArray(commands) && commands.length ? commands : DEFAULT_COMMANDS;
  return list.map((c) => ({
    id: slug(c.id).slice(0, 60), title: String(c.title || humanize(c.id)), description: String(c.description || c.title || humanize(c.id)),
    intents: Array.isArray(c.intents) && c.intents.length >= 2 ? c.intents.map(String) : [String(c.title || humanize(c.id)).toLowerCase(), ...(c.intents || []).map(String)].concat([`${humanize(c.id).toLowerCase()} please`]).slice(0, 3),
    risk: RISKS.has(c.risk) ? c.risk : "local-write", handler: "backend",
    ...(c.input && c.input.type === "object" ? { input: { additionalProperties: false, ...c.input } } : {}),
  }));
}

/**
 * The full-app template. Returns { "<relative path>": "<text>" }.
 * @param {{ id: string, name: string, description?: string, shell?: "single"|"tabs", commands?: object[] }} options
 */
export function fullAppStarter({ id, name, description, shell = "single", commands } = {}) {
  const tabs = shell === "tabs";
  const root = `${String(name).replace(/[^A-Za-z0-9]+/gu, "") || "My"}App`.replace(/^(\d)/u, "App$1");
  const title = tick(name).replace(/["<>&]/gu, "");
  const backend = normaliseCommands(commands);
  const lister = backend.find((c) => c.risk === "read" && !c.input?.required?.length);
  const remover = backend.find((c) => c.risk === "destructive" && c.input?.properties?.id);
  const forms = backend.filter((c) => c !== lister && c !== remover);
  const filter = { id: "filter-items", title: "Filter", description: "Show only the items whose text contains some words (empty shows all).", intents: ["filter the list", "show only", "search in the app"],
    risk: "read", handler: "frontend", input: { type: "object", properties: { text: { type: "string", maxLength: 200, title: "Search" } }, additionalProperties: false } };
  const keys = new Set([title, "Untitled", "All items", "Delete", "Delete this item?", "Couldn't load: {reason}"]);
  const appDescription = description && String(description).length >= 20 ? String(description).slice(0, 600)
    : `${name}: ${backend.map((c) => c.title.toLowerCase()).join(", ")}. Everything stays on this computer.`;

  const manifest = {
    schemaVersion: 1, id, kind: "app", name, version: "1.0.0", description: appDescription, category: "productivity", icon: "icon.svg",
    // None needed: the SDK applies the OS look by itself. Add one only when the app uses it.
    permissions: [],
    launch: { mode: "component", component: { module: `src/client/components/${root}.js`, export: root }, window: { modes: { normal: { width: 760, height: 600 } } } },
    backend: { mode: "proxy", entry: "src/server/main.js" },
    commands: [...backend, filter],
    screenshots: [{ scene: "main", title: `${name}` }],
  };

  // The view is designed, not generated from the schema: a hero with the primary action (the
  // first command that saves something), the other no-input commands as quick-action chips, the
  // saved items as a list with times and delete, a helpful empty state, and a search only once
  // the list is long. The agent then redesigns it for the app's purpose (a ring for a goal, ...).
  const primary = forms.find((c) => c.risk === "local-write" && c.input) || null;
  const quick = forms.filter((c) => c !== primary && !c.input && c.risk !== "destructive");
  const clearers = forms.filter((c) => c.risk === "destructive" && !c.input);
  const others = forms.filter((c) => c !== primary && !quick.includes(c) && !clearers.includes(c));
  for (const k of ["Everything stays on this computer.", "Saved", "Recent", "Search", "No matches", "Nothing matches {text}.", "Nothing here yet",
    "Add the first one above; it shows here with the time you added it.", "Quick actions"]) keys.add(k);
  const formFor = (c, variant) => {
    keys.add(c.title);
    const props = Object.entries(c.input?.properties || {});
    const required = new Set(c.input?.required || []);
    const confirm = c.risk === "destructive" ? ` data-confirm-key=${js(`${c.title}?`)}` : "";
    if (confirm) keys.add(`${c.title}?`);
    return `<form class="app-row" data-command="${c.id}"${confirm} aria-label="\${this.t(${js(c.title)})}">
          ${props.map(([k, p]) => field(k, p, required.has(k), keys)).join("\n          ")}
          \${this.button({ labelKey: ${js(c.title)}, type: "submit", variant: ${js(c.risk === "destructive" ? "danger" : variant)}${variant === "primary" ? ", iconName: \"plus\"" : ""} })}
        </form>`;
  };
  for (const c of [...quick, ...clearers]) { keys.add(c.title); if (c.risk === "destructive") keys.add(`${c.title}?`); }
  const heroActions = [
    primary ? `        ${formFor(primary, "primary")}` : "",
    quick.length ? `        \${this.quickActions([${quick.map((c) => `{ labelKey: ${js(c.title)}, commandId: ${js(c.id)} }`).join(", ")}])}` : "",
  ].filter(Boolean).join("\n");
  const otherBlocks = others.length ? `      <section class="app-card app-stack" aria-label="\${this.t(${js("More")})}">
        ${others.map((c) => formFor(c, "default")).join("\n        ")}
      </section>` : "";
  if (others.length) keys.add("More");
  const clearButtons = clearers.map((c) => `\${this.button({ labelKey: ${js(c.title)}, commandId: ${js(c.id)}, confirmKey: ${js(`${c.title}?`)}, variant: "quiet" })}`).join("");

  const component = `// ${title}: the app's window, on the OS app shell (the built-in apps' menu, ${tabs ? "tab strip" : "single-view bar"} and
// window controls; inside the OS's trusted frame the frame draws the window buttons). It runs on
// its own origin; theme tokens (var(--os-...)) give it the person's look, light/dark and accent.
// Buttons and forms name their command (data-command / commandId), so a click and the Assistant
// run the same command. Design it for what the app is for, with the UI kit: a hero
// (this.progressRing for a goal), this.quickActions, this.entryList, this.emptyState, this.stat.
// Every label goes through this.t() and is in assets/locales/en.json. See docs/ and app-spec §11.
import { AppShell, appmage, command, state } from "/app-sdk/app-shell";

export class ${root} extends AppShell {
  // ${tabs ? "Tabs: each tab keeps its own search; the shell remembers open tabs." : "One view. Set true when people open documents, places or lists side by side."}
  static tabs = ${tabs};
  static styles = \`
    .hero-count { inline-size: 9rem; block-size: 9rem; border-radius: var(--os-radius-pill, 999px); display: grid; place-content: center; text-align: center;
      background: color-mix(in srgb, var(--os-accent-default, Highlight) 16%, transparent); }
    /* Grows along a row only: in a column (a field's label and input) a 12rem basis is a height. */
    .app-row > .grow { flex: 1 1 12rem; min-inline-size: 0; }
    .list-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--app-space-3); }
    .list-head > h2 { flex: 1 1 auto; }
    .app-hero form { align-items: end; }
  \`;

  data = null;

  filterItems = command({
    id: "filter-items", description: ${js(filter.description)}, risk: "read",
    inputSchema: ${js(filter.input)},
    verify(input) { return this.filter === (input?.text || ""); },
  }, async function (input) {
    this.setFilter(input?.text || "");
    await this.render();
    return { shown: this.visible().length };
  });

  view = state({ id: ${js(`${slug(name)}.view`)}, description: "What the window shows: how many items, how many the search shows, and the search" }, function () {
    return { items: this.items().length, shown: this.visible().length, search: this.filter };
  });

  get filter() { return this.currentTab?.state.filter ?? ""; }

  setFilter(text) {
    const tab = this.currentTab;
    tab.state.filter = text;
    if (this.tabsEnabled) { this.setTabTitle(tab.id, text || this.t("All items")); this.saveTabState(); } else this.remember("filter", text);
  }

  createTab() { return { title: this.t("All items"), state: { filter: "" } }; }

  async load() {
    if (!this.tabsEnabled && this.currentTab && this.currentTab.state.filter === undefined) this.currentTab.state.filter = this.recall("filter", "");
    ${lister ? `this.data = await appmage.backend.call(${js(lister.id)});` : "this.data = null;"}
  }

  items() {
    const list = Array.isArray(this.data) ? this.data : this.data?.items;
    return Array.isArray(list) ? list : [];
  }

  visible() {
    const words = this.filter.toLowerCase();
    return this.items().filter((item) => !words || JSON.stringify(item).toLowerCase().includes(words));
  }

  /** Nothing is held unsaved (each change goes to the backend at once); keep the search. */
  async beforeClose() {
    if (!this.tabsEnabled) this.remember("filter", this.filter);
  }

  /** The store's screenshots open ?scene=main. */
  async showScene(scene) {
    if (scene === "main") await this.render();
  }

  /** One saved item as a list entry: its text, when it was added, and delete. */
  entryFor(item) {
    const text = typeof item === "object" && item ? (item.text ?? item.title ?? item.name ?? "") : item;
    return {
      primary: text || this.t("Untitled"), at: item?.at, iconName: "note",${remover ? `
      actions: item?.id ? this.iconButton({ labelKey: "Delete", commandId: ${js(remover.id)}, confirmKey: "Delete this item?", input: { id: String(item.id) } }) : "",` : ""}
    };
  }

  renderList() {
    const shown = this.visible();
    if (shown.length) return this.entryList(shown.map((item) => this.entryFor(item)), { labelKey: "Recent" });
    if (this.filter) return this.emptyState({ iconName: "search", titleKey: "No matches", messageKey: "Nothing matches {text}.", vars: { text: this.filter } });
    return this.emptyState({ iconName: "sparkle", titleKey: "Nothing here yet", messageKey: "Add the first one above; it shows here with the time you added it." });
  }

  renderWorkspace() {
    const count = this.items().length;
    return this.html\`<div class="app-stack">
      <section class="app-hero" aria-labelledby="app-title">
        <div class="hero-count">\${this.stat({ labelKey: "Saved", value: count })}</div>
        <div class="app-hero-body">
          <h1 class="app-heading" id="app-title">\${this.t(${js(title)})}</h1>
          <p class="app-muted">\${this.t("Everything stays on this computer.")}</p>
${heroActions}
        </div>
      </section>
${otherBlocks}
      <section class="app-stack" aria-labelledby="list-title">
        <div class="list-head">
          <h2 class="app-section-title" id="list-title">\${this.t("Recent")}</h2>
          \${count > 6 || this.filter ? this.html\`<form class="app-row" data-command="filter-items" role="search"><label class="app-field"><span class="app-visually-hidden">\${this.t("Search")}</span><input name="text" type="search" maxlength="200" placeholder="\${this.t("Search")}" value="\${this.filter}"></label></form>\` : ""}
          ${clearButtons ? `\${count ? this.html\`${clearButtons}\` : ""}` : ""}
        </div>
        \${this.renderList()}
      </section>
    </div>\`;
  }
}
`;

  const handlers = backend.map((c) => {
    if (c.risk === "read") return `app.command(${js(c.id)}, async () => ({ items: (await load()).items }));`;
    if (c.risk === "destructive" && c.input?.properties?.id) return `app.command(${js(c.id)}, async ({ id }) => {
  const data = await load();
  const before = data.items.length;
  data.items = data.items.filter((item) => item.id !== id);
  await save(data);
  return { deleted: before - data.items.length, count: data.items.length };
});`;
    if (c.risk === "destructive") return `app.command(${js(c.id)}, async () => {
  const data = await load();
  const deleted = data.items.length;
  await save({ items: [] });
  return { deleted, count: 0 };
});`;
    if (c.risk === "outward") return `app.command(${js(c.id)}, async () => {
  // It leaves this computer: write it (app.fetch, with a network:<host> permission for each site) before it is used.
  throw Object.assign(new Error(${js(`${c.title} is not written yet.`)}), { code: "NOT_IMPLEMENTED" });
});`;
    return `app.command(${js(c.id)}, async (${c.input ? "input" : ""}) => {
  const data = await load();
  data.items.unshift({ id: randomUUID().slice(0, 8), ${c.input ? "...input, " : ""}at: new Date().toISOString() });
  await save(data);
  return { saved: true, count: data.items.length };
});`;
  }).join("\n\n");

  const server = `// ${title}: the backend, in a sandbox of its own. It can write only app.dataDir and reach the
// OS only through app.os.call (checked against this app's permissions). Each command here is
// declared in app.json; the window and the Assistant call the same ones.
import { readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { app } from "@appmage/app-sdk/server";

const file = () => path.join(app.dataDir, "items.json");
const load = async () => { try { return JSON.parse(await readFile(file(), "utf8")); } catch { return { items: [] }; } };
const save = async (data) => { const tmp = \`\${file()}.tmp\`; await writeFile(tmp, JSON.stringify(data)); await rename(tmp, file()); };

${handlers}
`;

  const examples = Object.fromEntries(manifest.commands.map((c) => [c.id, [{ input: example(c.input) }]]));
  const usage = manifest.commands.map((c) => `- **${c.title}** (${c.risk}): ${c.description}`).join("\n");
  const docsIndex = `---
title: ${title}
description: ${appDescription.replace(/\n/gu, " ").slice(0, 200)}
---

# ${title}

${appDescription}

It opens in its own window with the AppMageOS menu and window controls, follows your theme and
light or dark mode, and keeps its data on this computer.

- [Using ${title}](usage.md)
`;
  const docsUsage = `---
title: Using ${title}
description: What ${title} does and how to ask the Assistant for it.
---

# Using ${title}

${usage}

Ask the Assistant in your own words (for example "${manifest.commands[0].intents[0]}"); it runs the same
commands as the buttons, and asks you first before anything hard to undo.
`;
  return {
    "app.json": JSON.stringify(manifest, null, 2),
    "icon.svg": starterIcon({ id, name }),
    [`src/client/components/${root}.js`]: component,
    "src/server/main.js": server,
    "assets/locales/en.json": `${JSON.stringify(Object.fromEntries([...keys].sort().map((k) => [k, k])), null, 2)}\n`,
    "docs/index.md": docsIndex,
    "docs/usage.md": docsUsage,
    "tests/commands.json": `${JSON.stringify(examples, null, 2)}\n`,
  };
}
