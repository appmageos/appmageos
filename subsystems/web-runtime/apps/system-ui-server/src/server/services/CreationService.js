// App-spec §11: everything the Assistant builds -- themes, widgets, panel applets,
// experiences and apps -- is a project, checked and reviewed before it is deployed.
//
//   new      a project with a creation/ folder to build in (CreationChecks.js describes it)
//   check    the run check: fast, exact reasons, light and dark screenshots
//   review   the AI review on the background model (on by default; a setting turns it off)
//   deploy   check + review + (the person's approval, asked by the permission system before
//            the call runs) -> install. Atomic, keeps the previous version; a failed check or
//            a blocking review finding deploys nothing.
//   rollback back to the previous version
//
// Deployed versions are kept in $XDG_DATA_HOME/appmage/creations/<kind>-<id>/versions/<n>/,
// each a copy of the creation folder as it was deployed; state.json says which one is live.
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { parseDocument } from "yaml";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CREATION_FILE, fillSiteIcon, folderExists, readCreation, runCheck } from "../creations/CreationChecks.js";
import { CreationReviewer, reviewFiles } from "../creations/CreationReview.js";
import { renderPages } from "../creations/CreationRender.js";
import { dataHomeOf, listPackages, listSources, rollbackPackage, uninstallPackage } from "../creations/AppPackages.js";
import { invalidate as invalidateInstalledApps } from "../app-runtime/InstalledApps.js";
import { fileKey } from "../helpers/file-key.js";
import { extensionsRoot, installFolder, listInstalled, readInstalled, removeInstalled } from "../desktop/UserExtensions.js";
import { DEFAULT_BACKGROUND_MODEL } from "../ai/BackgroundModel.js";
import { CreationPackages } from "../creations/CreationPackages.js";
import { AppRootLeases } from "../creations/AppRootLeases.js";
import { fullAppStarter } from "../creations/AppStarters.js";
import { moveToTrash } from "../helpers/trash.js";
import { nameDeleted } from "../sync/nameDeleted.js";
import { themeFiles } from "../helpers/theme-files.js";
import { keptAnyway } from "../helpers/settings-apply.js";

const KEEP_VERSIONS = 5;
const REVIEW_TTL_MS = 30 * 60 * 1000;
const problem = (code, error, extra = {}) => ({ ok: false, code, error, ...extra });

/** Starting files for a new creation of each kind (the agent edits them). */
function starterFiles(kind, { id, name, appType, shell, description, commands }) {
  if (kind === "widget" || kind === "applet") {
    const size = kind === "applet" ? { w: 120, h: 32 } : { w: 300, h: 200 };
    return {
      "extension.json": JSON.stringify({ id, name, kind, entry: "index.html", icon: "puzzle", size }, null, 2),
      "index.html": `<style>\n  body { margin: 0; font: var(--os-font-size-md, 14px) system-ui, sans-serif; color: var(--os-text-primary); }\n</style>\n<div id="root">${name}</div>\n<script>\n  // Draw and update here: no network, no storage; theme colours are CSS variables.\n</script>\n`,
    };
  }
  if (kind === "experience") return { "entrypoint.js": "// Start from the closest example entry point (AGENT.md in the experience project lists them).\n" };
  if (kind === "app" && appType === "full") return fullAppStarter({ id, name, shell, description, commands });
  if (kind === "app") return { "app.json": JSON.stringify({ schemaVersion: 1, id, kind: "web", name, url: "https://", permissions: [] }, null, 2) };
  return {};
}

/**
 * What to do after create new. Writing a full app or an experience is long, many-file work: the
 * reply says to hand it to a background agent (on the background model) with the project id, so
 * the conversation stays responsive and the coding runs on the stronger model.
 */
function creationNext({ kind, appType, folder, projectId }) {
  const app = kind === "app" && appType === "full"
    ? " The template already scores fully on the compliance check, but it is generic: design the window for what this app is for, with the UI kit (a hero such as this.progressRing for a goal, this.quickActions for the common taps, this.entryList for the history with times and delete, this.emptyState with the first action), every label and unit from assets/locales/en.json and the input schema's title, never a raw key. Keep the AppShell root, command/state fields with risk, docs/ and tests/commands.json in step with app.json; read docs show agent.create (\"Full apps\")."
    : "";
  const steps = `Edit the files in ${folder} (keep the starter's file names and the "export class" root component).${app} Then create check {"project":"${projectId}"} (it reports the compliance score; work through each "Compliance:" warning, which says what to change, until it is 100% before you package); when it passes, create deploy {"project":"${projectId}"} to install it here, or create package {"project":"${projectId}"} for a signed .appmage file to share.`;
  if ((kind === "app" && appType === "full") || kind === "experience") {
    return `This is long work: hand it to a background agent now (agent spawn) with the project id "${projectId}", the person's request and these steps, tell the person it is being built, and carry on. ${steps}`;
  }
  return steps;
}

