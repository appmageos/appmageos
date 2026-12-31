import path from "node:path";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AgentInstalledDiscovery } from "../ai/tools/AgentInstalledDiscovery.js";
import { appDocFile, headingSlug, parseAppDocRef } from "../ai/catalogue/AgentDocRefs.js";

// The guides for people that came with this computer's apps: which there are, and a search in their
// text. One list for the Help app and the launcher's search. A guide says whom it is for in its front
// matter (`guide: user`). A developer's guide, and the `index` of an app that has a `usage` guide (a short
// page that leads to the others), can be opened from a link but are not listed.

const HELP_APP_ID = "org.appmage.Help";
const MAX_GUIDE_BYTES = 128 * 1024;
const MAX_FOLDER_DEPTH = 3;
/** An app's guide a person starts with, in this order. Settings' overview of its pages is its own. */
const START = { "org.appmage.Settings": ["panels/index"] };
const START_USUAL = ["usage", "index"];
/** Words of a question that say nothing about what is asked. */
const EMPTY_WORDS = new Set(("a about an and any appmageos are at be can computer could did do does find for from get has have help how i in is it its me my of on or "
  + "please should show some tell that the there this to up use using want we what when where which who why will with would you your").split(" "));

/** Front matter at the start of a guide is for tools, not for the person reading it. */
export function stripFrontMatter(markdown) {
  return String(markdown || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, "");
}

/** One value of the guide's front matter, or "". */
export function frontMatter(markdown, name) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(String(markdown || ""));
  const line = front?.[1].split(/\r?\n/u).find((entry) => entry.startsWith(`${name}:`));
  return line ? line.slice(name.length + 1).trim().replace(/^(["'])(.*)\1$/u, "$2") : "";
}

/** The guide's own title: its front matter title, else its first heading. */
export function guideTitle(markdown) {
  const heading = /^#\s+(.+?)\s*#*\s*$/mu.exec(stripFrontMatter(markdown));
  return frontMatter(markdown, "title") || (heading ? heading[1] : "");
}

/** The words of a question that count: "How do I connect to Wi-Fi?" is connect, wi-fi. */
export function questionWords(query) {
  const words = fold(query).split(/[^\p{L}\p{N}\p{M}-]+/u).map((word) => word.replace(/^-+|-+$/gu, "")).filter(Boolean);
  return [...new Set(words.filter((word) => !EMPTY_WORDS.has(word)))].slice(0, 12);
}

const fold = (text) => String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/gu, "").normalize("NFC").toLowerCase();

/** The text a person reads: no pictures, addresses, table rules or marks. */
const plain = (markdown) => String(markdown).replace(/!\[[^\]]*\]\([^)]*\)/gu, "").replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
  .replace(/^\s*\|?[\s:|-]+\|?\s*$/gmu, "").replace(/<\/?[a-z][^<>\n]*>/giu, "").replace(/&[a-z]+;/gu, " ").replace(/[*`>|#]+/gu, " ").replace(/\s+/gu, " ").trim();

/** The guide in parts: its beginning, and each ## and ### heading with the text below it. */
export function guideSections(markdown) {
  const sections = [{ heading: "", anchor: "", lines: [] }];
  let fence = false;
  for (const line of stripFrontMatter(markdown).split(/\r?\n/u)) {
    if (/^\s*(```|~~~)/u.test(line)) { fence = !fence; continue; }
    const heading = fence ? null : /^(#{1,3})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (heading?.[1].length === 1) continue;
    if (heading) sections.push({ heading: plain(heading[2]), anchor: headingSlug(plain(heading[2])), lines: [] });
    else sections.at(-1).lines.push(line);
  }
  return sections.map(({ lines, ...section }) => ({ ...section, text: plain(lines.join("\n")) }));
}

