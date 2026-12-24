// Everything the Assistant builds is a project, checked (per kind) and reviewed before
// it is deployed; a deploy is atomic and keeps the previous version; app packages carry a trust
// the installer sets and a data folder that survives updates.
import { installPackage } from "./helpers/folder-installed-app.js"; // as an earlier release left it
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ThemeService from "../src/server/services/ThemeService.js";
import CreationService from "../src/server/services/CreationService.js";
import { runCheck } from "../src/server/creations/CreationChecks.js";
import { checkManifest, listPackages, rollbackPackage, uninstallPackage, appDataFolder, registryEntries } from "../src/server/creations/AppPackages.js";
import { parseReview, CreationReviewer } from "../src/server/creations/CreationReview.js";
import { lintText } from "../src/server/creations/UiKitLint.js";
import { fullAppStarter } from "../src/server/creations/AppStarters.js";
import { deployPending } from "../src/server/ai/tools/DeployPending.js";
import { extensionsRoot, listInstalled, readInstalled } from "../src/server/desktop/UserExtensions.js";
import { themeManifest } from "./helpers/theme-manifests.js";

const SYSTEM = path.resolve(import.meta.dirname, "../src/server/defaults/themes");
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const tmp = (name) => mkdtemp(path.join(os.tmpdir(), `creation-${name}-`));

async function themeService(home) {
  const userDir = path.join(home, ".config", "appmage", "themes");
  const svc = Object.create(ThemeService.prototype);
  svc.getDirectories = async () => ({ systemDir: SYSTEM, userDir, user: { home } });
  svc.configService = { chownToUser() {}, getSettings: async () => ({}), saveSettings: async () => {} };
  Object.defineProperty(svc, "log", { value: quiet });
  return svc;
}
// Orion's tokens; its pictures stay in Orion's folder (a theme built from it brings its own).
const orion = async () => { const { wallpaper, ...look } = themeManifest("orion"); return look; };

async function write(folder, files) {
  await mkdir(folder, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), typeof text === "string" ? text : JSON.stringify(text, null, 2));
  }
}

const creation = (kind, id, extra = {}) => ({ "creation.json": { kind, id, name: `${id} name`, request: `make a ${kind} called ${id}`, ...extra } });
const goodWidget = (id = "clock-test", body = "<div style=\"color: var(--os-text-primary)\">12:00</div>") => ({
  ...creation("widget", id),
  "extension.json": { id, name: "Clock", kind: "widget", entry: "index.html", icon: "clock", size: { w: 200, h: 120 } },
  "index.html": body,
});

/** A renderer stand-in: what a page "did" is decided by markers in its HTML. */
const fakeRender = async (pages) => {
  const out = {};
  for (const page of pages) {
    const html = await readFile(page.html, "utf8");
    if (html.includes("THROWS")) out[page.id] = { ok: true, errors: ["TypeError: x is undefined (line 3)"], text: 5, elements: 1, canvases: 0 };
    else if (html.includes("BLANK")) out[page.id] = { ok: true, errors: [], text: 0, elements: 0, canvases: 0 };
    else out[page.id] = { ok: true, errors: [], text: 12, elements: 3, canvases: 0, screenshot: page.out };
  }
  return out;
};

async function deps(home, extra = {}) {
  return { themes: await themeService(home), themeTokens: async () => (await orion()).tokens.light, render: fakeRender, artifacts: path.join(home, "artifacts"), ...extra };
}

// ── run check per kind ──

test("theme: valid tokens pass; unreadable text fails with the measured contrast", async () => {
  const home = await tmp("theme");
  const base = await orion();
  delete base.flagship; delete base.default; delete base.looksLike;
  const folder = path.join(home, "p", "creation");
  await write(folder, { ...creation("theme", "forest-test"), "theme.json": { ...base, id: "forest-test", name: "Forest Test" } });
  const ok = await runCheck(folder, await deps(home));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.ok(ok.steps.some((s) => s.step === "tokens validate" && s.ok));

  const ghost = { ...base, id: "forest-test", name: "Ghost", tokens: { ...base.tokens, light: { ...base.tokens.light, "--os-text-primary": "#f4f4f4" } } };
  await write(folder, { "theme.json": ghost });
  const bad = await runCheck(folder, await deps(home));
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(" "), /contrast|readable|4\.5/iu);
});

test("theme: an id that differs from creation.json is an exact error", async () => {
  const home = await tmp("theme-id");
  const base = await orion();
  delete base.flagship; delete base.default; delete base.looksLike;
  const folder = path.join(home, "creation");
  await write(folder, { ...creation("theme", "forest-test"), "theme.json": { ...base, id: "other-id", name: "X" } });
  const result = await runCheck(folder, await deps(home));
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /theme\.json id "other-id" differs/u);
});

test("widget: mounts and renders headless in light and dark; screenshots go to the review", async () => {
  const home = await tmp("widget");
  const folder = path.join(home, "creation");
  await write(folder, goodWidget());
  const result = await runCheck(folder, await deps(home));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(result.screenshots.light && result.screenshots.dark);
  assert.ok(result.steps.some((s) => /renders headless/u.test(s.step) && s.ok));
});

test("widget: a script error, a blank result and literal styles each fail with the reason", async () => {
  const home = await tmp("widget-bad");
  const folder = path.join(home, "creation");
  await write(folder, goodWidget("clock-test", "<script>THROWS</script><div>x</div>"));
  const throws = await runCheck(folder, await deps(home));
  assert.equal(throws.ok, false);
  assert.match(throws.errors.join(" "), /script failed: TypeError/u);

  await write(folder, goodWidget("clock-test", "<div>BLANK</div>"));
  const blank = await runCheck(folder, await deps(home));
  assert.match(blank.errors.join(" "), /drew nothing/u);

  await write(folder, goodWidget("clock-test", "<div style=\"color: #ff0000; font-size: 13px\">hi</div>"));
  const lint = await runCheck(folder, await deps(home));
  assert.equal(lint.ok, false);
  assert.match(lint.errors.join(" "), /literal colour/u);
  assert.match(lint.errors.join(" "), /px font size/u);
});

