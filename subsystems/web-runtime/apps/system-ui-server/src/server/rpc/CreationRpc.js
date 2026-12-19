// Everything the Assistant builds for a person -- a theme, a desktop widget, a panel
// applet, a 3D experience or an app -- is a project, checked and reviewed before it is deployed.
// See services/CreationService.js and creations/CreationChecks.js.
import path from "node:path";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { dataHomeOf, installPackage } from "../creations/AppPackages.js";
import { KINDS } from "../creations/CreationChecks.js";

const project = z.string().min(1).max(1024).describe("The project id (create new returns it) or its folder");

export default class CreationRpc extends BaseRpc {
  service() {
    return this.appServer.getService("CreationService");
  }

  async guard(callback) {
    try {
      return await callback();
    } catch (error) {
      return { ok: false, code: error.code || "CREATION_FAILED", error: error.message };
    }
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, check: "CreationRpc.check",
    description: "Start something to build for the person -- a theme, a desktop widget, a panel applet, a 3D experience or an app -- as a project with a creation/ folder holding creation.json and starting files (a theme starts as a copy of the current one; a full app starts from the OS app template: our app shell and window controls, commands with risk, translations, docs, icon, scenes, scoring fully on the compliance check). Writes only inside that new project; nothing is installed. Reuses the project when it exists. Then edit the files, CreationRpc.check, CreationRpc.deploy.",
    intents: ["make me a theme", "build a widget", "create a panel applet", "make an experience", "build me an app", "build an app with a backend", "make a web app for a website"],
    example: { kind: "widget", id: "holiday-countdown", name: "Holiday Countdown", request: "a widget that counts down to my holiday", details: { holiday: "Goa trip, starts 2027-01-04" } },
    schema: z.object({
      kind: z.enum(KINDS),
      id: z.string().min(2).max(120).describe("theme/widget/applet/experience: lowercase-with-dashes; app: reverse-DNS like local.me.Notes"),
      name: z.string().min(1).max(64),
      request: z.string().min(1).max(2000).describe("What the person asked for, in their words: the review checks the result against it"),
      details: z.record(z.string().min(1).max(60), z.string().min(1).max(300)).optional().describe("The facts you looked up for it, by name (\"holiday\": \"Goa trip, starts 2027-01-04\"): written into what you build, and the review checks the result uses them"),
      projectId: z.string().min(2).max(64).optional(),
      appType: z.enum(["web", "full"]).optional().describe("kind app only: \"web\" (a website in its own window; the default) or \"full\" (its own window, a sandboxed backend and commands the Assistant runs without opening it)"),
      shell: z.enum(["single", "tabs"]).optional().describe("full app only: the OS app shell to use: \"single\" (one view; the default) or \"tabs\" (documents, places or lists opened side by side)"),
      description: z.string().min(20).max(600).optional().describe("full app only: one paragraph for the launcher and the store"),
      commands: z.array(z.object({
        id: z.string().min(2).max(60), title: z.string().min(1).max(80), description: z.string().min(1).max(300),
        intents: z.array(z.string().min(1).max(120)).max(8).optional(), risk: z.enum(["read", "local-write", "outward", "destructive"]),
        input: z.record(z.string(), z.unknown()).optional().describe("A JSON schema (type object) for its input"),
      }).strict()).min(1).max(20).optional().describe("full app only: its backend commands; the template wires each into app.json, the backend, the window, docs and example calls"),
    }).strict(),
  })
  async start(input) {
    return this.guard(async () => (await this.service()).create(input));
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The run check for a creation project, in a few seconds, writing nothing but screenshots in its artifacts/check/: theme tokens validate (readable text in light and dark); a widget or applet mounts and renders headless in light and dark; an experience opens and draws frames; an app has a valid manifest, starts and declares its commands; widgets, applets and apps also pass the UI-kit lint (theme tokens, no literal colours or fonts, the type scale, motion tokens; web apps are exempt). Returns ok, each step, and the exact errors to fix.",
    intents: ["check my widget", "does my theme pass", "run the check on the applet"],
    example: { project: "widget-pomodoro" },
    schema: z.object({ project }).strict(),
  })
  async check({ project: id }) {
    return this.guard(async () => (await this.service()).check({ project: id }));
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The AI review of a creation that passed its check, on the background model: does it do what the person asked, does it follow the AppMageOS look and feel in light and dark screenshots, and the rules for its kind. Returns verdict pass or fix with findings; blockers must be fixed before deploying. Off when the person turned the review off.",
    intents: ["review my theme", "review the widget before installing"],
    example: { project: "theme-sunset" },
    schema: z.object({ project }).strict(),
  })
  async review({ project: id }) {
    return this.guard(async () => (await this.service()).review({ project: id }));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Deploy one of the person's own creation projects (they call it theirs: my widget, the app I built, my project) after its run check and AI review pass, with the person's approval: installs the theme, widget, applet, experience entry point or app (as a local app with its own data folder) and keeps the previous version for CreationRpc.rollback. A failed check or a blocking review finding deploys nothing and returns the reasons. Deploying again updates it everywhere it is shown. It does not place a widget or applet or switch to a theme: its result says the next step. Installing an app from the store (\"install the top-rated X\", \"an app for X\") is AppStoreRpc.search then AppStoreRpc.install, never this.",
    intents: ["install my widget", "deploy the theme", "install the applet I made", "update my widget", "install the app I made", "deploy my project", "install my project"],
    example: { project: "widget-pomodoro" },
    schema: z.object({ project, apply: z.boolean().optional().describe("a theme: switch to it once installed (default true); false keeps the current one") }).strict(),
  })
  async deploy({ project: id, apply }) {
    return this.guard(async () => (await this.service()).deploy({ project: id, apply }));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Go back to the version of a creation deployed before the current one (for the first deploy: back to not installed). An app's data folder is kept.",
    intents: ["undo the widget update", "go back to the previous version of my theme", "roll back the applet"],
    example: { project: "widget-pomodoro" },
    schema: z.object({ project }).strict(),
  })
  async rollback({ project: id }) {
    return this.guard(async () => (await this.service()).rollback({ project: id }));
  }

  @rpcMethod({ permission: "system-only", risk: "read", everyday: true,
    description: "The creations deployed from projects (kind, id, project, current and previous version) and the apps installed outside the OS image (with their trust: local, store or side-loaded).",
    intents: ["what have you built for me", "list my creations", "which apps did I install"],
    schema: z.object({}).optional(),
  })
  async list() {
    return this.guard(async () => (await this.service()).list());
  }

  @rpcMethod({ permission: "system-only", risk: "local-write",
    description: "Turn the AI review of the Assistant's creations on or off (on by default). With it off, deploy runs the check and the person's approval only.",
    schema: z.object({ enabled: z.boolean() }).strict(),
  })
  async setReview({ enabled }) {
    return this.guard(async () => {
      const agent = await this.appServer.getService("AIAgentService");
      const saved = await agent.saveAgentSettings({ creationReview: enabled });
      return { ok: saved?.creationReview === enabled, verified: saved?.creationReview === enabled, creationReview: saved?.creationReview };
    });
  }

  // ── Packages (.appmage), side-loading, diff updates, kill switch ──
  @rpcMethod({ permission: "system-only", risk: "local-write", everyday: true, check: "CreationRpc.list",
    description: "Package a creation project as a signed .appmage file (one read-only EROFS image, reproducible, with a content hash of every file and a chunk index for small updates), after the same run check and AI review as deploy. Signed with the person's publisher key from their keyring (made on first use). Written to the project's packages/ folder; with repo (a folder or file:// address) also added to that update repository. Installs nothing.",
    intents: ["package my app", "make an installable file of the widget", "build the appmage package", "publish my app to the folder"],
    example: { project: "app-water", version: "1.0.0" },
    schema: z.object({ project, version: z.string().min(1).max(64).optional().describe("Like 1.0.0; default: the manifest's version or the next 1.0.N"),
      repo: z.string().min(1).max(1024).optional().describe("An update repository: an absolute folder or file:// address") }).strict(),
  })
  async package(input) {
    return this.guard(async () => (await this.service()).packages().package(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Install a package someone gave the person, as side-loaded: a signed .appmage file (an app, web app, theme, widget, applet or experience) or an app folder with app.json. Checks the signature (unsigned only when allowed on this computer), the known-bad list, that the id isn't an OS app's or pinned to another publisher, and that the person allowed this source: SOURCE_NOT_ALLOWED returns the source to ask about (then CreationRpc.allowSource). An update that adds permissions returns PERMISSIONS_ADDED: ask the person, then pass acceptPermissions. The package can't declare its own trust.",
    intents: ["install this appmage file", "install the app from my downloads", "side-load this package", "install the theme file"],
    example: { file: "~/Downloads/local.me.Water-1.0.0.appmage" },
    schema: z.object({ file: z.string().min(1).max(1024).optional().describe("A .appmage package in the person's home"),
      folder: z.string().min(1).max(1024).optional().describe("Or an unpackaged app folder (app.json) in the person's home"),
      acceptPermissions: z.boolean().optional().describe("Only after the person agreed to the added permissions") }).strict()
      .refine((a) => Boolean(a.file) !== Boolean(a.folder), "Give file or folder, not both"),
  })
  async installApp({ file, folder, acceptPermissions }) {
    return this.guard(async () => {
      const service = await this.service();
      if (file) return service.packages().install({ file, acceptPermissions });
      const home = service.home();
      const full = path.resolve(home, folder.replace(/^~(?=\/|$)/u, home));
      if (full !== home && !full.startsWith(`${home}${path.sep}`)) return { ok: false, code: "OUTSIDE_HOME", error: "The package folder must be in your home folder." };
      const result = await installPackage({ home: dataHomeOf(home), folder: full, trust: "side-loaded", gate: service.packages().gate() });
      await (await this.appServer.getService("DesktopAppRegistryService").catch(() => null))?.refresh?.();
      return { ok: true, verified: true, ...result };
    });
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Update an installed app from an update repository (a folder or file:// address), fetching only the chunks of the new image the installed one lacks; returns the bytes fetched against the full size. The new version must be signed by the publisher key pinned at first install (or a rotation the old key signed). Nothing changes unless the rebuilt image matches its signed hash; the switch is atomic and the previous version stays for CreationRpc.rollbackApp. PERMISSIONS_ADDED: ask the person, then pass acceptPermissions.",
    intents: ["update my app", "check for app updates", "update the water tracker"],
    example: { appId: "local.me.Water", repo: "file:///home/me/appmage-repo" },
    schema: z.object({ appId: z.string().min(3).max(120), repo: z.string().min(1).max(1024), version: z.string().min(1).max(64).optional(),
      acceptPermissions: z.boolean().optional() }).strict(),
  })
  async updateApp(input) {
    return this.guard(async () => (await this.service()).packages().update(input));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Go back to the version of an installed app before the current one (kept after each install or update). Its data folder is untouched.",
    intents: ["roll back the app update", "go back to the previous version of the app"],
    example: { appId: "local.me.Water" },
    schema: z.object({ appId: z.string().min(3).max(120) }).strict(),
  })
  async rollbackApp({ appId }) {
    return this.guard(async () => (await this.service()).packages().rollbackApp({ appId }));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Allow (or with allowed false, stop allowing) side-loaded packages from one source: a publisher's key (publisher:<key id>, as an install refusal names it) or unsigned. Only after the person said yes to that source; asked once per source.",
    intents: ["allow apps from this publisher", "trust this source", "stop allowing that publisher"],
    example: { source: "publisher:0123456789abcdef0123456789abcdef", name: "Example Labs" },
    schema: z.object({ source: z.string().min(3).max(80), name: z.string().max(120).optional(), allowed: z.boolean().optional() }).strict(),
  })
  async allowSource({ source, name, allowed = true }) {
    return this.guard(async () => {
      const packages = (await this.service()).packages();
      return allowed ? packages.allowSource({ source, name }) : packages.removeSource({ source });
    });
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Turn an installed app off (the kill switch: it won't start, its image is unmounted, its data is kept, the person is notified) or with disabled false back on. A known-bad app is turned off automatically when it would start.",
    intents: ["turn off that app", "disable the app", "turn the app back on"],
    example: { appId: "local.me.Water", disabled: true, reason: "Keeps crashing" },
    schema: z.object({ appId: z.string().min(3).max(120), disabled: z.boolean(), reason: z.string().max(400).optional() }).strict(),
  })
  async disableApp({ appId, disabled, reason }) {
    return this.guard(async () => {
      const packages = (await this.service()).packages();
      return disabled ? packages.disable({ appId, reason }) : packages.enable({ appId });
    });
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Where an installed app's files are: for a package install, its signed read-only image mounted (read-only, nodev, nosuid) at /run/appmage/apps/<uid>/<id>@<version>, unmounted again once idle. Refuses an app that is turned off. For checking what an install contains.",
    intents: ["where are the app's files", "show what the installed app contains"],
    example: { appId: "local.me.Water" },
    schema: z.object({ appId: z.string().min(3).max(120) }).strict(),
  })
  async appRoot({ appId }) {
    return this.guard(async () => {
      const service = await this.service();
      const root = await service.installedAppRoot(appId);
      if (root.image) service.releaseAppRoot({ id: appId, version: root.version });
      return { ok: true, ...root };
    });
  }

  @rpcMethod({ permission: "system-only", risk: "read", agent: false,
    description: "For the gateway: where to serve an installed app's window files from. Holds the app's image mounted while it has a window open (released once its windows are gone); refuses an app that is turned off (APP_DISABLED).",
    schema: z.object({ appId: z.string().min(3).max(120) }).strict(),
  })
  async openAppRoot({ appId }) {
    return this.guard(async () => {
      const { root, version, image } = await (await this.service()).appRoots().acquire(appId);
      return { ok: true, root, version, image };
    });
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "CreationRpc.list",
    description: "Developer setting: allow installing unsigned packages on this computer (off by default). Unsigned packages still need their source allowed (CreationRpc.allowSource unsigned).",
    schema: z.object({ enabled: z.boolean() }).strict(),
  })
  async setAllowUnsigned({ enabled }) {
    return this.guard(async () => ({ ok: true, ...(await (await this.service()).packages().setAllowUnsigned(enabled)) }));
  }

  @rpcMethod({ permission: "system-only", risk: "destructive", check: "CreationRpc.list",
    description: "Delete a creation project (a theme, widget, applet, experience or app being built): its folder goes to the Trash (restorable) and it leaves the Projects list. Refused while the creation is installed here unless keepInstalled is true -- then the installed copy stays and keeps working, but can't be updated from this project; ask the person which they want. Store submissions on the portal are never deleted.",
    intents: ["delete that project", "get rid of the draft I made", "remove the widget project", "clean up my creations"],
    example: { project: "widget-pomodoro", keepInstalled: false },
    schema: z.object({ project, keepInstalled: z.boolean().optional() }).strict(),
  })
  async deleteProject({ project: id, keepInstalled }) {
    return this.guard(async () => (await this.service()).deleteProject({ project: id, keepInstalled: keepInstalled === true }));
  }

  @rpcMethod({ permission: "system-only", risk: "destructive", check: "CreationRpc.list",
    description: "Uninstall an app installed outside the OS image. Ask the person first whether to keep its data (saved files and settings): keepData true keeps it for a later reinstall, false deletes it.",
    intents: ["uninstall the app I made", "remove that web app"],
    example: { appId: "local.me.Notes", keepData: true },
    schema: z.object({ appId: z.string().min(3).max(120), keepData: z.boolean() }).strict(),
  })
  async uninstallApp({ appId, keepData }) {
    return this.guard(async () => (await this.service()).uninstallApp({ appId, keepData }));
  }
}