/** The word, or its plain form ("printers" also finds "printer"), where a word of the text begins. */
function at(text, word) {
  const forms = word.length > 4 && word.endsWith("s") ? [word, word.slice(0, -1)] : [word];
  for (const form of forms) {
    for (let index = text.indexOf(form); index >= 0; index = text.indexOf(form, index + 1)) {
      if (index === 0 || !/[\p{L}\p{N}]/u.test(text[index - 1])) return index;
    }
  }
  return -1;
}
const has = (text, word) => at(text, word) >= 0;

function snippet(text, words) {
  const folded = fold(text);
  // fold() may shorten a text with accents by a few letters; the piece shown is wide enough for that.
  const first = Math.min(...words.map((word) => at(folded, word)).filter((index) => index >= 0));
  if (!Number.isFinite(first)) return text.slice(0, 160);
  const from = first < 60 ? 0 : text.indexOf(" ", first - 60) + 1;
  return `${from > 0 ? "… " : ""}${text.slice(from, from + 160).trim()}${from + 160 < text.length ? " …" : ""}`;
}

export class GuideLibrary extends BaseClass {
  constructor(appServer = null, { discovery = new AgentInstalledDiscovery() } = {}) {
    super(appServer);
    this.discovery = discovery;
  }

  /** Every app with guides for people; read once, and again only when the installed apps change. */
  async apps() {
    const catalogue = await this.discovery.catalogue();
    if (this._read?.catalogue !== catalogue) {
      const apps = this.readApps(catalogue);
      this._read = { catalogue, apps };
      apps.catch(() => { if (this._read?.apps === apps) this._read = null; });
    }
    return this._read.apps;
  }

  async readApps(catalogue) {
    const known = catalogue.sources.apps?.apps || [];
    const apps = await Promise.all(known.map(async (app) => {
      const docsDir = appDocFile(`${app.id}/index`, known, this.discovery.appsRoot)?.docsDir;
      const guides = docsDir ? await this.readGuides(app.id, docsDir) : [];
      if (!guides.length) return null;
      const start = [...(START[app.id] || []), ...START_USUAL].map((doc) => guides.find((guide) => guide.reference === `${app.id}/${doc}`)).find(Boolean) || guides[0];
      return { app: app.id, name: app.identity?.name || guideTitle(guides[0].markdown), icon: app.identity?.icon || null, start: start.reference, guides };
    }));
    return apps.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  }

