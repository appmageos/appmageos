// 2026-12-07: apps the Assistant builds use the OS's methods, and each keeps a compliance score:
// the full-app template uses the OS app shell and scores fully; the one compliance definition
// scores an app with a reason per failing item, reports it in the run check as a target (each
// missing item a warning; a low score never refuses a deploy, package or publish), and summarises
// for the store listing; the SDK shell's helpers run a person's click and the Assistant's call
// through one executor, draw the UI kit, and leave the window buttons to the OS's trusted frame.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCheck } from "../src/server/creations/CreationChecks.js";
import { fullAppStarter, starterIcon } from "../src/server/creations/AppStarters.js";
import { CATEGORIES, COMPLIANCE_BAR, complianceSummary, scoreApp } from "../src/server/creations/AppCompliance.js";

// The SDK shell imports "/app-sdk/app" (the URL an app page uses); map it to the real file.
// Node takes a module resolve hook; Bun has no module.register, so it takes a runtime plugin.
const APP_URL = new URL("../../../packages/app-sdk/src/client/app.js", import.meta.url);
if (globalThis.Bun) {
  const { mock } = await import("bun:test");
  const real = await import(fileURLToPath(APP_URL));
  mock.module("/app-sdk/app", () => real);
} else {
  register(`data:text/javascript,${encodeURIComponent(`
const APP = ${JSON.stringify(APP_URL.href)};
export async function resolve(specifier, context, next) {
  if (specifier === "/app-sdk/app") return { shortCircuit: true, url: APP };
  return next(specifier, context);
}`)}`);
}
const shellSdk = () => import("../../../packages/app-sdk/src/client/app-shell.js");

const tmp = (name) => mkdtemp(path.join(os.tmpdir(), `compliance-${name}-`));
const deps = (home) => ({ themes: {}, themeTokens: async () => ({}), artifacts: path.join(home, "artifacts") });

async function writeApp(folder, files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), typeof text === "string" ? text : JSON.stringify(text, null, 2));
  }
}

async function starterFolder(name, options = {}) {
  const folder = path.join(await tmp(name), "creation");
  const id = options.id || "local.me.Notes";
  await writeApp(folder, { "creation.json": { kind: "app", id, name: options.name || "Notes", request: "a notes app" }, ...fullAppStarter({ id, name: options.name || "Notes", ...options }) });
  return folder;
}

const failingIds = (result) => result.categories.flatMap((c) => c.items.filter((i) => !i.ok && i.available !== false).map((i) => `${c.id}.${i.id}`));

test("the full-app template uses the OS app shell and scores fully, single view and tabs", async () => {
  for (const shell of ["single", "tabs"]) {
    const folder = await starterFolder(`starter-${shell}`, { shell });
    const result = await runCheck(folder, deps(path.dirname(folder)));
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.equal(result.compliance.passesBar, true, result.compliance.failing.join("\n"));
    assert.equal(result.compliance.score, result.compliance.total);
    assert.ok(result.steps.some((s) => s.step === "compliance" && s.ok));
    const source = await readFile(path.join(folder, "src/client/components/NotesApp.js"), "utf8");
    assert.match(source, /import \{ AppShell, appmage, command, state \} from "\/app-sdk\/app-shell"/u);
    assert.match(source, new RegExp(`static tabs = ${shell === "tabs"};`, "u"));
    const manifest = JSON.parse(await readFile(path.join(folder, "app.json"), "utf8"));
    assert.equal(manifest.icon, "icon.svg");
    assert.ok(manifest.commands.every((c) => ["read", "local-write", "outward", "destructive"].includes(c.risk)));
  }
});