test("applet: the manifest kind must match creation.json, and the size must fit the panel", async () => {
  const home = await tmp("applet");
  const folder = path.join(home, "creation");
  await write(folder, { ...creation("applet", "dot-test"), "extension.json": { id: "dot-test", name: "Dot", kind: "widget", size: { w: 400, h: 300 } }, "index.html": "<b>.</b>" });
  const result = await runCheck(folder, await deps(home));
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /kind "widget" differs from creation\.json kind "applet"/u);
});

test("experience: it must parse, be an EntryPoint, and draw frames when opened", async () => {
  const home = await tmp("experience");
  const folder = path.join(home, "creation");
  const source = "const ExperienceSDK = window.AppMageExperienceSDK;\nclass Cube extends ExperienceSDK.EntryPoint { async mount(ctx) { } }\nExperienceSDK.register?.(Cube);\n";
  let live = { ok: true, frames: 24, entities: 2 };
  const withLive = async () => deps(home, { experience: { liveCheck: async () => live } });
  await write(folder, { ...creation("experience", "cube-test", { category: "object-centric" }), "entrypoint.js": source });
  assert.equal((await runCheck(folder, await withLive())).ok, true);

  live = { ok: false, error: "It loaded but drew no frames." };
  const noFrames = await runCheck(folder, await withLive());
  assert.equal(noFrames.ok, false);
  assert.match(noFrames.errors.join(" "), /drew no frames/u);

  await write(folder, { "entrypoint.js": "class Cube extends ExperienceSDK.EntryPoint { mount( {" });
  const broken = await runCheck(folder, await withLive());
  assert.match(broken.errors.join(" "), /does not parse/u);

  await write(folder, { "entrypoint.js": "export const x = 1;\n" });
  const notEntry = await runCheck(folder, await withLive());
  assert.match(notEntry.errors.join(" "), /extends ExperienceSDK\.EntryPoint/u);
});

test("app: a web app needs a valid manifest and a page that answers; it is exempt from the lint", async () => {
  const home = await tmp("webapp");
  const folder = path.join(home, "creation");
  await write(folder, { ...creation("app", "local.me.Notes"), "app.json": { schemaVersion: 1, id: "local.me.Notes", kind: "web", name: "Notes", url: "https://notes.example.org/", permissions: [] } });
  const ok = await runCheck(folder, await deps(home, { fetch: async () => ({ status: 200 }) }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const down = await runCheck(folder, await deps(home, { fetch: async () => ({ status: 503 }) }));
  assert.match(down.errors.join(" "), /HTTP 503/u);
});

test("app: a component app declares commands, passes the lint and starts; a bare app's low compliance score is a warning, not a refusal", async () => {
  const home = await tmp("compapp");
  const folder = path.join(home, "creation");
  await write(folder, {
    ...creation("app", "local.me.Water"),
    "app.json": { id: "local.me.Water", kind: "app", name: "Water", launch: { mode: "component", component: { module: "src/client/components/WaterApp.js", export: "WaterApp" } }, backend: { mode: "none" }, permissions: [] },
    "src/client/components/WaterApp.js": "export class WaterApp { addGlassCommand = command({ id: \"water.add\", description: \"Add a glass\", risk: \"local-write\" }, () => {}); }\n",
    "src/client/water.css": ".x { color: var(--os-text-primary); }\n",
  });
  const result = await runCheck(folder, await deps(home));
  assert.ok(result.steps.some((s) => s.step === "commands declared" && s.ok && /water\.add/u.test(s.detail)));
  assert.ok(result.steps.some((s) => s.step === "starts" && s.ok));
  assert.ok(result.steps.some((s) => s.step === "UI-kit lint" && s.ok));
  // 2026-12-07: the compliance score is a target the Assistant works toward, never a gate: the
  // check passes, reports the score, and lists each missing item as a warning.
  assert.equal(result.ok, true, result.errors.join(" "));
  assert.ok(result.compliance.percent < 100);
  assert.ok(result.steps.some((s) => s.step === "compliance" && s.ok && /target 100%/u.test(s.detail)));
  assert.ok(!result.errors.some((e) => e.startsWith("Compliance: ")));
  assert.ok(result.warnings.some((w) => w.startsWith("Compliance: ")));
});

test("app: the full-app starter passes the check; a backend command without its handler is refused", async () => {
  const home = await tmp("fullapp");
  const folder = path.join(home, "creation");
  const files = fullAppStarter({ id: "local.me.Water", name: "Water Tracker" });
  await write(folder, { ...creation("app", "local.me.Water"), ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, k.endsWith(".json") ? JSON.parse(v) : v])) });
  const ok = await runCheck(folder, await deps(home));
  assert.equal(ok.ok, true, ok.errors.join(" "));
  assert.ok(ok.steps.some((s) => s.step === "commands declared" && /add-note/u.test(s.detail)));
  await writeFile(path.join(folder, "src/server/main.js"), "import { app } from \"@appmage/app-sdk/server\";\napp.command(\"list-notes\", async () => ({ notes: [] }));\n");
  const missing = await runCheck(folder, await deps(home));
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(" "), /no app\.command\("add-note"/u);
});

