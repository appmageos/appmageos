import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { catalogSize, formatCatalogSize } from "./AppProvider.js";
import { BoxAppProvider } from "./BoxAppProvider.js";
import { asks } from "./AutomaticUpdates.js";
import { waydroidEnvironment } from "../../helpers/user-data-paths.js";
import path from "node:path";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
const WAYDROID_API_LEVEL = 33;
const ANDROID_DESKTOP_BLOCKED_CATEGORIES = new Set([
  "app manager", "app store & updater", "camera", "game helper",
  "keyboard & ime", "launcher", "live wallpaper", "phone & sms",
  "remote controller", "wallpaper", "wearable"
]);
const ANDROID_DESKTOP_BLOCKED_FEATURE_PREFIXES = Object.freeze([
  "android.hardware.bluetooth", "android.hardware.camera", "android.hardware.location.gps",
  "android.hardware.nfc", "android.hardware.sensor", "android.hardware.telephony",
  "android.hardware.usb"
]);
const ANDROID_DESKTOP_DEVICE_APP_NAME = /\b(a2dp|android auto|bluetooth|camera|dialer|gamepad|keyboard|launcher|mms|remote control(?:ler)?|sms|touchpad|wallpaper|wear\s*os)\b/i;
// Curated allowlist (revision 1) of F-Droid package names, mirroring the
// hand-picked Flatpak/Windows/CLI/OCI catalogs instead of surfacing the full,
// uncurated live F-Droid index (~3,200 apps after the automatic desktop-
// suitability filter above -- overwhelming and unvetted for actually running
// well under Waydroid on this hardware). Release metadata (APK URL, sha256,
// version) still resolves live from F-Droid's index at browse/install time in
// loadAndroidCatalog() -- only *which* package IDs are shown is restricted
// here, so entries never go stale the way a fully static catalog would.
const ANDROID_CURATED_PACKAGES = new Set([
  "org.mozilla.fennec_fdroid", "com.duckduckgo.mobile.android", "com.stoutner.privacybrowser.standard", "de.baumann.browser",
  "info.plateaukao.einkbro", "org.schabi.newpipe", "com.nononsenseapps.feeder", "de.danoeh.antennapod",
  "org.wikipedia", "eu.siacs.conversations", "org.briarproject.briar.android", "ch.threema.app.libre",
  "com.nextcloud.talk2", "net.gsantner.markor", "net.cozic.joplin", "com.orgzlyrevived",
  "com.logseq.app", "com.standardnotes", "org.tasks", "ws.xsoh.etar",
  "org.documentfoundation.libreoffice", "com.nextcloud.client", "com.github.catfriend1.syncthingfork", "org.fossify.filemanager",
  "de.qwerty287.ftpclient", "com.beemdevelopment.aegis", "org.liberty.android.freeotpplus", "org.adaway",
  "eu.faircode.netguard", "de.blinkt.openvpn", "net.mullvad.mullvadvpn", "proton.android.pass.fdroid",
  "org.connectbot", "org.videolan.vlc", "org.jellyfin.mobile", "org.fossify.musicplayer",
  "code.name.monkey.retromusic", "org.akanework.gramophone", "org.oxycblt.auxio", "org.proninyaroslav.libretorrent",
  "org.koreader.launcher.fdroid", "com.artifex.mupdf.viewer.app", "com.foobnix.pro.pdf.reader", "universe.constellation.orion.viewer",
  "org.fossify.gallery", "org.fossify.paint", "com.burhanrashid52.photoediting", "com.ichi2.anki",
  "dev.atajan.lingva_android", "com.annie.dictionary.fork", "app.organicmaps", "net.osmand.plus",
  "de.grobox.liberario", "org.fossify.math", "com.darkempire78.opencalculator", "com.sadellie.unitto",
  "org.fossify.clock", "com.best.deskclock", "org.fossify.voicerecorder", "com.machiav3lli.backup",
  "org.woheller69.omweather", "com.ominous.quickweather", "org.totschnig.myexpenses", "com.danilkinkin.buckwheat",
  "org.electrum.electrum", "me.hackerchick.catima", "com.termux", "com.termux.api",
  "org.exbin.bined.editor.android", "com.foxdebug.acode", "org.lichess.mobileV2", "org.moire.opensudoku",
  "dev.lucanlm.antimine", "org.andstatus.game2048", "de.tobiasbielefeld.solitaire", "com.shatteredpixel.shatteredpixeldungeon",
  "org.develz.crawl", "io.anuke.mindustry", "ru.wohlsoft.thextech.fdroid", "app.pachli",
  "org.joinmastodon.android", "com.gianlu.aria2app", "be.ppareit.swiftp_free", "dev.yashgarg.qbit",
  "com.jiaqifeng.hacki", "com.newsblur", "opencontacts.open.com.opencontacts", "org.fossify.notes",
  "org.fossify.calendar", "com.hegocre.nextcloudpasswords", "de.lolo.rssreader", "com.geekorum.ttrss.free",
  "io.element.android.x", "com.offlinecurrencyconverter.app", "com.roufsyed.onekey", "co.appreactor.news"
]);