  async readGuides(appId, docsDir) {
    const guides = [];
    const walk = async (folder, depth) => {
      const entries = await readdir(path.join(docsDir, folder), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const name = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isDirectory() && depth < MAX_FOLDER_DEPTH) await walk(name, depth + 1);
        else if (entry.isFile() && entry.name.endsWith(".md")) await add(name);
      }
    };
    const add = async (name) => {
      const file = path.join(docsDir, name);
      if ((await lstat(file)).size > MAX_GUIDE_BYTES) return;
      const markdown = await readFile(file, "utf8");
      if (frontMatter(markdown, "guide") !== "user") return;
      guides.push({ reference: `${appId}/${name.slice(0, -3)}`, title: guideTitle(markdown), description: frontMatter(markdown, "description"), markdown,
        sections: guideSections(markdown).map((section) => ({ ...section, folded: fold(section.text), foldedHeading: fold(section.heading) })) });
    };
    await walk("", 1);
    const listed = guides.some((guide) => guide.reference === `${appId}/usage`) ? guides.filter((guide) => guide.reference !== `${appId}/index`) : guides;
    // An app's overviews first, the rest by title.
    const overview = (guide) => (/\/index$/u.test(guide.reference) ? guide.reference.split("/").length : 9);
    return listed.sort((a, b) => overview(a) - overview(b) || a.title.localeCompare(b.title));
  }

  /**
   * The list Help shows: names and titles, no texts. An app from the store or made here is listed by its name
   * alone: its files are in an image of its own, which is opened only when its guide is.
   */
  async list() {
    const own = (await this.apps()).map(({ guides, ...app }) => ({ ...app, builtIn: true, guides: guides.map(({ reference, title, description }) => ({ reference, title, description })) }));
    const installed = await this.installedApps().catch((error) => { this.log.warn("Installed apps not listed for Help", { error: error?.message }); return []; });
    return [...own, ...installed.map((app) => ({ app: app.id, name: app.name, icon: app.icon, start: `${app.id}/usage`, builtIn: false, guides: [] }))];
  }

  async installedApps() {
    const registry = await this.appServer?.getService?.("DesktopAppRegistryService");
    return ((await registry?.getApps?.()) || []).filter((app) => app.userInstalled === true && app.launchMode === "external");
  }

  /** One guide by its name: { id, app, content, builtIn }. Throws when there is none. */
  async guide(reference) {
    const { appId, doc } = parseAppDocRef(reference) || {};
    if (!appId) throw new Error("Not the name of a guide");
    if (((await this.discovery.catalogue()).sources.apps?.apps || []).some((app) => app.id === appId)) return { ...await this.discovery.appDoc(reference), builtIn: true };
    if (!(await this.installedApps()).some((app) => app.id === appId)) throw new Error("No such app");
    const { root } = await (await this.appServer.getService("CreationService")).appRoots().acquire(appId);
    // An app that has no usage guide has its first one in index.
    for (const name of doc === "usage" ? ["usage", "index"] : [doc]) {
      const content = await this.readInside(path.join(root, "docs"), `${name}.md`);
      if (content !== null) return { id: `${appId}/${name}`, app: appId, content, builtIn: false };
    }
    throw new Error("The app has no such guide");
  }

  /** A regular file inside the folder, never one a link in it leads to elsewhere; null when there is none. */
  async readInside(folder, name) {
    const [inside, file] = await Promise.all([realpath(folder), realpath(path.join(folder, name))]).catch(() => []);
    if (!file?.startsWith(`${inside}${path.sep}`)) return null;
    const info = await lstat(file);
    return info.isFile() && info.size <= MAX_GUIDE_BYTES ? readFile(file, "utf8") : null;
  }

  /**
   * The guides of the system's own apps that answer a question, best first: every word that counts is in the guide, or the guide is
   * about one of them ("connect a printer" is answered by "Printers"). The part named has most of the words. `names` gives an app's name in the person's language too.
   */
  async search(query, { limit = 30, names = (text) => [fold(text)] } = {}) {
    const words = questionWords(query);
    if (!words.length) return [];
    const hits = [];
    for (const app of await this.apps()) {
      const called = names(app.name).map(fold);
      for (const guide of app.guides) {
        const title = fold(guide.title), about = fold(guide.description);
        const inTitle = (word) => has(title, word) || called.some((name) => has(name, word));
        const titled = words.filter(inTitle).length;
        const whole = words.every((word) => inTitle(word) || has(about, word) || guide.sections.some((part) => has(part.foldedHeading, word) || has(part.folded, word)));
        // Help's own guide has examples of questions; it answers only what is asked about Help.
        if ((!whole || app.app === HELP_APP_ID) && !titled) continue;
        let best = null;
        for (const part of guide.sections) {
          const heading = words.filter((word) => has(part.foldedHeading, word)).length, text = words.filter((word) => has(part.folded, word)).length;
          const score = heading * 5 + text * 2;
          if (score > (best?.score || 0)) best = { part, score };
        }
        // A part is named only when it says more than the guide's title does.
        const part = best && titled < words.length ? best.part : null;
        hits.push({ reference: guide.reference, title: guide.title, app: app.app, appName: app.name, icon: app.icon,
          section: part?.anchor || null, heading: part?.heading || null,
          snippet: best?.part.text ? snippet(best.part.text, words) : guide.description,
          titled, asked: words.length, score: (titled * 20 + words.filter((word) => has(about, word)).length * 8 + (best?.score || 0)) / (whole ? 1 : 2) });
      }
    }
    return hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, limit);
  }
}

const libraries = new WeakMap();

/** The one library of this session: Help and the launcher's search read the guides once together. */
export function guideLibrary(appServer, options) {
  if (!libraries.has(appServer)) libraries.set(appServer, new GuideLibrary(appServer, options));
  return libraries.get(appServer);
}