test("installed component apps reach the launcher on their own origin; web apps open their page", async () => {
  const home = await tmp("registry");
  const web = path.join(home, "web");
  await write(web, { "app.json": { id: "local.me.Site", kind: "web", name: "Site", url: "https://site.example.org/" } });
  await installPackage({ home, folder: web, trust: "local" });
  const full = path.join(home, "full");
  await write(full, Object.fromEntries(Object.entries(fullAppStarter({ id: "local.me.Water", name: "Water" })).map(([k, v]) => [k, k.endsWith(".json") ? JSON.parse(v) : v])));
  await installPackage({ home, folder: full, trust: "local" });
  const entries = await registryEntries(home);
  assert.equal(entries.find((e) => e.id === "local.me.Site")?.launchMode, "web");
  assert.equal(entries.find((e) => e.id === "local.me.Water")?.launchMode, "external");
});

// ── manifests and packages (phase 2) ──

test("a package can't declare its own trust; session backends and start-at-login are refused", () => {
  assert.match(checkManifest({ id: "local.me.A1", kind: "web", name: "A", url: "https://a.example.org/", trust: "system" }).errors.join(" "), /trust: set by the installer/u);
  const sessionBackend = checkManifest({ id: "local.me.A2", kind: "app", name: "A", launch: { mode: "component", component: { module: "src/a.js", export: "A" } }, backend: { mode: "session" } });
  assert.match(sessionBackend.errors.join(" "), /only apps in the OS image run inside the session server/u);
  const atLogin = checkManifest({ id: "local.me.A3", kind: "app", name: "A", permissions: ["background"], launch: { mode: "component", component: { module: "src/a.js", export: "A" } }, backend: { mode: "proxy", startPolicy: "session" } });
  assert.match(atLogin.errors.join(" "), /needs the person to grant the "background" permission/u);
  const granted = checkManifest({ id: "local.me.A3", kind: "app", name: "A", permissions: ["background"], launch: { mode: "component", component: { module: "src/a.js", export: "A" } }, backend: { mode: "proxy", entry: "src/server/main.js", startPolicy: "session" } }, { grants: ["background"] });
  assert.deepEqual(granted.errors, []);
  assert.match(checkManifest({ id: "org.appmage.Files", kind: "web", name: "F", url: "https://x.example.org/" }).errors.join(" "), /reserved/u);
  assert.match(checkManifest({ id: "local.me.A4", kind: "web", name: "A", url: "http://x.example.org/" }).errors.join(" "), /https/u);
  assert.match(checkManifest({ id: "local.me.A5", kind: "web", name: "A", url: "https://x.example.org/", permissions: ["root"] }).errors.join(" "), /"root" is not a permission/u);
  const web = (permissions) => checkManifest({ id: "local.me.A5", kind: "web", name: "A", url: "https://x.example.org/", permissions }).errors.join(" ");
  assert.match(web(["network"]), /name each site the app connects to/u);
  assert.equal(web(["network:api.example.org", "settings.read:display"]), "");
  assert.deepEqual(checkManifest({ id: "local.me.A6", kind: "web", name: "A", url: "https://x.example.org/" }).manifest.permissions, []);
});

test("one install path: trust is set by the installer, data survives updates and rollback, uninstall asks about data", async () => {
  const home = await tmp("pkg");
  const src = path.join(home, "src");
  await write(src, { "app.json": { id: "local.me.Notes", kind: "web", name: "Notes", url: "https://notes.example.org/", permissions: ["notifications"] } });
  const first = await installPackage({ home, folder: src, trust: "local" });
  assert.equal(first.app.trust, "local");
  await writeFile(path.join(appDataFolder(home, "local.me.Notes"), "saved.txt"), "keep me");
  await write(src, { "app.json": { id: "local.me.Notes", kind: "web", name: "Notes 2", url: "https://notes.example.org/v2", permissions: [] } });
  const second = await installPackage({ home, folder: src, trust: "local" });
  assert.equal(second.replaced, 1);
  assert.equal(await readFile(path.join(appDataFolder(home, "local.me.Notes"), "saved.txt"), "utf8"), "keep me");
  assert.equal((await listPackages(home))[0].name, "Notes 2");
  await rollbackPackage({ home, id: "local.me.Notes" });
  assert.equal((await listPackages(home))[0].name, "Notes");
  assert.equal((await registryEntries(home))[0].launchMode, "web");
  await assert.rejects(installPackage({ home, folder: src, trust: "system" }), { code: "INVALID_TRUST" });
  await assert.rejects(uninstallPackage({ home, id: "local.me.Notes" }), { code: "ASK_KEEP_DATA" });
  await uninstallPackage({ home, id: "local.me.Notes", keepData: true });
  assert.equal(await readFile(path.join(appDataFolder(home, "local.me.Notes"), "saved.txt"), "utf8"), "keep me");
  await installPackage({ home, folder: src, trust: "side-loaded" });
  assert.equal((await listPackages(home))[0].trust, "side-loaded");
  await uninstallPackage({ home, id: "local.me.Notes", keepData: false });
  assert.equal(await stat(appDataFolder(home, "local.me.Notes")).catch(() => null), null);
});

// ── deploy: refusal, review findings, rollback ──

async function service(home, { review } = {}) {
  const projectRoot = path.join(home, "projects", "widget-clock-test");
  const themes = await themeService(home);
  const emitted = [];
  const appServer = {
    io: { emit: (event, detail) => emitted.push({ event, detail }) },
    getService: async (name) => ({
      ThemeService: themes,
      ProjectWorkspaceService: { listWorkspaces: async () => ({ projects: [{ id: "widget-clock-test", projectRoot }] }) },
      OSConfigurationService: { getSettings: async () => ({ themeId: "orion" }) },
      AIAgentService: { getAgentConfig: async () => ({ creationReview: true }), backgroundModelFor: async () => ({ source: "background", model: "m" }), inference: {} },
    })[name],
    getContextManager: () => null,
  };
  const svc = new CreationService(appServer);
  Object.defineProperty(svc, "log", { value: quiet });
  svc.identity = { requireCurrentUser: () => ({ home }) };
  svc.env = {};
  svc.render = fakeRender;
  svc.reviewer = { review: review || (async () => ({ ran: true, verdict: "pass", findings: [], model: "gemini/m" })) };
  return { svc, folder: path.join(projectRoot, "creation"), emitted };
}