// Parse the large repository document outside the session process. Only
// selected metadata crosses back. The archive is never executed or unpacked.
const filterIndex = `
import json, sys, zipfile
names = set(sys.argv[2:])
with zipfile.ZipFile(sys.argv[1]) as jar:
    matches = [entry for entry in jar.infolist() if entry.filename == "index-v1.json"]
    if len(matches) != 1 or not 0 < matches[0].file_size <= 256 * 1024 * 1024:
        raise ValueError("Invalid Android index")
    with jar.open(matches[0]) as stream:
        index = json.load(stream)
json.dump({
    "apps": [app for app in index["apps"] if app.get("packageName") in names],
    "packages": {name: items for name, items in index["packages"].items() if name in names}
}, sys.stdout)
`;
import { childEnvironment } from "../../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

export async function decodeAndroidIndex(response, cache) {
  const dir = await fs.promises.mkdtemp(path.join(cache, "android-index-"));
  const archive = path.join(dir, "index.jar");
  try {
    let bytes = 0;
    async function* bounded() {
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        if (bytes > 48 * 1024 * 1024) throw new Error("Android index exceeds download limit");
        yield chunk;
      }
    }
    await pipeline(bounded(), fs.createWriteStream(archive, { flags: "wx", mode: 0o600 }));
    const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-c", filterIndex, archive, ...ANDROID_CURATED_PACKAGES],
      { env: childEnvironment(), timeout: 30_000, maxBuffer: 12 * 1024 * 1024 });
    return stdout;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

// F-Droid v1 localized assets live in a per-package, per-locale tree.
// Only the older APK-derived icons live in the shared icons directory.
export function androidArtwork(base, meta, locale) {
  const localized = meta.localized?.[locale] || {};
  const iconName = raw => typeof raw === "string" ? raw : raw?.[locale] || raw?.en ||
    Object.values(raw || {}).find(item => typeof item === "string");
  const encode = name => typeof name === "string" && !name.startsWith(".") &&
    !/[\\/]/.test(name) && /\.(png|jpe?g|webp)$/i.test(name) ? encodeURIComponent(name) : null;
  const root = base + "/" + encodeURIComponent(meta.packageName) + "/" + locale;
  const localIcon = encode(iconName(localized.icon));
  const legacy = encode(iconName(meta.icon));
  const icon = localIcon ? root + "/" + localIcon : legacy ? base + "/icons/" + legacy : null;
  const screenshots = [];
  for (const category of ["phoneScreenshots", "sevenInchScreenshots", "tenInchScreenshots"]) {
    const files = localized[category];
    if (!Array.isArray(files)) continue;
    for (const file of files) {
      const name = encode(file);
      if (name) screenshots.push(root + "/" + category + "/" + name);
    }
    if (screenshots.length) break;
  }
  return { icon, screenshots };
}

export class AndroidSource extends BoxAppProvider {
  static definition = { boxTarget: true, id: "android", name: "Android", icon: "android2", runtimeType: "android", executable: "waydroid", profile: "android" };
  static repository = { provider: "android", id: "fdroid", name: "AppMage Curated Android", portalPath: "/public/app-center/v1/proxy/fdroid", enabled: true, systemDefault: true, managedBy: "osportal", catalogRevision: 1 };