test("the template wires the app's own commands through app.json, backend, window, docs and examples", async () => {
  const commands = [
    { id: "add-water", title: "Add water", description: "Log a drink in millilitres.", intents: ["add water", "log a drink"], risk: "local-write",
      input: { type: "object", properties: { ml: { type: "integer", minimum: 1, maximum: 5000, title: "Millilitres" } }, required: ["ml"] } },
    { id: "today", title: "Today", description: "Today's drinks.", intents: ["how much water today", "water status"], risk: "read" },
    { id: "reset-today", title: "Reset today", description: "Clear today's drinks.", intents: ["reset today", "clear today"], risk: "destructive" },
  ];
  const folder = await starterFolder("custom", { id: "local.me.Water", name: "Water", commands });
  const result = await runCheck(folder, deps(path.dirname(folder)));
  assert.equal(result.ok, true, result.errors.join("\n"));
  const server = await readFile(path.join(folder, "src/server/main.js"), "utf8");
  for (const c of commands) assert.match(server, new RegExp(`app\\.command\\("${c.id}"`, "u"));
  const window = await readFile(path.join(folder, "src/client/components/WaterApp.js"), "utf8");
  assert.match(window, /data-command="add-water"/u);
  assert.match(window, /commandId: "reset-today", confirmKey: "Reset today\?"/u);
  // Designed, not generated: the save command is the hero's primary action; no key-to-words helper.
  assert.match(window, /class="app-hero"[\s\S]*data-command="add-water"[\s\S]*variant: "primary"/u);
  assert.match(window, /this\.emptyState\(/u);
  assert.doesNotMatch(window, /label\(key\)|Object\.entries\(this\.data\)/u);
  assert.match(window, /type="number" required min="1" max="5000" step="1"/u);
  const examples = JSON.parse(await readFile(path.join(folder, "tests/commands.json"), "utf8"));
  assert.deepEqual(examples["add-water"], [{ input: { ml: 1 } }]);
});

test("an app built the old way (own element, glyph icon, no docs) fails the check, each item with its reason", async () => {
  const folder = path.join(await tmp("legacy"), "creation");
  await writeApp(folder, {
    "creation.json": { kind: "app", id: "local.me.Old", name: "Old", request: "a water tracker" },
    "app.json": { schemaVersion: 1, id: "local.me.Old", kind: "app", name: "Old", version: "1.0.0", icon: "app", permissions: ["settings.read"],
      launch: { mode: "component", component: { module: "src/client/components/OldApp.js", export: "OldApp" } }, backend: { mode: "proxy", entry: "src/server/main.js" },
      commands: [{ id: "add", title: "Add", description: "Add one", intents: ["add"], risk: "local-write", handler: "backend" }] },
    "src/client/components/OldApp.js": "export class OldApp extends HTMLElement {\n  connectedCallback() { this.attachShadow({ mode: \"open\" }).innerHTML = `<button id=\"a\">Add</button>`; this.shadowRoot.getElementById(\"a\").onclick = () => { const n = prompt(\"How many?\"); this.shadowRoot.innerHTML = `<p>${n}</p>`; }; }\n}\n",
    "src/server/main.js": "import { app } from \"@appmage/app-sdk/server\";\napp.command(\"add\", async () => ({ ok: true }));\n",
  });
  const result = await runCheck(folder, deps(path.dirname(folder)));
  assert.equal(result.compliance.passesBar, false);
  assert.ok(result.steps.some((s) => s.step === "compliance" && s.ok && /target/u.test(s.detail)));
  const failing = failingIds(result.compliance);
  for (const id of ["identity.icon", "shell.extends-shell", "shell.window-size", "commands.state", "commands.intents", "safety.no-native-dialogs", "i18n.catalog", "docs.index", "privacy.safe-html", "media.scenes", "design.hero", "design.empty-state"]) {
    assert.ok(failing.includes(id), `${id} should fail; failing: ${failing.join(", ")}`);
  }
  // Every failing item says what to change; the check's warnings carry it to the agent, and none
  // of it is an error (the score is a target, not a gate).
  for (const category of result.compliance.categories) for (const item of category.items) if (!item.ok) assert.ok(item.reason && item.reason.length > 10, `${category.id}.${item.id} has no reason`);
  assert.ok(result.warnings.some((w) => /^Compliance: .*prompt\(\): use this\.ask/u.test(w)));
  assert.ok(!result.errors.some((e) => e.startsWith("Compliance")), result.errors.join("\n"));
});

test("small mistakes in a compliant app are caught one by one", async () => {
  const folder = await starterFolder("mutations");
  const file = path.join(folder, "src/client/components/NotesApp.js");
  const original = await readFile(file, "utf8");
  const cases = [
    [original.replace("this.t(\"Recent\")", "this.t(\"Latest\")"), "i18n.translated", /lacks "Latest"/u],
    [original.replace(/this\.emptyState\(/gu, "this.plainEmpty("), "design.empty-state", /emptyState/u],
    [original.replace("class=\"app-hero\"", "class=\"top\""), "design.hero", /hero/u],
    [original.replace(".grow { flex: 1 1 12rem; min-inline-size: 0; }", ".grow { flex: 1 1 12rem; min-inline-size: 0; padding: 12px; }"), "design.spacing-tokens", /--app-space/u],
    [original.replace("renderList() {", "renderStats() { return this.html`${Object.entries(this.data || {}).map(([key, value]) => this.html`<b>${this.t(key)}</b>${value}`)}`; }\n\n  renderList() {"), "design.no-raw-keys", /data keys/u],
    [original.replace("static tabs = false;", ""), "shell.shell-mode", /static tabs/u],
    [original.replace("filterItems = command({", "extra = command({ id: \"approve-share\", description: \"Approve\", risk: \"local-write\" }, function () {});\n  filterItems = command({"), "commands.front-declared", /approve-share/u],
    [original.replace("filterItems = command({", "extra = command({ id: \"approve-share\", description: \"Approve\", risk: \"local-write\" }, function () {});\n  filterItems = command({"), "safety.human-only", /humanOnly: true/u],
    [original.replace("<h1 class=\"app-heading\" id=\"app-title\">", "<div style=\"margin-left: 4px\"></div><h1 class=\"app-heading\" id=\"app-title\">"), "layout.logical", /margin-inline-start/u],
    [original.replace("async beforeClose() {", "async keep() {"), "state.before-close", /beforeClose/u],
    [`${original}\nconsole.log("x");\n`, "logging.no-console", /console\.log/u],
  ];
  for (const [text, id, reason] of cases) {
    await writeFile(file, text);
    const result = await scoreApp(folder);
    const [category, item] = id.split(".");
    const found = result.categories.find((c) => c.id === category).items.find((i) => i.id === item);
    assert.equal(found.ok, false, `${id} should fail`);
    assert.match(found.reason, reason);
    assert.equal(result.passesBar, false);
  }
  await writeFile(file, original);
  assert.equal((await scoreApp(folder)).passesBar, true);
});

// 2026-12-11 (s08): the helper's Subscriptions backend seeded four "sample" rows into the
// person's own store on first run, so the first total ($49.46) counted things the person never
// had and the Assistant had to explain them away. An app's data starts empty.
test("an app that seeds sample rows into the person's data fails starts-empty; the template passes", async () => {
  const folder = await starterFolder("seeded");
  const file = path.join(folder, "src/server/main.js");
  const original = await readFile(file, "utf8");
  const starts = (result) => result.categories.find((c) => c.id === "design").items.find((i) => i.id === "starts-empty");
  assert.equal(starts(await scoreApp(folder)).ok, true);
  const seeded = [
    `const SAMPLE_ITEMS = [{ id: "sample-cloud", name: "Cloud Storage", monthlyCost: 9.99, sample: true }];\n${original}`,
    `${original}\n// Seed sample subscriptions on first run.\n`,
    `${original}\nconst demoData = [{ name: "Gym" }];\n`,
  ];
  for (const text of seeded) {
    await writeFile(file, text);
    const found = starts(await scoreApp(folder));
    assert.equal(found.ok, false, text.slice(0, 80));
    assert.match(found.reason, /start empty/u);
  }
  await writeFile(file, original);
});

test("a low score is a target, not a gate: the check passes and lists what is missing as warnings", async () => {
  const folder = await starterFolder("low");
  const { rm } = await import("node:fs/promises");
  await rm(path.join(folder, "docs"), { recursive: true });
  const file = path.join(folder, "src/client/components/NotesApp.js");
  await writeFile(file, (await readFile(file, "utf8")).replace("async beforeClose() {", "async beforeClose() { if (!this.filter) alert(\"Saved\");"));
  const result = await runCheck(folder, deps(path.dirname(folder)));
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.ok(result.compliance.percent < 100);
  const ids = failingIds(result.compliance);
  for (const id of ["docs.index", "docs.usage", "safety.no-native-dialogs"]) assert.ok(ids.includes(id), id);
  assert.equal(result.warnings.filter((w) => w.startsWith("Compliance: ")).length, result.compliance.failing.length);
});

test("input fields may name their unit; the window shows it beside the title", async () => {
  const { checkCommands } = await import("../src/server/app-runtime/AppCommands.js");
  const command = (unit) => [{ id: "add", title: "Add", description: "Add water", intents: ["add", "log"], risk: "local-write", handler: "backend",
    input: { type: "object", properties: { ml: { type: "number", title: "Amount", ...(unit === undefined ? {} : { unit }) } }, required: ["ml"], additionalProperties: false } }];
  assert.deepEqual(checkCommands(command("ml"), { backendMode: "proxy" }).errors, []);
  assert.match(checkCommands(command(""), { backendMode: "proxy" }).errors.join(" "), /unit: a short unit/u);
  assert.match(checkCommands(command("a very long unit name"), { backendMode: "proxy" }).errors.join(" "), /unit/u);
  const files = fullAppStarter({ id: "local.me.W", name: "W", commands: command("ml") });
  assert.match(files["src/client/components/WApp.js"], /<span class="app-unit">\$\{this\.t\("ml"\)\}<\/span>/u);
  assert.equal(JSON.parse(files["assets/locales/en.json"]).ml, "ml");
  // A field with no title is named by the score, not shown as its key.
  const untitled = await starterFolder("untitled", { id: "local.me.W", name: "W", commands: [{ ...command()[0], input: { type: "object", properties: { ml: { type: "number" } }, required: ["ml"] } }] });
  const item = (await scoreApp(untitled)).categories.find((c) => c.id === "design").items.find((i) => i.id === "no-raw-keys");
  assert.equal(item.ok, false);
  assert.match(item.reason, /add\.ml/u);
});

test("one definition: the summary is derived from it, and items the platform lacks are shown, not counted", async () => {
  const result = await scoreApp(await starterFolder("summary"));
  const summary = complianceSummary(result);
  assert.deepEqual(summary.categories.map((c) => c.id), CATEGORIES.map((c) => c.id));
  const counted = CATEGORIES.flatMap((c) => c.items).filter((i) => i.available !== false).length;
  assert.equal(summary.total, counted);
  assert.equal(summary.percent, 100);
  assert.deepEqual(summary.categories.find((c) => c.id === "integration").pending, ["Its things in OmniSearch", "Opens files (Open With)", "Share target"]);
  assert.equal(COMPLIANCE_BAR, 1);
  assert.match(starterIcon({ id: "local.me.Notes", name: "Notes" }), /<svg[^>]*>[\s\S]*>N<\/text>/u);
});

test("SDK shell: commands need a risk; input is validated; human-only refuses the Assistant; verify is enforced", async () => {
  const sdk = await shellSdk();
  assert.throws(() => sdk.command({ id: "x", description: "x" }, () => {}), /needs risk/u);
  assert.throws(() => sdk.command({ id: "x", description: "x", risk: "local-write", humanOnly: true, everyday: true }, () => {}), /human-only/u);
  class Demo extends sdk.AppShell {
    count = 0;
    add = sdk.command({ id: "demo.add", description: "Add", risk: "local-write", inputSchema: { type: "object", properties: { n: { type: "integer", minimum: 1 } }, required: ["n"], additionalProperties: false },
      verify(input) { return this.count >= input.n; } }, function ({ n }) { this.count += n; return { count: this.count }; });
    lie = sdk.command({ id: "demo.lie", description: "Claims", risk: "local-write", verify() { return false; } }, function () { return {}; });
    approve = sdk.command({ id: "demo.approve", description: "The person's decision", risk: "local-write", humanOnly: true }, function () { return { approved: true }; });
    view = sdk.state({ id: "demo.view", description: "Count" }, function () { return { count: this.count }; });
  }
  const shell = new Demo();
  shell.registerCapabilities();
  assert.deepEqual(await shell.add({ n: 2 }), { ok: true, verified: true, result: { count: 2 } });
  await assert.rejects(shell.runCommand("demo.add", { n: 0 }, { source: "agent" }), /at least 1/u);
  await assert.rejects(shell.runCommand("demo.add", { n: 1, extra: 1 }, { source: "agent" }), /not an input/u);
  await assert.rejects(shell.runCommand("demo.lie", {}, { source: "agent" }), (e) => e.code === "VERIFICATION_FAILED");
  await assert.rejects(shell.runCommand("demo.approve", {}, { source: "agent" }), (e) => e.code === "HUMAN_ONLY");
  assert.deepEqual((await shell.runCommand("demo.approve", {}, { source: "human" })).result, { approved: true });
  await assert.rejects(shell.runCommand("demo.missing", {}, { source: "agent" }), (e) => e.code === "TARGET_NOT_FOUND");
  assert.deepEqual(await sdk.appmage.commands.run("demo.add", { n: 1 }), { ok: true, verified: true, result: { count: 3 } });
  assert.deepEqual(await sdk.appmage.states.read("demo.view"), { count: 3 });
  assert.deepEqual(shell.commandList().map((c) => c.id).sort(), ["demo.add", "demo.approve", "demo.lie"]);
});

test("SDK shell: escaping, translation, tabs and form input helpers", async () => {
  const sdk = await shellSdk();
  assert.equal(sdk.html`<b>${"<x>"}</b>${sdk.html`<i>${"&"}</i>`}`.text, "<b>&lt;x&gt;</b><i>&amp;</i>");
  const t = sdk.createTranslator({ "Hello {name}": "Hola {name}" });
  assert.equal(t("Hello {name}", { name: "Ana" }), "Hola Ana");
  assert.equal(t("Missing"), "Missing");
  assert.deepEqual(sdk.languageChain("pt-BR"), ["pt-BR", "pt", "en"]);
  assert.equal(sdk.isRtl("ar-EG"), true);
  assert.equal(sdk.sizeClass(420), "phone");
  assert.equal(sdk.sizeClass(1200), "desktop");
  const tabs = new sdk.TabModel();
  const a = tabs.open({ title: "A" });
  const b = tabs.open({ title: "B" });
  assert.equal(tabs.active, b.id);
  tabs.close(b.id);
  assert.equal(tabs.active, a.id);
  const restored = new sdk.TabModel(JSON.parse(JSON.stringify(tabs.toJSON())));
  assert.notEqual(restored.open({ title: "C" }).id, a.id);
  assert.equal(restored.tabs.length, 2);
  const schema = { type: "object", properties: { ml: { type: "integer" }, note: { type: "string" }, ok: { type: "boolean" } }, required: ["ml"] };
  assert.deepEqual(sdk.coerceInput(schema, { ml: "250", note: "", ok: "on" }), { ml: 250, ok: true });
});

test("SDK shell: inside the OS's trusted frame the page draws no window buttons; the UI kit's pieces", async () => {
  const sdk = await shellSdk();
  assert.equal(sdk.hasTrustedFrame({ hostname: "water-1a2b.app.localhost" }, undefined), true);
  assert.equal(sdk.hasTrustedFrame({ hostname: "localhost" }, undefined), false);
  assert.equal(sdk.hasTrustedFrame({ hostname: "water.app.localhost" }, { trustedFrame: false }), false);
  const shell = new sdk.AppShell();
  const ring = shell.progressRing({ value: 1500, max: 2000, label: "Today's water", valueText: "1,500", caption: "of 2,000 ml" }).text;
  assert.match(ring, /role="progressbar" aria-label="Today&#39;s water" aria-valuemin="0" aria-valuemax="2000" aria-valuenow="1500"/u);
  assert.match(ring, /stroke-dasharray="75\.00 100"/u);
  assert.doesNotMatch(ring, /data-done/u);
  assert.match(shell.progressRing({ value: 2500, max: 2000 }).text, /data-done[\s\S]*aria-hidden[\s\S]*100%/u);
  assert.match(shell.stat({ label: "Left", value: 1250, unit: "ml" }).text, /<span class="app-stat-label">Left<\/span><span class="app-stat">1,250<span class="app-unit">ml<\/span>/u);
  const chips = shell.quickActions([{ label: "+250 ml", commandId: "add-water", input: { ml: 250 } }]).text;
  assert.match(chips, /role="group" aria-label="Quick actions"[\s\S]*data-variant="chip" data-command="add-water" data-input="\{&quot;ml&quot;:250\}"/u);
  const list = shell.entryList([{ primary: "250 ml", at: new Date().toISOString(), iconName: "drop", actions: shell.iconButton({ labelKey: "Remove", commandId: "delete-drink", input: { id: "a" }, confirmKey: "Remove?" }) }]).text;
  assert.match(list, /<time class="app-entry-time" datetime="[^"]+">/u);
  assert.match(list, /data-variant="icon" aria-label="Remove"[^>]*data-command="delete-drink"[^>]*data-confirm-key="Remove\?"/u);
  assert.match(shell.emptyState({ title: "No water yet", message: "Tap +250 ml." }).text, /class="app-empty-state"[\s\S]*<h2>No water yet<\/h2><p>Tap \+250 ml\.<\/p>/u);
  assert.ok(sdk.ICON_NAMES.includes("drop") && sdk.ICON_NAMES.includes("trash"));
});

// 2026-12-09 (APP-refresh): Habit Tracker kept the template's `.grow { flex: 1 1 12rem }` on an
// input placed straight in its column `.app-field` label, so the name box was 12rem tall.
test("a field's input keeps its height: the template grows along rows only and the UI kit pins inputs", async () => {
  const shell = await readFile(fileURLToPath(new URL("../../../packages/app-sdk/src/client/app-shell.js", import.meta.url)), "utf8");
  assert.match(shell, /\.app-field > input, \.app-field > select \{ flex: none; \}/u, "the UI kit keeps a field's input at its own height");
  for (const shellKind of ["single", "tabs"]) {
    const files = fullAppStarter({ id: "local.me.Habits", name: "Habits", shell: shellKind, commands: [
      { id: "add-habit", title: "Add habit", risk: "local-write", input: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 80, title: "Habit name" } }, required: ["name"] } },
      { id: "list-habits", title: "List habits", risk: "read" }] });
    const component = files["src/client/components/HabitsApp.js"];
    assert.doesNotMatch(component, /^\s*\.grow\s*\{/mu, "no bare .grow: in a column its basis is a height");
    assert.match(component, /\.app-row > \.grow \{ flex: 1 1 12rem;/u);
    assert.match(component, /<span class="app-row"><input class="grow" name="name"/u, "the template's growing input sits in a row");
  }
});

test("App Center shows a listing's score from the listing's own categories", async () => {
  const { StoreDetailsSection } = await import("../../app-center/src/client/StoreViews.js");
  const summary = complianceSummary(await scoreApp(await starterFolder("listing")));
  const section = new StoreDetailsSection({ t: (s, vars = {}) => s.replace(/\{(\w+)\}/gu, (m, k) => vars[k] ?? m), escape: (v) => String(v).replace(/[<&>"]/gu, "") });
  const markup = section.html({ id: "local.me.Notes", compliance: summary });
  assert.ok(markup.includes(`100%</strong> · ${summary.total} of ${summary.total} checks pass`));
  for (const category of summary.categories.filter((c) => c.total)) assert.ok(markup.includes(`<span>${category.label}</span><span>${category.passed}/${category.total}</span>`), category.id);
  assert.match(markup, /Not yet open to installed apps: Its things in OmniSearch/u);
  assert.doesNotMatch(section.html({ id: "x" }), /Works like a built-in app/u);
  // The store listing's summary reaches the details page through the catalog record.
  const { storeRecord } = await import("../src/server/services/app-center/StoreSource.js");
  assert.deepEqual(storeRecord({ id: "local.me.Notes", kind: "app", compliance: summary }).compliance, summary);
  assert.equal(storeRecord({ id: "x", kind: "app" }).compliance, null);
});

test("App Center says what an app asks for first and what it can do from the start", async () => {
  const { StoreDetailsSection } = await import("../../app-center/src/client/StoreViews.js");
  const { describePermissions } = await import("../src/server/permissions/AppPermissions.js");
  const section = new StoreDetailsSection({ t: (s) => `[${s}]`, escape: (v) => String(v).replace(/[<&>"]/gu, "") });
  const markup = section.html({ id: "local.me.Notes", asksFor: describePermissions(["notifications", "network:api.example.org", "<b>new"]) });
  const asks = markup.indexOf("[It asks you before it can:]"), open = markup.indexOf("[Without asking, it can:]");
  assert.ok(asks > 0 && open > asks, "what stays off comes first");
  const at = markup.indexOf("[reach the internet] <span>(api.example.org)</span>");
  assert.ok(at > asks && at < open, "the site is named");
  assert.ok(markup.indexOf("[show notifications]") > open);
  assert.ok(!markup.includes("<b>new"), "an unknown entry is shown as text");
  assert.match(section.html({ id: "x" }), /\[No special permissions\.\]/u);
});