test("deploy refuses a failed check and installs nothing", async () => {
  const home = await tmp("deploy-refuse");
  const { svc, folder } = await service(home);
  await write(folder, goodWidget("clock-test", "<div style=\"color: #123456\">x</div>"));
  const result = await svc.deploy({ project: "widget-clock-test" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "CHECK_FAILED");
  assert.equal(result.deployed, false);
  assert.match(result.errors.join(" "), /literal colour/u);
  assert.deepEqual(await listInstalled(home), []);
});

test("a blocking review finding returns to the agent and deploys nothing; suggestions don't block", async () => {
  const home = await tmp("deploy-review");
  let verdict = { ran: true, verdict: "fix", findings: [{ severity: "blocker", text: "It shows 12:00 but the person asked for a countdown." }], model: "gemini/m" };
  const { svc, folder } = await service(home, { review: async () => verdict });
  await write(folder, goodWidget());
  const blocked = await svc.deploy({ project: "widget-clock-test" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "REVIEW_FINDINGS");
  assert.match(blocked.findings[0].text, /countdown/u);
  assert.deepEqual(await listInstalled(home), []);

  verdict = { ran: true, verdict: "pass", findings: [{ severity: "suggestion", text: "Slightly larger digits would read better." }], model: "gemini/m" };
  await write(folder, { "index.html": "<div style=\"color: var(--os-text-primary)\">25:00</div>" });
  const deployed = await svc.deploy({ project: "widget-clock-test" });
  assert.equal(deployed.ok, true, JSON.stringify(deployed));
  assert.equal(deployed.review.findings[0].severity, "suggestion");
});

test("deploy keeps the previous version; rollback returns to it, and the first deploy rolls back to not installed", async () => {
  const home = await tmp("deploy-rollback");
  const { svc, folder, emitted } = await service(home);
  await write(folder, goodWidget("clock-test", "<div style=\"color: var(--os-text-primary)\">Hello</div>"));
  const v1 = await svc.deploy({ project: "widget-clock-test" });
  assert.equal(v1.ok, true, JSON.stringify(v1));
  assert.equal(v1.previous, -1);
  assert.ok(emitted.some((e) => e.event === "user-extensions-changed" && e.detail.action === "installed"));
  await write(folder, { "index.html": "<div style=\"color: var(--os-text-primary)\">Goodbye</div>" });
  const v2 = await svc.deploy({ project: "widget-clock-test" });
  assert.equal(v2.version, 2);
  const installed = () => readFile(path.join(extensionsRoot(home), "clock-test", "index.html"), "utf8");
  assert.match(await installed(), /Goodbye/u);
  const back = await svc.rollback({ project: "widget-clock-test" });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.match(await installed(), /Hello/u);
  // Forward again (rollback of a rollback), then all the way back past the first deploy.
  await svc.rollback({ project: "widget-clock-test" });
  assert.match(await installed(), /Goodbye/u);
  const fresh = await tmp("deploy-first");
  const one = await service(fresh);
  await write(one.folder, goodWidget());
  await one.svc.deploy({ project: "widget-clock-test" });
  assert.equal((await listInstalled(fresh)).length, 1);
  await one.svc.rollback({ project: "widget-clock-test" });
  assert.deepEqual(await listInstalled(fresh), []);
});

test("a deploy that fails while installing leaves the live version and the history as they were", async () => {
  const home = await tmp("deploy-atomic");
  const { svc, folder } = await service(home);
  await write(folder, goodWidget());
  await svc.deploy({ project: "widget-clock-test" });
  const original = svc.install.bind(svc);
  svc.install = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
  const failed = await svc.deploy({ project: "widget-clock-test" });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Nothing was deployed: disk full/u);
  svc.install = original;
  const state = JSON.parse(await readFile(path.join(svc.stateDir("widget", "clock-test"), "state.json"), "utf8"));
  assert.equal(state.current, 1);
  assert.deepEqual((await readdir(path.join(svc.stateDir("widget", "clock-test"), "versions"))).sort(), ["1"]);
});

// ── the agent side ──

test("a file written into a creation project is not live until CreationRpc.deploy", async () => {
  const home = await tmp("pending");
  const folder = path.join(home, "projects", "widget-x", "creation");
  await write(folder, goodWidget("x-test"));
  const note = await deployPending(path.join(folder, "index.html"));
  assert.match(note, /CreationRpc\.deploy \{"project":".*widget-x"\}/u);
  assert.equal(await deployPending(path.join(home, "notes.txt")), null);
});

test("review answers: a blocker means fix; a fix without a blocker passes; junk is unreadable", () => {
  assert.equal(parseReview("{\"verdict\":\"fix\",\"findings\":[{\"severity\":\"blocker\",\"text\":\"Dark text on dark.\"}]}").verdict, "fix");
  assert.equal(parseReview("{\"verdict\":\"fix\",\"findings\":[{\"severity\":\"suggestion\",\"text\":\"Bigger.\"}]}").verdict, "pass");
  assert.equal(parseReview("no json"), null);
});

test("the UI-kit lint names the line and the fix", () => {
  const found = lintText(".a {\n  color: #fff;\n  transition: opacity 200ms;\n  border-radius: var(--os-radius-md);\n}", { file: "a.css" });
  assert.deepEqual(found.map((f) => [f.rule, f.line]), [["color", 2], ["motion", 3]]);
});

test("a web app may show its own site's icon (https, same host as its url), not another site's", () => {
  const base = { id: "local.me.Omnix", kind: "web", name: "Omnix", url: "https://omnix.example.org/" };
  assert.deepEqual(checkManifest({ ...base, icon: "https://omnix.example.org/favicon-32x32.png" }).errors, []);
  assert.match(checkManifest({ ...base, icon: "https://evil.example.net/x.png" }).errors.join(" "), /same host as url/u);
  assert.match(checkManifest({ ...base, icon: "http://omnix.example.org/x.png" }).errors.join(" "), /same host as url/u);
  assert.match(checkManifest({ id: "local.me.A", kind: "app", name: "A", icon: "https://omnix.example.org/x.png", launch: { mode: "component", component: { module: "src/a.js", export: "A" } } }).errors.join(" "), /Bootstrap Icons name/u);
});

test("the web app check names the site's own icon to use (same host, best size)", async () => {
  const { siteIcon } = await import("../src/server/creations/CreationChecks.js");
  const html = `<link rel="icon" href="/favicon.ico"><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png"><link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"><link rel="icon" href="https://cdn.evil.example/x.png">`;
  assert.equal(siteIcon(html, "https://os.example.org/entry"), "https://os.example.org/apple-touch-icon.png");
  assert.equal(siteIcon(`<link rel="icon" href="/public/favicon.ico">`, "https://omnix.example.org/"), "https://omnix.example.org/public/favicon.ico");
  assert.equal(siteIcon(`<link rel="icon" href="https://cdn.evil.example/x.png">`, "https://omnix.example.org/"), null);
  const home = await tmp("webicon");
  const folder = path.join(home, "creation");
  await write(folder, { ...creation("app", "local.me.Omnix"), "app.json": { id: "local.me.Omnix", kind: "web", name: "Omnix", url: "https://omnix.example.org/" } });
  const fetch = async () => ({ status: 200, url: "https://omnix.example.org/", text: async () => `<link rel="icon" href="/public/favicon.ico">` });
  const result = await runCheck(folder, { ...(await deps(home)), fetch });
  assert.match(result.warnings.join(" "), /"icon": "https:\/\/omnix\.example\.org\/public\/favicon\.ico"/u);
});

// 2026-12-09 (SHOWCASE-webapp): asked to "make excalidraw.com and app.diagrams.net apps on my dock", the
// Assistant deployed both with no icon; the check's warning naming the site's icon was not acted on, so
// the launcher and dock showed a generic globe. Deploying (and packaging) now fills in the site's own icon.
test("deploying a web app with no icon (or a favicon.ico) fills in the site's app icon; a picture it chose is kept", async () => {
  const home = await tmp("deploy-webicon");
  const { svc, folder } = await service(home);
  const page = `<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png"><link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">`;
  svc.fetch = async (url) => ({ status: 200, ok: true, url: String(url), text: async () => page });
  const installed = [];
  svc.install = async (_creation, snapshot) => {
    installed.push(JSON.parse(await readFile(path.join(snapshot, "app.json"), "utf8")));
    return { verified: true };
  };
  await write(folder, { ...creation("app", "local.me.Draw"), "app.json": { schemaVersion: 1, id: "local.me.Draw", kind: "web", name: "Draw", url: "https://draw.example.org", permissions: [] } });
  const deployed = await svc.deploy({ project: "widget-clock-test" });
  assert.equal(deployed.ok, true, JSON.stringify(deployed));
  assert.equal(installed[0].icon, "https://draw.example.org/apple-touch-icon.png");
  assert.equal(JSON.parse(await readFile(path.join(folder, "app.json"), "utf8")).icon, "https://draw.example.org/apple-touch-icon.png", "the project keeps it, so a package carries it too");
  assert.doesNotMatch((deployed.warnings || []).join(" "), /icon:/u, "nothing left to warn about");

  await write(folder, { "app.json": { schemaVersion: 1, id: "local.me.Draw", kind: "web", name: "Draw", url: "https://draw.example.org", icon: "https://draw.example.org/favicon-32x32.png", permissions: [] } });
  await svc.deploy({ project: "widget-clock-test" });
  assert.equal(installed[1].icon, "https://draw.example.org/favicon-32x32.png", "an icon the app names is never replaced");

  await write(folder, { "app.json": { schemaVersion: 1, id: "local.me.Draw", kind: "web", name: "Draw", url: "https://draw.example.org", icon: "https://draw.example.org/favicon.ico", permissions: [] } });
  await svc.deploy({ project: "widget-clock-test" });
  assert.equal(installed[2].icon, "https://draw.example.org/apple-touch-icon.png", "a favicon.ico (a tab icon) gives way to the site's app icon");
  installed.splice(2, 1);

  svc.fetch = async (url) => ({ status: 200, ok: true, url: String(url), text: async () => `<link rel="icon" href="https://cdn.other.example/x.png">` });
  await write(folder, { "app.json": { schemaVersion: 1, id: "local.me.Draw", kind: "web", name: "Draw", url: "https://draw.example.org", permissions: [] } });
  await svc.deploy({ project: "widget-clock-test" });
  assert.equal(installed[2].icon, undefined, "another host's icon is never filled in");
});

// 2026-12-09 (SHOWCASE-webapp): the Assistant pinned two web apps to the dock ("make them apps on my dock");
// uninstalling them left their pins, so the dock kept two generic icons for apps that no longer exist.
test("uninstalling an app takes its pins off the dock and the launcher; other pins stay", async () => {
  const home = await tmp("uninstall-pins");
  const settings = { dock: { pinnedAppIds: ["org.appmage.Files", "local.me.Draw"] }, "launcher-apps": { pinnedAppIds: ["local.me.Draw", "org.appmage.Files"] } };
  const emitted = [];
  const config = {
    getSettingsStrict: async (group) => structuredClone(settings[group] || {}),
    updateSettingsStrict: async (group, change) => (settings[group] = change(structuredClone(settings[group] || {}))),
  };
  const dock = {
    getPinnedAppIds: async () => [...settings.dock.pinnedAppIds],
    setAppPinned: async ({ appId, pinned }) => {
      settings.dock.pinnedAppIds = pinned ? [...settings.dock.pinnedAppIds, appId] : settings.dock.pinnedAppIds.filter((id) => id !== appId);
      return { success: true };
    },
  };
  const appServer = { io: { emit: (event, detail) => emitted.push(event) }, getService: async (name) => ({ OSConfigurationService: config, DesktopWindowService: dock })[name] };
  const svc = new CreationService(appServer);
  Object.defineProperty(svc, "log", { value: quiet });
  svc.identity = { requireCurrentUser: () => ({ home }) };
  svc.env = {};
  svc._packages = { mounts: () => null, gate: () => null };
  const src = path.join(home, "src");
  await write(src, { "app.json": { id: "local.me.Draw", kind: "web", name: "Draw", url: "https://draw.example.org/", permissions: [] } });
  await installPackage({ home: svc.dataHome(), folder: src, trust: "local" });
  const removed = await svc.uninstallApp({ appId: "local.me.Draw", keepData: false });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.deepEqual(settings.dock.pinnedAppIds, ["org.appmage.Files"]);
  assert.deepEqual(settings["launcher-apps"].pinnedAppIds, ["org.appmage.Files"]);
  assert.deepEqual(removed.unpinned, ["dock", "launcher"]);
  assert.ok(emitted.includes("launcher-pins-updated"), "the launcher redraws its pins");
});

// 2026-12-09 (SHOWCASE-webapp): an uninstalled web app's open window stayed open, still showing its site, now
// labelled as the shell's own window. Uninstalling closes the app's windows; other windows stay.
test("uninstalling an app closes its open windows", async () => {
  const home = await tmp("uninstall-windows");
  const windows = [
    { id: "w1", appId: "local.me.Draw", windowInstanceId: "web-local.me.Draw" },
    { id: "w2", appId: "com.appmage.shell.desktop", windowInstanceId: "web-local.me.Draw" },
    { id: "w3", appId: "org.appmage.Files", windowInstanceId: "files-1" },
  ];
  const closed = [];
  const desktop = {
    getPinnedAppIds: async () => [],
    listWindows: async () => windows,
    performWindowAction: async ({ id, action }) => { closed.push(`${action}:${id}`); return { ok: true }; },
  };
  const appServer = { io: { emit() {} }, getService: async (name) => ({ DesktopWindowService: desktop })[name] };
  const svc = new CreationService(appServer);
  Object.defineProperty(svc, "log", { value: quiet });
  svc.identity = { requireCurrentUser: () => ({ home }) };
  svc.env = {};
  svc._packages = { mounts: () => null, gate: () => null };
  const src = path.join(home, "src");
  await write(src, { "app.json": { id: "local.me.Draw", kind: "web", name: "Draw", url: "https://draw.example.org/", permissions: [] } });
  await installPackage({ home: svc.dataHome(), folder: src, trust: "local" });
  const removed = await svc.uninstallApp({ appId: "local.me.Draw", keepData: true });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.deepEqual(closed, ["close:w1", "close:w2"]);
  assert.equal(removed.windowsClosed, 2);
});

// b4 on a test VM 2026-12-11: a holiday countdown shipped with its date blank; the Assistant had looked the date up
test("details looked up for a creation are kept and the review checks the result uses them", async () => {
  const home = await tmp("details");
  let seen = null;
  const { svc, folder } = await service(home, { review: async (args) => { seen = args; return { ran: true, verdict: "pass", findings: [], model: "gemini/m" }; } });
  await write(folder, goodWidget()); // a creation already started: the details are added to it
  const started = await svc.create({ kind: "widget", id: "clock-test", name: "Clock", request: "a countdown to my holiday", details: { holiday: "Goa trip, starts 2027-01-04" }, projectId: "widget-clock-test" });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "creation.json"), "utf8")).details, { holiday: "Goa trip, starts 2027-01-04" });
  // started again with a new request: the old request (an earlier "left blank") no longer holds
  await svc.create({ kind: "widget", id: "clock-test", name: "Clock", request: "count down to my Goa trip", projectId: "widget-clock-test" });
  const again = JSON.parse(await readFile(path.join(folder, "creation.json"), "utf8"));
  assert.equal(again.request, "count down to my Goa trip");
  assert.equal(again.details, undefined);
  await svc.create({ kind: "widget", id: "clock-test", name: "Clock", request: "a countdown to my holiday", details: { holiday: "Goa trip, starts 2027-01-04" }, projectId: "widget-clock-test" });
  await svc.deploy({ project: "widget-clock-test" });
  assert.deepEqual(seen.details, { holiday: "Goa trip, starts 2027-01-04" });

  let prompt = null;
  const reviewer = new CreationReviewer({ inference: { chat: async (_p, _m, messages) => { prompt = messages; return { message: { content: "{\"verdict\":\"pass\",\"findings\":[]}" } }; } } });
  Object.defineProperty(reviewer, "log", { value: quiet });
  await reviewer.review({ model: { provider: "p", model: "m" }, creation: { kind: "widget" }, request: "a countdown to my holiday", details: { holiday: "Goa trip, starts 2027-01-04" }, files: [], check: { ok: true } });
  assert.match(prompt[1].content[0].text, /DETAILS LOOKED UP[^]*holiday: Goa trip, starts 2027-01-04/u);
  assert.match(prompt[0].content, /one left blank, asked for again or different is a blocker/u);
  // b4 on a test VM 2026-12-11: the review asked a weather applet for the chance of rain; it now sees what the feed carries
  assert.match(prompt[1].content[0].text, /PLATFORM DATA[^]*channel "weather": \{ location, temperature/u);
  assert.match(prompt[0].content, /never ask for anything that list does not hold/u);
});