export default class CreationService extends BaseService {
  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
  }

  home() {
    return this.identity.requireCurrentUser().home;
  }

  /** Packages, side-loading, updates, kill switch (creations/CreationPackages.js). */
  packages() {
    return (this._packages ||= new CreationPackages(this));
  }

  /**
   * Hand-off for the gateway and the backend host: where an installed app's files are
   * ({ root, version, image, trust }), its image mounted read-only on demand. Throws APP_DISABLED
   * for an app turned off (kill switch, known-bad list). Call releaseAppRoot when done.
   */
  async installedAppRoot(id) {
    return this.packages().installedAppRoot(id);
  }

  releaseAppRoot({ id, version }) {
    return this.packages().releaseAppRoot({ id, version });
  }

  /** The app files the gateway serves to open windows (held while the app has a window). */
  appRoots() {
    return (this._appRoots ||= new AppRootLeases({ locate: (id) => this.installedAppRoot(id), release: (lease) => this.releaseAppRoot(lease) }));
  }

  /** $XDG_DATA_HOME (the session sets it), else ~/.local/share. */
  dataHome() {
    return dataHomeOf(this.home(), this.env || process.env);
  }

  root() {
    return path.join(this.dataHome(), "appmage", "creations");
  }

  async projects() {
    return this.appServer.getService("ProjectWorkspaceService");
  }

  /** The project's creation/ folder; a project id or an absolute project folder. */
  async creationFolder(project) {
    const value = String(project || "").trim();
    if (!value) throw Object.assign(new Error("Name the project (its id) that holds the creation."), { code: "INVALID_COMMAND_INPUT" });
    const service = await this.projects();
    const { projects = [] } = await service.listWorkspaces();
    const found = projects.find((p) => p.id === value) || projects.find((p) => path.resolve(p.projectRoot || p.root || "") === path.resolve(value.replace(/^~(?=\/|$)/u, this.home())));
    if (!found) throw Object.assign(new Error(`No project "${value}". Start one with create new {kind, id, name, request}.`), { code: "NOT_FOUND" });
    const root = found.projectRoot || found.root;
    return { projectId: found.id, projectRoot: root, folder: path.join(root, "creation") };
  }

  // ── new ──
  async create({ kind, id, name, request, details, projectId, appType, shell, description, commands }) {
    const service = await this.projects();
    const pid = projectId || `${kind}-${String(id).toLowerCase().replace(/[^a-z0-9-]+/gu, "-")}`.slice(0, 60).replace(/-+$/u, "");
    const { projects = [] } = await service.listWorkspaces();
    let project = projects.find((p) => p.id === pid);
    if (!project) {
      try {
        project = await service.createManagedProject({ id: pid, title: name, description: `A ${kind} the Assistant builds: ${String(request).slice(0, 300)}` }, { activate: false });
      } catch (error) {
        // Its folder is back from the Trash (a deleted project restored): register it again.
        if (error.code !== "ALREADY_EXISTS") throw error;
        project = await service.adoptManagedProject(pid);
      }
    }
    const root = project.projectRoot || project.root;
    const folder = path.join(root, "creation");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const existing = await readCreation(folder);
    // details: what the Assistant looked up for it (a date, a name). The review checks the made thing uses them (b4 on
    // test VM 2026-12-11: a holiday countdown shipped with its date blank while the reply said it was pre-filled).
    // A creation started again is asked for again: the new request and details replace the old ones, which the review
    // would otherwise hold it to (b4 on a test VM 2026-12-11: an earlier take's "date left blank" request made the review
    // refuse the Goa date the new turn had looked up).
    const given = { ...(request ? { request } : {}), ...(details && Object.keys(details).length ? { details } : {}) };
    const creation = existing.creation ? { ...existing.creation, ...given, ...(given.request && !given.details ? { details: undefined } : {}) } : { kind, id, name, request, ...given };
    if (existing.creation && JSON.stringify(creation) !== JSON.stringify(existing.creation)) await writeFile(path.join(folder, CREATION_FILE), JSON.stringify(creation, null, 2), { mode: 0o600 });
    if (!existing.creation) {
      await writeFile(path.join(folder, CREATION_FILE), JSON.stringify(creation, null, 2), { mode: 0o600 });
      for (const [file, text] of Object.entries(starterFiles(kind, { ...creation, appType, shell, description, commands }))) {
        if (!(await stat(path.join(folder, file)).catch(() => null))) {
          await mkdir(path.dirname(path.join(folder, file)), { recursive: true, mode: 0o700 });
          await writeFile(path.join(folder, file), text, { mode: 0o600 });
        }
      }
    }
    if (kind === "theme" && !(await stat(path.join(folder, "theme.json")).catch(() => null))) {
      const themes = await this.appServer.getService("ThemeService");
      const appearance = await (await this.appServer.getService("OSConfigurationService")).getSettings("appearance").catch(() => ({}));
      const base = await themes.getTheme(appearance?.themeId || "default").catch(() => null) || (await themes.listThemes()).find((t) => t.default);
      const copy = base ? { ...base } : {};
      // Its pictures, sounds and translated names belong to the base style's folder (themes spec §2): a new theme adds its own.
      for (const key of ["flagship", "default", "looksLike", "source", "path", "builtIn", "marketplaceOnly", "wallpaper", "sounds", "i18n"]) delete copy[key];
      await writeFile(path.join(folder, "theme.json"), JSON.stringify({ ...copy, id, name }, null, 2), { mode: 0o600 });
    }
    const files = (await readdir(folder)).sort();
    return { ok: true, verified: true, project: project.id, folder, creation, files, reused: Boolean(existing.creation),
      next: creationNext({ kind, appType: appType || (creation.kind === "app" && files.includes("src") ? "full" : undefined), folder, projectId: project.id }) };
  }

  // ── check ──
  async themeTokens(mode) {
    const themes = await this.appServer.getService("ThemeService");
    const appearance = await (await this.appServer.getService("OSConfigurationService")).getSettings("appearance").catch(() => ({}));
    const theme = await themes.getTheme(appearance?.themeId || "default").catch(() => null);
    return theme?.tokens?.[mode] || {};
  }

  async check({ project }) {
    const { projectId, projectRoot, folder } = await this.creationFolder(project);
    if (!(await folderExists(folder))) return problem("NO_CREATION", `${projectId} has no creation/ folder; start it with create new.`);
    const result = await runCheck(folder, {
      themes: await this.appServer.getService("ThemeService"),
      themeTokens: (mode) => this.themeTokens(mode),
      render: this.render || ((pages) => renderPages(pages)),
      experience: { liveCheck: (creation, source) => this.experienceLiveCheck(creation, source) },
      artifacts: path.join(projectRoot, "artifacts", "check"),
      ...(this.fetch ? { fetch: this.fetch } : {}),
    });
    return { ...result, project: projectId, digest: await this.digest(folder),
      // b4 on a test VM 2026-12-11: after a passing check all three creations stopped at "It isn't installed yet. Do you want
      // me to add it?". What the person asked for is the made thing in use; the deploy itself asks them.
      ...(result.ok ? { next: `It passes. Deploy it now: create deploy {"project":"${projectId}"}. The deploy reviews it and asks the person, so do not ask whether to install it first.` } : { next: "Fix each error, then check again." }) };
  }

  async digest(folder) {
    const hash = createHash("sha256");
    const walk = async (dir, rel = "") => {
      for (const entry of (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith(".")) continue;
        const relPath = path.join(rel, entry.name);
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), relPath);
        else hash.update(relPath).update("\0").update(await readFile(path.join(dir, entry.name)));
      }
    };
    await walk(folder);
    return hash.digest("hex").slice(0, 16);
  }

  /** Experience: open the entry point (as a staging copy) and confirm it draws frames. */
  async experienceLiveCheck(creation, source) {
    const runtime = await this.appServer.getService("ExperienceRuntimeService");
    if (runtime.sessions?.size > 0) return { ok: false, error: "Another experience is open; close it (ExperienceRuntimeRpc.destroySession) and check again." };
    const { path: projectRoot } = await runtime.ensureDefaultProject();
    const stagingId = `check-${creation.id}`.slice(0, 48);
    const file = path.join(projectRoot, "src", "entrypoints", `${stagingId}.js`);
    await writeFile(file, source);
    let session = null;
    try {
      session = await runtime.createSession({ project: projectRoot, entrypoint: stagingId, surfaceMode: "bounded" });
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !["READY", "ERROR", "STOPPED"].includes(runtime.sessions.get(session.id)?.status)) await new Promise((r) => setTimeout(r, 200));
      const status = runtime.sessions.get(session.id)?.status;
      if (status !== "READY") {
        const events = runtime.getEvents ? await Promise.resolve(runtime.getEvents({ sessionId: session.id })).catch(() => null) : null;
        const failure = (events?.events || events?.items || []).find((e) => e.event === "runtime.error")?.payload?.message;
        return { ok: false, error: status === "ERROR" ? `It failed to start: ${failure || "the runtime reported an error"}.` : "It did not finish loading within 15 s." };
      }
      await new Promise((r) => setTimeout(r, 600));
      const stats = await runtime.sendRequest(session.id, "runtime.getFrameStats", {}, 4000).catch(() => null);
      const entities = await runtime.sendRequest(session.id, "runtime.listEntities", {}, 4000).then((r) => (Array.isArray(r) ? r.length : Array.isArray(r?.entities) ? r.entities.length : null)).catch(() => null);
      const frames = stats?.frameCount ?? null;
      if (frames === 0) return { ok: false, error: "It loaded but drew no frames." };
      if (frames === null && !entities) return { ok: false, error: "It loaded but built nothing (no entities) and its frames could not be read." };
      return { ok: true, frames: frames ?? "unknown", entities };
    } catch (error) {
      return { ok: false, error: `It could not be opened: ${error.message}` };
    } finally {
      if (session) await runtime.destroySession(session.id).catch(() => {});
      await rm(file, { force: true });
    }
  }

  // ── review ──
  async reviewEnabled() {
    const agent = await this.appServer.getService("AIAgentService").catch(() => null);
    const settings = await agent?.getAgentConfig?.().catch(() => ({}));
    return { agent, settings: settings || {}, enabled: settings?.creationReview !== false };
  }

  async reviewModel(agent, settings) {
    const setting = settings?.backgroundModel === undefined ? DEFAULT_BACKGROUND_MODEL : settings.backgroundModel;
    const resolved = await agent?.backgroundModelFor?.({}, null).catch(() => null);
    if (resolved?.source === "background" && setting?.provider) return { provider: setting.provider, model: resolved.model, thinkingLevel: "low" };
    if (settings?.provider && settings?.model) return { provider: settings.provider, model: settings.model, thinkingLevel: "low" };
    return null;
  }

  reviewCache() {
    return (this._reviews ||= new Map());
  }

  async review({ project, check: given } = {}) {
    const { projectId, folder } = await this.creationFolder(project);
    const check = given || (await this.check({ project: projectId }));
    if (!check.ok) return problem("CHECK_FAILED", "The run check failed; fix it before the review.", { errors: check.errors, steps: check.steps });
    const { agent, settings, enabled } = await this.reviewEnabled();
    if (!enabled) return { ok: true, ran: false, reason: "The AI review is turned off in the Assistant settings.", project: projectId };
    const cached = this.reviewCache().get(projectId);
    if (cached && cached.digest === check.digest && Date.now() - cached.at < REVIEW_TTL_MS) return { ...cached.result, cached: true };
    const reviewer = this.reviewer || new CreationReviewer({ inference: agent?.inference }, this.appServer);
    const { creation } = await readCreation(folder);
    const result = await reviewer.review({ model: await this.reviewModel(agent, settings), creation, request: creation.request, details: creation.details,
      files: await reviewFiles(folder, check.files || []), check, screenshots: check.screenshots || {} });
    const out = result.ran
      ? { ok: result.verdict === "pass", ran: true, verdict: result.verdict, findings: result.findings, model: result.model, project: projectId,
        ...(result.verdict === "fix" ? { code: "REVIEW_FINDINGS", error: `The review found ${result.findings.filter((f) => f.severity === "blocker").length} thing(s) to fix before it can be deployed.`, next: "Fix the blockers in the creation folder, then deploy again." } : {}) }
      : { ok: true, ran: false, reason: result.reason, project: projectId };
    if (result.ran) this.reviewCache().set(projectId, { digest: check.digest, at: Date.now(), result: out });
    return out;
  }

  // ── deploy / rollback ──
  stateDir(kind, id) {
    return path.join(this.root(), `${kind}-${fileKey(id)}`);
  }

  async readState(kind, id) {
    return JSON.parse(await readFile(path.join(this.stateDir(kind, id), "state.json"), "utf8").catch(() => "null"));
  }

  async writeState(kind, id, state) {
    const file = path.join(this.stateDir(kind, id), "state.json");
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(tmp, file);
  }

  changed(detail) {
    this.appServer.io?.emit?.("user-extensions-changed", detail);
  }

  /**
   * Before a deploy or a package: a web app with no picture of its own gets its site's icon in
   * app.json (CreationChecks fillSiteIcon), so the dock, launcher and frame show the site's icon.
   */
  async completeCreation(folder) {
    const icon = await fillSiteIcon(folder, this.fetch ? { fetch: this.fetch } : {});
    if (icon) this.log.info(`Filled in the site's icon ${icon}`);
    return icon;
  }

  async deploy({ project, apply = true }) {
    const { projectId, folder } = await this.creationFolder(project);
    await this.completeCreation(folder);
    const check = await this.check({ project: projectId });
    if (!check.ok) return problem("CHECK_FAILED", "The run check failed, so nothing was deployed.", { deployed: false, errors: check.errors, warnings: check.warnings, steps: check.steps, project: projectId });
    const review = await this.review({ project: projectId, check });
    if (review.ran && review.verdict === "fix") return problem("REVIEW_FINDINGS", review.error, { deployed: false, findings: review.findings, project: projectId, next: review.next });
    const { creation } = await readCreation(folder);
    const dir = this.stateDir(creation.kind, creation.id);
    await mkdir(path.join(dir, "versions"), { recursive: true, mode: 0o700 });
    const state = (await this.readState(creation.kind, creation.id)) || { kind: creation.kind, id: creation.id, project: projectId, versions: [], current: null, previous: null };
    if (state.current === null && !state.versions.includes(0)) {
      // What was installed before the first deploy, so a rollback can return to it.
      if (await this.snapshotInstalled(creation, path.join(dir, "versions", "0"))) state.versions.push(0);
    }
    const version = Math.max(0, ...state.versions) + 1;
    const snapshot = path.join(dir, "versions", String(version));
    await rm(snapshot, { recursive: true, force: true });
    await cp(folder, snapshot, { recursive: true });
    let installed;
    try {
      installed = await this.install(creation, snapshot, { apply });
    } catch (error) {
      await rm(snapshot, { recursive: true, force: true });
      return problem(error.code || "DEPLOY_FAILED", `Nothing was deployed: ${error.message}`, { deployed: false, ...(error.errors ? { errors: error.errors } : {}), project: projectId });
    }
    // -1: nothing was installed before; rolling back to it uninstalls.
    const previous = state.current ?? (state.versions.includes(0) ? 0 : -1);
    const versions = [...state.versions, version];
    const keep = versions.slice(-KEEP_VERSIONS);
    for (const old of versions.filter((v) => !keep.includes(v) && v !== previous && v >= 0)) await rm(path.join(dir, "versions", String(old)), { recursive: true, force: true });
    await this.writeState(creation.kind, creation.id, { ...state, project: projectId, current: version, previous, versions: versions.filter((v) => keep.includes(v) || v === previous), deployedAt: new Date().toISOString() });
    return { ok: true, verified: Boolean(installed.verified), deployed: true, kind: creation.kind, id: creation.id, version, previous, project: projectId,
      review: review.ran ? { verdict: review.verdict, findings: review.findings } : { ran: false, reason: review.reason },
      warnings: check.warnings, ...installed };
  }

  async rollback({ project, kind, id }) {
    let creation = kind && id ? { kind, id } : null;
    if (!creation) {
      const { folder } = await this.creationFolder(project);
      creation = (await readCreation(folder)).creation;
      if (!creation) return problem("NO_CREATION", "That project has no valid creation.json.");
    }
    const state = await this.readState(creation.kind, creation.id);
    if (state?.current === null || state?.current === undefined) return problem("NOT_DEPLOYED", `"${creation.id}" was never deployed.`);
    if (state.previous === null || state.previous === undefined) return problem("NO_PREVIOUS", `"${creation.id}" has no earlier version to go back to.`);
    const target = path.join(this.stateDir(creation.kind, creation.id), "versions", String(state.previous));
    try {
      if (state.previous === -1) await this.uninstallInstalled(creation);
      else if (creation.kind === "app" && state.current !== -1) { await rollbackPackage({ home: this.dataHome(), id: creation.id, mounts: this.packages().mounts(), gate: this.packages().gate(), verity: this.packages().verity() }); invalidateInstalledApps({ action: "rollback", id: creation.id }); }
      else await this.install({ ...creation, ...((await readCreation(target)).creation || {}) }, target);
    } catch (error) {
      return problem(error.code || "ROLLBACK_FAILED", `The rollback failed; the current version stays: ${error.message}`);
    }
    await this.writeState(creation.kind, creation.id, { ...state, current: state.previous, previous: state.current, rolledBackAt: new Date().toISOString() });
    return { ok: true, verified: true, kind: creation.kind, id: creation.id, current: state.previous, previous: state.current };
  }

  /** Copy what is installed now (before the first deploy) into `target`; false when nothing is. */
  async snapshotInstalled(creation, target) {
    const home = this.home();
    if (creation.kind === "theme") {
      const themes = await this.appServer.getService("ThemeService");
      const { userDir } = await themes.getDirectories();
      const file = path.join(userDir, `${fileKey(creation.id)}.json`);
      if (!(await stat(file).catch(() => null))) return false;
      await mkdir(target, { recursive: true });
      const theme = await themes.getTheme(creation.id);
      await writeFile(path.join(target, "theme.json"), JSON.stringify(theme, null, 2));
      // Its wallpapers and sounds too, so a rollback reinstalls the whole theme.
      const dir = (await themes.listThemes()).find((t) => t.id === creation.id)?.dir;
      for (const { rel } of themeFiles(theme)) {
        if (!dir) break;
        await mkdir(path.dirname(path.join(target, rel)), { recursive: true });
        await cp(path.join(dir, rel), path.join(target, rel)).catch(() => {});
      }
      return true;
    }
    if (creation.kind === "widget" || creation.kind === "applet") {
      const dir = path.join(extensionsRoot(home), creation.id);
      if (!(await stat(dir).catch(() => null))) return false;
      if (JSON.parse(await readFile(path.join(dir, "extension.json"), "utf8")).appmageAsset) {
        const { html, manifest } = await readInstalled(home, creation.id, this.packages());
        delete manifest.appmageAsset;
        await mkdir(target, { recursive: true });
        await writeFile(path.join(target, "extension.json"), JSON.stringify(manifest, null, 2));
        await writeFile(path.join(target, manifest.entry || "index.html"), html);
      } else await cp(dir, target, { recursive: true });
      return true;
    }
    if (creation.kind === "experience") {
      const runtime = await this.appServer.getService("ExperienceRuntimeService");
      const { path: projectRoot } = await runtime.ensureDefaultProject();
      const file = path.join(projectRoot, "src", "entrypoints", `${creation.id}.js`);
      if (!(await stat(file).catch(() => null))) return false;
      await mkdir(target, { recursive: true });
      await cp(file, path.join(target, "entrypoint.js"));
      return true;
    }
    return false;
  }

  /** Whether a theme, widget, applet or experience with this id is on this computer now, however it was removed. */
  async contentInstalled(kind, id) {
    if (kind === "theme") return ((await (await this.appServer.getService("ThemeService")).listThemes()) || []).some((theme) => theme.id === id);
    if (kind === "widget" || kind === "applet") return (await listInstalled(this.home())).some((item) => item.id === id);
    const { path: projectRoot } = await (await this.appServer.getService("ExperienceRuntimeService")).ensureDefaultProject();
    return stat(path.join(projectRoot, "src", "entrypoints", `${id}.js`)).then(() => true, () => false);
  }

  async uninstallInstalled(creation) {
    const home = this.home();
    if (creation.kind === "theme") return (await this.appServer.getService("ThemeService")).removeTheme(creation.id);
    if (creation.kind === "widget" || creation.kind === "applet") {
      await removeInstalled(home, creation.id, this.packages());
      this.changed({ action: "removed", id: creation.id });
      return true;
    }
    if (creation.kind === "experience") return this.writeEntryPoint(creation, null);
    if (creation.kind === "app") {
      // Back to "not installed": the app goes, its data stays (the person was not asked).
      await uninstallPackage({ home: this.dataHome(), id: creation.id, keepData: true, mounts: this.packages().mounts(), gate: this.packages().gate() }).catch(() => {});
      await (await this.appServer.getService("DesktopAppRegistryService").catch(() => null))?.refresh?.();
      return true;
    }
    return false;
  }

  /** Install one version folder of a creation. Throws (with code) when it can't. */
  async install(creation, dir, { apply = false, publicPackage = null } = {}) {
    const home = this.home();
    if (creation.kind === "theme") {
      const data = await readFile(path.join(dir, "theme.json"));
      const theme = JSON.parse(data.toString("utf8"));
      if (theme?.id !== creation.id) throw Object.assign(new Error("The theme ID differs from the creation ID."), { code: "BAD_PACKAGE" });
      const themes = await this.appServer.getService("ThemeService");
      const source = publicPackage && { data, envelope: publicPackage, signed: publicPackage.body.files.find(([file]) => file === "theme.json") };
      // A v2 theme's wallpapers and sounds come from the same verified folder (themes spec §3).
      const result = await themes.installTheme(theme, { packages: this.packages(), source, assetsDir: dir });
      // A person who asks for a theme wants to see it: the deploy they approved switches to it (apply: false keeps the
      // current one). Left to a next step, the model often stopped at "installed, not applied yet" (b4 on a test VM 2026-12-11).
      if (apply) {
        const config = await this.appServer.getService("OSConfigurationService");
        const switched = await config.setDesktopStyle(theme.id).catch((error) => ({ ok: keptAnyway(error), observed: { style: theme.id, notEverywhere: error.details?.reason }, error: error.message }));
        if (switched?.ok) return { verified: result.verified, path: result.path, applied: true, desktopStyle: switched.observed };
        return { verified: result.verified, path: result.path, applied: false, applyError: switched?.error || "the switch was not confirmed",
          next: `Installed but not switched: OSConfigurationRpc.setDesktopStyle {"style":"${theme.id}"}, then read OSConfigurationRpc.getDesktopStyle.` };
      }
      return { verified: result.verified, path: result.path, applied: false };
    }
    if (creation.kind === "widget" || creation.kind === "applet") {
      // dir is the pipeline's own: the project folder (under the data home) or a verified
      // package unpacked to staging, so it is trusted even outside the home folder.
      const result = await installFolder(home, dir, { trusted: true, expected: creation, publicPackage, packages: this.packages() });
      const listed = (await listInstalled(home)).find((item) => item.id === result.extension.id);
      if (!listed || listed.broken) throw Object.assign(new Error("It was copied but does not read back as installed."), { code: "NOT_VERIFIED" });
      this.changed({ action: "installed", id: result.extension.id, kind: result.extension.kind });
      return { verified: true, extension: result.extension, replaced: result.replaced,
        next: result.extension.kind === "widget"
          ? `Wherever it is already on the desktop it updates now. The person asked for it, so place it now: UserExtensionRpc.place {"id":"${result.extension.id}"}.`
          : `Wherever it is already in the panel it updates now. The person asked for it, so place it now: UserExtensionRpc.place {"id":"${result.extension.id}","section":"right"}.` };
    }
    if (creation.kind === "experience") {
      const source = await readFile(path.join(dir, "entrypoint.js"), "utf8");
      await this.writeEntryPoint(creation, source);
      return { verified: true, entrypoint: creation.id, next: `Open it: ExperienceRuntimeRpc.createSession {"entrypoint":"${creation.id}"}.` };
    }
    if (creation.kind === "app") {
      // One path for every install: a (signed) package of the version, installed as local.
      const result = await this.packages().deployApp(creation, dir);
      // the catalogue overlay and backend host hear of it too, as for any install: the Assistant found none of a
      // just-deployed app's commands ("No catalogue entry app:local.me.Subscriptions:add-subscription", s08 test VM 2026-12-11)
      await this.packages().refreshRegistry();
      return { verified: true, app: result.app, dataFolder: result.dataFolder, next: `Open it: DesktopAppRegistryRpc.launchApp {"appId":"${result.app.id}"}.` };
    }
    throw Object.assign(new Error(`Unknown kind ${creation.kind}.`), { code: "INVALID_KIND" });
  }

  /** Write (or with null source remove) an experience entry point and its experience.yaml entry. */
  async writeEntryPoint(creation, source) {
    const runtime = await this.appServer.getService("ExperienceRuntimeService");
    const { path: projectRoot } = await runtime.ensureDefaultProject();
    const file = path.join(projectRoot, "src", "entrypoints", `${creation.id}.js`);
    const manifestFile = path.join(projectRoot, "experience.yaml");
    const doc = parseDocument(await readFile(manifestFile, "utf8"));
    if (source === null) {
      await rm(file, { force: true });
      doc.deleteIn(["entrypoints", creation.id]);
    } else {
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, source);
      await rename(tmp, file);
      doc.setIn(["entrypoints", creation.id], doc.createNode({ file: `src/entrypoints/${creation.id}.js`, title: creation.name,
        ...(creation.description ? { description: creation.description } : {}), category: creation.category || "object-centric", tags: ["made-by-assistant"] }));
    }
    const tmpManifest = `${manifestFile}.${process.pid}.tmp`;
    await writeFile(tmpManifest, String(doc));
    await rename(tmpManifest, manifestFile);
    return true;
  }

  // ── delete ──
  /**
   * What of this creation is installed on this computer, or null: a deploy that is live, or
   * (an app) an installed package. The install is a separate copy of the project's files.
   */
  async installedCopy(creation, apps = null) {
    const state = await this.readState(creation.kind, creation.id);
    const deployed = state && state.current !== null && state.current !== undefined && state.current !== -1;
    // An app is installed when its package is: the deploy record alone said INSTALLED after
    // uninstallApp had removed it and answered NOT_FOUND (2026-12-09 showcase s09).
    if (creation.kind === "app") {
      const app = (apps || await listPackages(this.dataHome())).find((a) => a.id === creation.id);
      if (!app) return null;
      return deployed ? { kind: "app", id: creation.id, via: "deploy", version: state.current } : { kind: "app", id: creation.id, via: "package", version: app.version };
    }
    if (deployed) return { kind: creation.kind, id: creation.id, via: "deploy", version: state.current };
    return null;
  }

  /** Store submissions this computer made from the project (they live on the portal and stay). */
  async storeSubmissionsOf(projectId) {
    const store = await this.appServer.getService("AppStoreService").catch(() => null);
    const installs = await store?.readInstalls?.().catch(() => null);
    return Object.entries(installs?.projects || {}).filter(([, project]) => project === projectId).map(([appId]) => appId);
  }

  /**
   * Delete a creation project: its folder goes to the Trash (restorable from Files; create new
   * with the same project id registers it again) and it leaves the Projects list. What is
   * installed is a separate copy: unless keepInstalled, an installed creation is refused, so
   * the person decides first. Store submissions on the portal are never touched.
   */
  async deleteProject({ project, keepInstalled = false }) {
    const { projectId, projectRoot, folder } = await this.creationFolder(project);
    if (projectId === "default") return problem("PROTECTED", "The default project can't be deleted.");
    const service = await this.projects();
    const registration = (await service.listWorkspaces()).projects?.find((p) => p.id === projectId);
    if (registration?.kind !== "managed") return problem("NOT_MANAGED", `"${projectId}" is a folder registered from elsewhere; only projects made here can be deleted. Its files stay where they are.`);
    const { creation } = await readCreation(folder);
    if (!creation) return problem("NO_CREATION", `"${projectId}" holds no creation (creation.json), so it isn't deleted from here.`);
    const label = creation.name || creation.id;
    const installed = await this.installedCopy(creation);
    if (installed && !keepInstalled) {
      return problem("INSTALLED", `"${label}" is installed on this computer. Uninstall it first, or delete the project with keepInstalled true: the installed copy stays and keeps working, but it can no longer be updated or rolled back from this project.`,
        { deleted: false, project: projectId, installed });
    }
    const submitted = await this.storeSubmissionsOf(projectId);
    // Projects live under XDG_DATA_HOME, which can be on another volume than the home's Trash.
    const moved = await moveToTrash(this.home(), projectRoot, { copyAcrossDevices: true, ...(this.trashOptions || {}) });
    if (!moved.trashed) return problem(moved.code || "TRASH_FAILED", `Nothing was deleted: the project folder could not be moved to the Trash${moved.message ? ` (${moved.message})` : ""}.`, { deleted: false, project: projectId });
    await service.removeWorkspace(projectId);
    this.log.info("creation project deleted", { project: projectId, kind: creation.kind, keptInstalled: Boolean(installed) });
    return { ok: true, verified: true, deleted: true, project: projectId, kind: creation.kind, id: creation.id, trashName: moved.trashName,
      installedKept: installed || null,
      store: submitted.length ? `Its store submissions (${submitted.join(", ")}) stay on the store; withdraw them in App Center > My creations if needed.` : null,
      next: `It is in the Trash as "${moved.trashName}". To undo: restore it from the Trash in Files, then create new with projectId "${projectId}" to open it again.` };
  }

  // ── list / uninstall ──
  async list() {
    const names = await readdir(this.root()).catch(() => []);
    const out = [];
    for (const name of names.sort()) {
      const state = JSON.parse(await readFile(path.join(this.root(), name, "state.json"), "utf8").catch(() => "null"));
      if (state) out.push({ kind: state.kind, id: state.id, project: state.project, current: state.current, previous: state.previous, deployedAt: state.deployedAt });
    }
    // Drafts (never deployed) are creations too, so they can be found and deleted; each entry
    // says whether its project is still here (a deleted project's installed copy stays listed).
    const managed = await this.projects().then((svc) => svc.listWorkspaces()).then((r) => (r?.projects || []).filter((p) => p.kind === "managed" && p.id !== "default")).catch(() => []);
    const here = new Set();
    for (const registration of managed) {
      const folder = path.join(registration.projectRoot || registration.root, "creation");
      const { creation } = await readCreation(folder).catch(() => ({}));
      if (!creation?.kind || !creation?.id) continue;
      here.add(registration.id);
      // Its name, version and when it last changed, for App Center's My creations.
      const changed = await stat(path.join(folder, "creation.json")).catch(() => null);
      const manifest = creation.kind === "app" ? JSON.parse(await readFile(path.join(folder, "app.json"), "utf8").catch(() => "{}")) : {};
      const details = { name: creation.name || manifest.name, version: manifest.version || creation.version || null, changedAt: changed ? changed.mtime.toISOString() : null };
      const deployed = out.find((c) => c.project === registration.id);
      if (deployed) Object.assign(deployed, { name: deployed.name || details.name, version: details.version, changedAt: details.changedAt });
      else out.push({ kind: creation.kind, id: creation.id, ...details, project: registration.id, current: -1, previous: -1, draft: true });
    }
    const apps = await listPackages(this.dataHome());
    // Installed is what deleteProject calls installed, a copy that came from the store included.
    for (const entry of out) Object.assign(entry, { projectHere: here.has(entry.project), installed: Boolean(await this.installedCopy(entry, apps)) });
    return { creations: out, apps, sources: await listSources(this.dataHome()) };
  }

  async uninstallApp({ appId, keepData, expectedStore }) {
    const result = await uninstallPackage({ home: this.dataHome(), id: appId, keepData, expectedStore, mounts: this.packages().mounts(), gate: this.packages().gate() });
    await nameDeleted(this.appServer, "apps", [appId], this.log);
    // A deployed creation of this id is no longer installed: its record says so (a later deploy
    // installs it again; a rollback has nothing to go back from).
    const state = await this.readState("app", appId);
    if (state && state.current !== null && state.current !== undefined && state.current !== -1) {
      await this.writeState("app", appId, { ...state, current: -1, previous: null, uninstalledAt: new Date().toISOString() });
    }
    // Phase 4 (§11.2 security 12): its backend units, activities, grants, keyring scope
    // (unless kept) and catalogue entries go with it.
    const cleanup = await (await this.appServer.getService("AppBackendService").catch(() => null))?.appRemoved?.(appId, { keepData }).catch((error) => ({ failed: error.message }));
    if (cleanup) result.cleanup = cleanup;
    const windowsClosed = await this.closeRemovedAppWindows(appId);
    if (windowsClosed) result.windowsClosed = windowsClosed;
    const unpinned = await this.unpinRemovedApp(appId);
    if (unpinned.length) result.unpinned = unpinned;
    const registry = await this.appServer.getService("DesktopAppRegistryService").catch(() => null);
    await registry?.refresh?.();
    return { ok: true, verified: true, ...result };
  }

  /**
   * An app that is gone leaves no window open: its windows (by app id, or a web app's window
   * instance `web-<id>`, which the shell keeps once the registry no longer names the app) are
   * closed (2026-12-09: an uninstalled web app's window stayed open on its site). Returns how many.
   */
  async closeRemovedAppWindows(appId) {
    let closed = 0;
    try {
      const desktop = await this.appServer.getService("DesktopWindowService").catch(() => null);
      const windows = await desktop?.listWindows?.();
      for (const w of Array.isArray(windows) ? windows : []) {
        if (w?.appId !== appId && w?.windowInstanceId !== `web-${appId}`) continue;
        try {
          await desktop.performWindowAction({ id: String(w.id), action: "close" });
          closed += 1;
        } catch (error) {
          this.log.warn(`Could not close a window of ${appId}: ${error.message}`);
        }
      }
    } catch (error) {
      this.log.warn(`Could not list the windows of ${appId}: ${error.message}`);
    }
    return closed;
  }

  /**
   * An app that is gone leaves no pins behind: its dock pin and launcher pin are
   * removed (2026-12-09: two uninstalled web apps stayed on the dock as generic icons). Returns
   * where it was unpinned; a place that can't be read or written is logged and skipped.
   */
  async unpinRemovedApp(appId) {
    const unpinned = [];
    try {
      const dock = await this.appServer.getService("DesktopWindowService").catch(() => null);
      // Every dock list: the global one and each workspace's own.
      if (dock?.unpinFromEveryDockList) {
        if (await dock.unpinFromEveryDockList(appId)) unpinned.push("dock");
      } else if ((await dock?.getPinnedAppIds?.())?.includes?.(appId)) {
        await dock.setAppPinned({ appId, pinned: false });
        unpinned.push("dock");
      }
    } catch (error) {
      this.log.warn(`Could not take ${appId} off the dock: ${error.message}`);
    }
    try {
      const config = await this.appServer.getService("OSConfigurationService").catch(() => null);
      const launcher = await config?.getSettingsStrict?.("launcher-apps");
      if (Array.isArray(launcher?.pinnedAppIds) && launcher.pinnedAppIds.includes(appId)) {
        const saved = await config.updateSettingsStrict("launcher-apps", (settings) => ({ ...settings, pinnedAppIds: (settings.pinnedAppIds || []).filter((id) => id !== appId) }));
        this.appServer.io?.emit?.("launcher-pins-updated", [...(saved?.pinnedAppIds || [])]);
        unpinned.push("launcher");
      }
    } catch (error) {
      this.log.warn(`Could not take ${appId} out of the launcher's pins: ${error.message}`);
    }
    return unpinned;
  }
}