  async browse(query = "") {
    const repository = await this.center.enabledRepository("android", "fdroid");
    if (!repository) return [];
    const baseUrl = repository.url.replace(/\/$/, "");
    const installed = new Set((await this.installed()).map(item => item.id));
    const q = query.trim().toLowerCase();
    const apps = await this.loadAndroidCatalog(repository, baseUrl);
    return apps
      .filter(app => !q || `${app.id} ${app.name} ${app.description}`.toLowerCase().includes(q))
      .map(app => ({ ...app, installed: installed.has(app.id) }));
  }

  async loadAndroidCatalog(repository, baseUrl) {
    const cacheKey = `${repository.id}:${baseUrl}`;
    if (this.androidCatalogCache?.key === cacheKey && Math.abs(Date.now() - this.androidCatalogCache.loadedAt) < 6 * 60 * 60 * 1000) {
      return this.androidCatalogCache.apps;
    }
    if (this.androidCatalogPromise) return this.androidCatalogPromise;
    this.androidCatalogPromise = (async () => {
      const normalizedPath = path.join(this.center.catalogCache, `android-${repository.id}-normalized-v4.json`);
      try {
        const stat = await fs.promises.stat(normalizedPath);
        if (Math.abs(Date.now() - stat.mtimeMs) < 6 * 60 * 60 * 1000) {
          const apps = JSON.parse(await fs.promises.readFile(normalizedPath, "utf8"));
          this.androidCatalogCache = { key: cacheKey, loadedAt: stat.mtimeMs, apps };
          return apps;
        }
      } catch {}
      const index = await this.center.fetchCatalogJson(`android-${repository.id}-curated-v1.json`, `${baseUrl}/index-v1.jar`,
        6 * 60 * 60 * 1000, { timeoutMs: 60_000, decode: decodeAndroidIndex });
      const metadata = new Map((index.apps || []).map(app => [app.packageName, app]));
      const apps = [];
      for (const [packageName, releases] of Object.entries(index.packages || {})) {
        if (!ANDROID_CURATED_PACKAGES.has(packageName)) continue;
        const meta = metadata.get(packageName) || {};
        const locale = meta.localized?.["en-US"] ? "en-US" : "en";
        const localized = meta.localized?.[locale] || {};
        const release = this.selectCompatibleAndroidRelease(releases);
        if (!release?.apkName) continue;
        if (!this.isDesktopSuitableAndroidApp(meta, localized, release)) continue;

        apps.push({
          id: packageName, runtimeId: packageName, name: localized.name || meta.name || packageName,
          description: localized.summary || meta.summary || localized.description || meta.description || "",
          version: release.versionName || String(release.versionCode || ""), versionCode: Number(release.versionCode || 0), provider: "android", runtimeType: "android",
          repository: repository.id, categories: this.center.inferCategories(`${(meta.categories || []).join(" ")} ${meta.name || ""} ${meta.summary || ""}`),
          installed: false, url: `${baseUrl}/${encodeURIComponent(release.apkName)}`,
          sizeBytes: catalogSize(release.size), downloadBytes: catalogSize(release.size), size: formatCatalogSize(release.size),
          sha256: release.hashType === "sha256" ? release.hash : null,
          ...androidArtwork(baseUrl, meta, locale),
          available: true, runtimeState: "ready", catalogSource: repository.name
        });
      }
      const temporary = `${normalizedPath}.tmp`;
      await fs.promises.writeFile(temporary, JSON.stringify(apps), { mode: 0o600 });
      await fs.promises.rename(temporary, normalizedPath);
      this.androidCatalogCache = { key: cacheKey, loadedAt: Date.now(), apps };
      return apps;
    })();
    try { return await this.androidCatalogPromise; }
    finally { this.androidCatalogPromise = null; }
  }