// b4 on a test VM 2026-12-11: a theme the person asked for was deployed and left off ("It isn't applied yet")
test("a deployed theme is switched to unless apply is false; a failed switch says what is left", async () => {
  const home = await tmp("theme-apply");
  const base = await orion();
  delete base.flagship; delete base.default; delete base.looksLike;
  const dir = path.join(home, "snap");
  await write(dir, { "theme.json": { ...base, id: "sunflower-test", name: "Sunflower Test" } });
  const switched = [];
  let answer = (style) => ({ ok: true, verified: true, changed: true, observed: { style, name: "Sunflower Test" } });
  const themes = await themeService(home);
  const svc = new CreationService({ getService: async (name) => ({ ThemeService: themes, OSConfigurationService: { setDesktopStyle: async (style) => { switched.push(style); return answer(style); } } })[name] });
  Object.defineProperty(svc, "log", { value: quiet });
  svc.identity = { requireCurrentUser: () => ({ home }) };
  const on = await svc.install({ kind: "theme", id: "sunflower-test" }, dir, { apply: true });
  assert.equal(on.applied, true);
  assert.deepEqual(switched, ["sunflower-test"]);
  assert.equal(on.next, undefined);
  const kept = await svc.install({ kind: "theme", id: "sunflower-test" }, dir, { apply: false });
  assert.equal(kept.applied, false);
  assert.equal(switched.length, 1);
  answer = () => ({ ok: false, error: "not saved" });
  const failed = await svc.install({ kind: "theme", id: "sunflower-test" }, dir, { apply: true });
  assert.equal(failed.applied, false);
  assert.match(failed.next, /setDesktopStyle/u);
});

// b4 on a test VM 2026-12-11: after a passing check all three creations stopped at "Do you want me to add it?"
test("a passing check tells the Assistant to deploy now, not to ask first", async () => {
  const home = await tmp("next");
  const folder = path.join(home, "p", "creation");
  await write(folder, goodWidget("next-test"));
  const svc = Object.create(CreationService.prototype);
  const themes = await themeService(home);
  svc.appServer = { getService: async () => themes };
  svc.creationFolder = async () => ({ projectId: "widget-next-test", projectRoot: path.join(home, "p"), folder });
  svc.themeTokens = async () => (await orion()).tokens.light;
  svc.render = fakeRender;
  svc.digest = async () => "d";
  const out = await svc.check({ project: "widget-next-test" });
  assert.equal(out.ok, true, JSON.stringify(out.errors));
  assert.match(out.next, /^It passes\. Deploy it now: create deploy \{"project":"widget-next-test"\}/u);
  assert.match(out.next, /do not ask whether to install it/u);
});

test("signed desktop content binds the installed target to its package and keeps two homes independent", async t => {
  const { buildPackage, findMkfs, verifyBody, verifyPackage } = await import("../src/server/creations/AppImage.js");
  if (!await findMkfs().catch(() => null)) return t.skip("requires erofs-utils");
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signer = { privateKey, publicRaw: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), name: "Fixture" };
  const root = await tmp("signed-content");
  t.after(() => rm(root, { recursive: true, force: true }));
  const homes = ["first", "second"].map(name => path.join(root, name));
  const [first, second] = await Promise.all(homes.map(home => service(home).then(r => r.svc)));
  const theme = await orion();
  delete theme.flagship; delete theme.default; delete theme.looksLike;
  const small = structuredClone(theme);
  const { randomBytes } = await import("node:crypto");
  for (let i = 0; i < 64; i++) theme.tokens.light["--os-test-" + i] = randomBytes(512).toString("base64");
  const build = async (kind, id, version, overrides = {}, compact = false) => {
    const manifest = { kind, id, name: "Desk sample" };
    const folder = path.join(root, kind, version);
    await write(folder, kind === "theme"
      ? { "theme.json": { ...(compact ? small : theme), id, name: manifest.name, ...overrides } }
      : { "extension.json": { ...manifest, entry: "desk.html", ...overrides }, "desk.html": "<p>" + version + "</p>" + (compact ? " ".repeat(160000) : randomBytes(96000).toString("base64")) });
    const { file } = await buildPackage({ folder, out: path.join(root, "packages"), ...manifest, version, manifest, signer });
    return { file, verified: await verifyPackage(file), trust: "store" };
  };
  const { fsverityDigestOfFile } = await import("../src/server/creations/FsVerity.js");
  const bodies = new Map(), pins = new Map();
  let reads = 0, lostReply = false, disabled = false, deferRetire = false;
  for (const svc of [first, second]) {
    const themes = await svc.appServer.getService("ThemeService");
    themes.appServer = { getService: async name => { assert.equal(name, "CreationService"); return svc; } };
    svc.verity = { enable: fsverityDigestOfFile, commit: async () => {} };
    svc.mounts = {
      async content({ operation, ...payload }) {
        if (operation === "publish") {
          if (disabled) throw Object.assign(new Error("private"), { code: "PRIVATE_ONLY" });
          const file = path.join(svc.dataHome(), "appmage/store/assets", payload.generation, "payload");
          assert.equal(await fsverityDigestOfFile(file), payload.verityDigest);
          // Root1 publishes only a file of a signed package: the description lies beside it.
          const { body, signature } = JSON.parse(await readFile(path.join(path.dirname(file), "package.json"), "utf8"));
          assert.ok(verifyBody(body, signature) && body.id === payload.id && body.kind === payload.assetKind);
          assert.ok(body.files.some(([, sha256, size]) => sha256 === payload.sha256 && size === payload.size));
          bodies.set(payload.sha256, await readFile(file));
          pins.set(payload.generation, { svc, payload });
          if (lostReply) throw new Error("response lost");
        } else {
          assert.equal(operation, "retire");
          if (deferRetire) throw new Error("service temporarily unavailable");
          assert.equal(pins.get(payload.generation)?.svc, svc);
          pins.delete(payload.generation);
          if (![...pins.values()].some(p => p.payload.sha256 === payload.sha256)) bodies.delete(payload.sha256);
        }
      },
      async *readImage({ operation, ...payload }) {
        reads++;
        assert.equal(operation, "verify");
        const pin = pins.get(payload.generation);
        if (pin?.svc !== svc) throw new Error("wrong account");
        assert.deepEqual(payload, pin.payload);
        const bytes = bodies.get(payload.sha256);
        yield bytes.subarray(0, 13);
        yield bytes.subarray(13);
      }
    };
  }
  for (const kind of ["widget", "applet", "theme"]) {
    const id = "desk-" + kind;
    const target = home => kind === "theme" ? path.join(home, ".config/appmage/themes", id + ".json") : path.join(extensionsRoot(home), id, "desk.html");
    const bad = await build(kind, id, "0.1", { id: "different-target" });
    await assert.rejects(first.packages().installExtension(bad), { code: "BAD_PACKAGE" });
    if (kind !== "theme") {
      const swapped = await build(kind, id, "0.2", { kind: kind === "widget" ? "applet" : "widget" });
      await assert.rejects(first.packages().installExtension(swapped), { code: "BAD_PACKAGE" });
    }
    assert.equal(await first.readState(kind, id), null);
    const one = await build(kind, id, "1.0");
    for (const svc of [first, second]) assert.equal((await svc.packages().installExtension(one)).verified, true);
    if (kind === "widget") {
      const other = await build("applet", id, "1.1");
      await assert.rejects(first.packages().installExtension(other), { code: "ID_TAKEN" });
      assert.equal(await first.readState("applet", id), null);
    }
    const [a, b] = homes.map(target);
    assert.notEqual((await stat(a)).ino, (await stat(b)).ino);
    assert.deepEqual(await readFile(a), await readFile(b));
    await writeFile(b, "private customization");
    const two = await build(kind, id, "2.0");
    await first.packages().installExtension(two);
    assert.equal((await first.readState(kind, id)).packageVersion, "2.0");
    assert.equal((await first.readState(kind, id)).imageSha256, two.verified.body.image.sha256);
    assert.equal((await second.readState(kind, id)).imageSha256, one.verified.body.image.sha256);
    assert.equal((await second.readState(kind, id)).packageVersion, "1.0");
    await first.uninstallInstalled({ kind, id });
    await assert.rejects(stat(a), { code: "ENOENT" });
    assert.equal(await readFile(b, "utf8"), "private customization");
    await rm(b, { force: true });
    await second.uninstallInstalled({ kind, id });
    const install = (svc, version) => svc.packages().installExtension({ ...version, publicStore: true });
    const tiny = await build(kind, id, "0.9", {}, true);
    await install(first, tiny);
    assert.ok((await stat(a)).isFile());
    assert.equal(pins.size, 0);
    disabled = true;
    await install(first, one);
    assert.ok((await stat(a)).isFile());
    assert.equal(pins.size, 0);
    disabled = false;
    lostReply = true;
    await assert.rejects(install(first, two), /response lost/u);
    assert.equal(pins.size, 0);
    assert.ok((await stat(a)).isFile());
    lostReply = false;
    await Promise.all([install(first, one), install(second, one)]);
    assert.equal(bodies.size, 1);
    assert.equal(pins.size, 2);
    const read = async svc => kind === "theme"
      ? (await (await svc.appServer.getService("ThemeService")).getTheme(id)).tokens
      : (await readInstalled(svc.home(), id, svc.packages())).html;
    const before = reads;
    if (kind === "theme") {
      assert.equal(JSON.parse(await readFile(a, "utf8")).tokens, undefined);
      assert.ok((await (await first.appServer.getService("ThemeService")).listThemes()).some(t => t.id === id));
    } else {
      await assert.rejects(stat(a), { code: "ENOENT" });
      assert.ok((await listInstalled(first.home())).some(item => item.id === id && !item.broken));
    }
    assert.equal(reads, before);
    assert.deepEqual(await read(first), await read(second));
    const copy = path.join(root, "snapshot", kind);
    await first.snapshotInstalled({ kind, id }, copy);
    if (kind === "theme") assert.deepEqual(JSON.parse(await readFile(path.join(copy, "theme.json"), "utf8")).tokens, theme.tokens);
    else {
      assert.equal(await readFile(path.join(copy, "desk.html"), "utf8"), await read(first));
      const { default: UserExtensionRpc } = await import("../src/server/rpc/UserExtensionRpc.js.transpiled.mjs");
      const rpc = new UserExtensionRpc({}, { getService: async name => name === "CreationService" ? first : { requireCurrentUser: () => ({ home: first.home() }) } });
      const { html, url } = await rpc.read({ id });
      assert.match(url, /^\/api\/extensions\/frame\?id=/u);
      assert.ok(html.includes(await read(first)));
      await writeFile(b, "personal");
      assert.equal(await read(second), "personal");
    }
    deferRetire = true;
    await install(first, two);
    assert.equal(pins.size, 3);
    deferRetire = false;
    if (kind !== "theme") assert.ok((await read(first)).includes("2.0"));
    await first.uninstallInstalled({ kind, id });
    assert.equal(pins.size, 1);
    if (kind !== "theme") assert.equal(await read(second), "personal");
    else assert.deepEqual(await read(second), theme.tokens);
    await assert.rejects(install(second, tiny), { code: "OLDER_VERSION" });
    await install(second, await build(kind, id, "1.1", {}, true));
    assert.equal(pins.size, 0);
    assert.ok((await stat(b)).isFile());
    await second.uninstallInstalled({ kind, id });
    assert.equal(pins.size, 0);
    assert.equal(bodies.size, 0);
  }
});