  selectCompatibleAndroidRelease(releases, apiLevel = WAYDROID_API_LEVEL) {
    return [...(Array.isArray(releases) ? releases : [])]
      .filter(release => {
        const native = Array.isArray(release.nativecode) ? release.nativecode : [];
        const abiCompatible = native.length === 0 || native.some(abi => /^x86(?:_64)?$/i.test(String(abi)));
        const minSdk = Number(release.minSdkVersion || 0);
        const maxSdk = Number(release.maxSdkVersion || Number.MAX_SAFE_INTEGER);
        return abiCompatible && minSdk <= apiLevel && maxSdk >= apiLevel;
      })
      .sort((a, b) => Number(b.versionCode || 0) - Number(a.versionCode || 0))[0] || null;
  }

  isDesktopSuitableAndroidApp(meta = {}, localized = {}, release = {}) {
    const categories = (meta.categories || []).map(value => String(value).trim().toLowerCase());
    if (categories.some(category => ANDROID_DESKTOP_BLOCKED_CATEGORIES.has(category))) return false;
    const features = (release.features || []).map(value => String(value).trim().toLowerCase());
    if (features.some(feature => ANDROID_DESKTOP_BLOCKED_FEATURE_PREFIXES.some(prefix => feature.startsWith(prefix)))) return false;
    const identity = `${localized.name || meta.name || ""} ${localized.summary || meta.summary || ""}`;
    return !ANDROID_DESKTOP_DEVICE_APP_NAME.test(identity);
  }

  // Pre-installed Android system packages that should not appear in the App Center
  // unless the user explicitly un-hides them.
  static ANDROID_SYSTEM_PACKAGES = new Set([
    "android", "com.android.backupconfirm", "com.android.bluetooth",
    "com.android.bluetoothmidiservice", "com.android.captiveportallogin",
    "com.android.carrierdefaultapp", "com.android.cellbroadcastreceiver",
    "com.android.certinstaller", "com.android.companiondevicemanager",
    "com.android.contacts", "com.android.defcontainer", "com.android.documentsui",
    "com.android.dreams.basic", "com.android.egg", "com.android.emergency",
    "com.android.externalstorage", "com.android.htmlviewer",
    "com.android.inputdevices", "com.android.inputmethod.latin",
    "com.android.keychain", "com.android.launcher3", "com.android.localtransport",
    "com.android.location.fused", "com.android.managedprovisioning",
    "com.android.mms.service", "com.android.mtp", "com.android.musicfx",
    "com.android.networkstack", "com.android.networkstack.permissionconfig",
    "com.android.networkstack.tethering", "com.android.nfc",
    "com.android.packageinstaller", "com.android.pacprocessor",
    "com.android.phone", "com.android.printspooler", "com.android.providers.blockednumber",
    "com.android.providers.calendar", "com.android.providers.contacts",
    "com.android.providers.downloads", "com.android.providers.downloads.ui",
    "com.android.providers.media", "com.android.providers.media.module",
    "com.android.providers.settings", "com.android.providers.telephony",
    "com.android.providers.userdictionary", "com.android.proxyhandler",
    "com.android.server.telecom", "com.android.settings",
    "com.android.shell", "com.android.sharedstoragebackup",
    "com.android.simappdialog", "com.android.smspush", "com.android.soundpicker",
    "com.android.statementservice", "com.android.storagemanager",
    "com.android.stk", "com.android.systemui", "com.android.timezone.updater",
    "com.android.traceur", "com.android.vending", "com.android.vpndialogs",
    "com.android.wallpaper.livepicker", "com.android.wallpaperbackup",
    "com.android.wallpapercropper", "com.android.webkit",
    "com.android.wifi.resources", "com.google.android.gms",
    "com.google.android.gsf", "com.google.android.gsf.login",
    "com.google.android.packageinstaller",
    "lineageos.platform", "org.lineageos.jelly", "org.lineageos.recorder",
    "org.lineageos.eleven", "org.lineageos.aperture"
  ]);

  windowIds(id) { return [id, "waydroid." + id, "waydroid-" + id]; }

  async installed(options = {}) {

    const records = (await this.center.readState()).androidApps || {};
    let versions;
    if (options.includeVersions && Object.keys(records).length) {
      const boxes = await this.center.boxes();
      const box = await boxes.find("android");
      if (box) versions = await boxes.android.runningVersions(box);
    }
    const appDir = path.join(waydroidEnvironment(this.userEnv).XDG_DATA_HOME, "applications");
    const entries = Object.entries(records).filter(([id]) =>
      /^[a-zA-Z0-9._-]+$/.test(id) && !AndroidSource.ANDROID_SYSTEM_PACKAGES.has(id));
    return Promise.all(entries.map(async ([id, app]) => {
      let icon;
      try {
        const desktop = await readFile(path.join(appDir, "waydroid." + id + ".desktop"), "utf8");
        icon = desktop.match(/^Icon=(.+)$/m)?.[1]?.trim();
      } catch { /* Icon export can lag package registration. */ }
      return {
        ...app, nativeAppIds: this.windowIds(id), id, runtimeId: id, name: app.name || id,
        version: app.version || "", versionCode: Number(versions?.[id] || app.versionCode || 0),
        provider: "android", runtimeType: "android", categories: app.categories || ["utilities"],
        installed: true, available: true, runtimeState: "ready", icon: icon || app.icon || null
      };
    }));
  }

  async withInstalledAndroid(appId, operation, installed, onTransfer) {
    const id = (installed || (await this.center.readState()).androidApps?.[appId])?.boxId;
    if (!id) throw new Error("Android app is not installed in a Box");
    return (await this.center.boxes()).withAndroid(async (box, provider) => {
      const record = (await this.center.readState()).androidApps?.[appId];
      if (!record?.boxId || record.boxId !== box.id) throw new Error("Android installation changed");
      return operation(box, provider);
    }, false, id, onTransfer);
  }


  collection = "androidApps";
  suffix = ".apk";
  // Android refuses to go back to the version before, and replacing a package ends the running app.
  async automatic() { return asks("no-way-back"); }

  newer(app, current) {
    return Number(current.versionCode) > 0 && Number(app.versionCode) > Number(current.versionCode);
  }

  async publishPackage(box, appId, next) {
    if (!next) return this.center.writeState({}, this.collection, appId);
    const state = await this.center.readState();
    state.androidApps ||= {};
    state.androidApps[appId] = { ...next, boxId: box.id, id: appId, runtimeId: appId };
    await this.center.writeState(state, this.collection, appId);
  }

  async recover(box, { id, previous, next }, code) {
    const record = (await this.center.readState()).androidApps?.[id];
    if ((record && record.boxId !== box.id) ||
        (record?.versionCode !== previous && record?.versionCode !== next?.versionCode)) {
      throw new Error("Cannot reconcile Android installation");
    }
    if (code === next?.versionCode) await this.publishPackage(box, id, next);
    else if (record?.versionCode !== code) throw new Error("Cannot reconcile Android installation");
    await this.center.inventoryChanged(this.definition.id);
  }

  async apply(app, archive, previous, report, targetId, onTransfer) {
    const appId = app.id;
    const install = async (box, provider) => {
      const next = {
        name: app.name, version: app.version || "", versionCode: app.versionCode,
        repository: app.repository, categories: app.categories || ["utilities"],
        icon: app.icon || previous?.icon || null, installedAt: previous?.installedAt || Date.now()
      };
      await provider.changePackage(box, { id: appId, previous: previous?.versionCode, next }, async () => {
        report("Installing " + app.name, "install");
        await provider.install(box, appId, archive, next.versionCode,
          () => report("Verifying " + app.name, "verify"));
        await this.publishPackage(box, appId, next);
      });
    };
    return previous ? this.withInstalledAndroid(appId, install, previous, onTransfer)
      : (await this.center.boxes()).withAndroid(install, true, targetId, onTransfer);
  }

  async remove({ id, versionCode }) {
    await this.withInstalledAndroid(id, (box, provider) =>
      provider.changePackage(box, { id, previous: versionCode }, async () => {
        await provider.remove(box, id);
        await this.publishPackage(box, id);
      }));
  }

  async open(id, options, installed) {
    if (options.filePath) throw new Error("No Android file grant is configured");
    await this.withInstalledAndroid(id, (box, provider) => provider.launch(box, id), installed);
    return this.windowIds(id);
  }
}
