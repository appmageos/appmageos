import { OsAppShellBase, command, state, escapeHtml } from "@appmage/app-sdk";
import { displayParameter } from "@appmage/app-sdk/hosting";
import { AccountKeyboard } from "./AccountKeyboard.js";
import { gb } from "./format.js";
import { driveText, setSystemDrive } from "./driveText.js";
import { installerErrorMessage, installerErrorSentence, OTHER_SYSTEM_CODES, portableErrorMessage } from "./installerErrors.js";
import { defaultStrategy, renderStrategyForm, attachStrategyEvents, renderReview, canConfirmStrategy, renderReinstallReview } from "./CoexistencePanel.js";
import { renderManualPanel, attachManualEvents, canConfirmManual, renderManualReview, manualLists, eraseButtonText } from "./ManualPartitionsPanel.js";
import { attachGoneConfirm, attachShutDownConfirm, encryptedSystem, renderEfiMarkNote, renderGoneConfirm, renderShutDownConfirm } from "./OtherSystemConfirm.js";
import { InstallerNetwork, renderNetworkStep, attachNetworkStepEvents } from "./NetworkSelector.js";
import { renderTimezonePicker, attachTimezonePickerEvents, suggestInstallerTimezone, loadInstallerGeo, timezonePlace, placeRegionList } from "./TimezonePicker.js";
import { renderInstallerFormatsPicker, attachInstallerFormatsEvents, suggestInstallerFormats, formatsPlace, formatsSuggested } from "./FormatsPicker.js";
import { FEATURE_SHOWCASE } from "./featureShowcase.js";
import { installOptions, renderInstallOptions, attachInstallOptionEvents, awaitsCheck, optionText, driveName, eraseWarningText } from "./InstallOptions.js";
import { renderComesWithYou, attachComesWithYouEvents, filesCarryable, signInCarryReason } from "./ComesWithYou.js";
import { languageList, keyboardList, localeFor, languageLabel, keyboardLabel, renderNetworkLine, renderBatteryWarning, regionConfirmed, rememberRegionConfirmed, regionOf, sameRegion } from "./BeforeYouStart.js";
import { openRecoveryKeyReveal, looksLikeRecoveryKey } from "@appmage/app-sdk/recovery-key";
import { renderEncryptionChoice, attachEncryptionEvents, encryptionSummaryText } from "./EncryptionChoice.js";
import { captureFocus, afterInstallerRender } from "./installerKeyboard.js";
import { assistantMayChange, setRegion, setCarry, mayContinue, goOn, goBack } from "./AssistantSetup.js";

// This computer's recovery key (the drive's, spec disk-encryption-and-home-storage.md §5.2),
// taken once from the server's vault by revealId and
// held only here (module scope, out of the component's state, UI Controller snapshots and traces)
// until the person has stored it. Keyed by revealId.
const heldRecoveryKeys = new Map();
// The key the person last looked at (and may have saved), kept in the same place and no other. Install now
// compares it with the plan's own key: a flag can miss that a plan came with another key.
let seenRecoveryKey = null;
const heldKey = plan => heldRecoveryKeys.get(plan?.recoveryKey?.revealId) || null;

// A browser sign-in lasts at most 10 minutes (AppMageAccountService FLOW_TTL_MS); then one last look.
const ACCOUNT_PENDING_DEADLINE_MS = 10 * 60_000 + 15_000;

// The daemon enforces the same minimum (appmage-installerd.py MIN_PASSWORD_LENGTH, InstallerRpc schemas).
const MIN_PASSWORD_LENGTH = 10;
// The service gives the checks of the other systems on a slow drive 125 s; the page waits a little longer for its answer.
const PLAN_WAIT_MS = 135_000;

// The three install steps (install flow, 2026-12-16; "What comes with you" is Review's row since) and
// the views that belong to them.
const STEPS = ["how", "who", "review"];
// The live boot's first screen: language, then the network or the AppMage Account, then Try or Install.
const FIRST_RUN_VIEWS = ["language", "network", "account", "try-or-install"];
/** A zone someone chose, or "" for none or UTC (the live image's default, not a choice). */
const setZone = zone => (zone && !/^(Etc\/)?(UTC|UCT|GMT|Universal|Zulu|Greenwich)(0|[+-]0)?$/u.test(zone) ? zone : "");
// How long the page says "Finding your time zone…": the location lookup's own deadline (RegionService).
const GEO_FINDING_MS = 5000;
// The progress number standing still this long is explained in words.
const STANDSTILL_SECONDS = 8;
// A window that can't learn whether an installation runs: how long before it says so, then how often it asks.
const CHECK_DEADLINE_MS = 20000;
const CHECK_SLOW_MS = 5000;
// The page joins the window only when initialize() returns, so it waits this long for the first answer.
const FIRST_SCREEN_MS = 300;

// The daemon's last step before it writes "complete" and stops itself:
// stepIndex stepTotal-1 (appmage_install_progress.py).
export function isFinalExecutionStep(progress) {
  if (!progress) return false;
  if (progress.complete && progress.success) return true;
  const total = Number(progress.stepTotal), index = Number(progress.stepIndex);
  return Number.isFinite(total) && total > 0 && Number.isFinite(index) && index >= total - 1;
}

/** How the window was opened: "first-run" by the live boot (OSDesktopInitService), else null. */
export function installerStartTab(search = globalThis.location?.search || "") {
  return displayParameter("tab", search);
}

/** A username suggested from a full name: the first word, lowercase letters and digits. */
export function suggestUsername(fullName) {
  const first = String(fullName || "").trim().split(/\s+/)[0] || "";
  const slug = first.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!slug) return "";
  const name = /^[a-z_]/.test(slug) ? slug : `u${slug}`;
  return name === "appmage" ? "appmage-user" : name.slice(0, 31);
}

export class OsInstallerApp extends OsAppShellBase {
  installerState = state({
    id: "installer.state", description: "Read what the Installer shows: its page, why it can't install, whether the drives or a running installation could be read, the ways to install offered here, and progress. No profile, password, account detail, drive name or disk content.",
    subscribe(notify) { this._installerObservers.add(notify); return () => this._installerObservers.delete(notify); }
  }, function () {
    return { phase: this._installerLoaded ? "ready" : "loading", view: this.view, step: this.stepNumber() || null, busy: Boolean(this.busy),
      available: this.status ? Boolean(this.status.available) : null, diskCount: this.disks.length,
      // The words the window has for it, as codes: installed-system | machine-policy.
      unavailableReason: this.status && !this.status.available ? this.status.reason || "installed-system" : null,
      notAnswering: this._installerLoaded && !this.status && !this.busy && !this.checkingInstall,
      drivesUnread: this.disksUnread === true, checkingRunningInstall: this.checkingInstall || null,
      ways: this.status?.available ? this.installOptions().options.map(option => ({ kind: option.kind, available: option.available, recommended: option.recommended === true,
        ...(option.kind === "coexist" && option.disk.alongside?.refused ? { refused: option.disk.alongside.refused, reason: optionText(option, this.status).line } : {}),
        ...(option.kind === "coexist" && awaitsCheck(option.disk) ? { checking: true } : {}) })) : [],
      choice: this.selectedOption()?.kind || null,
      partitions: this.manual?.answer ? { count: this.manual.answer.rows.length, marked: Object.values(this.manual.choices).filter(choice => choice !== "keep").length,
        problems: this.manual.answer.problems.map(problem => problem.code), notices: this.manual.answer.notices.map(notice => notice.code) } : null,
      planPresent: Boolean(this.plan), complete: Boolean(this.installComplete),
      progress: this.installProgress ? { stepIndex: this.installProgress.stepIndex ?? null,
        stepTotal: this.installProgress.stepTotal ?? null, percent: this.installProgress.percent ?? null,
        idleSeconds: this.installProgress.idleSeconds ?? null, activity: this.installProgress.activity ?? null } : null };
  });

  // The live boot's first screen ends with Try or Install (first-run spec §1).
  chooseTry = command({
    id: "installer.first-run.try", risk: "local-write", description: "Keep trying AppMageOS: close the first screen and go to the desktop. Nothing is installed; the Installer icon on the desktop opens the installer again.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this._installerLoaded && this.view === "try-or-install" && !this.busy; },
    // The window's own close: true when the shell's window control took it.
    verify(_input, result) { return { passed: result.closed === true }; }
  }, function () {
    const control = window.AppMageWindow?.control;
    if (typeof control !== "function") return { closed: false };
    control.call(window.AppMageWindow, "close");
    return { closed: true };
  });

  chooseInstall = command({
    id: "installer.first-run.install", risk: "local-write", description: "Install AppMageOS from the first screen: go on to step 1, How to install (language, keyboard and network are already set). Nothing is written yet.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this._installerLoaded && this.status?.available === true && this.view === "try-or-install" && !this.busy; },
    verify(_input, result) { return { passed: result.view === "how" && this.view === "how" }; }
  }, function () {
    this.plan = null; this.view = "how"; this.render();
    this.loadLiveState();
    return { view: this.view };
  });

  // What the Assistant may set (AssistantSetup.js); everything that decides about a drive or the account is the person's.
  assistantRegion = command({
    id: "installer.region.set", risk: "local-write", description: "Set the language, keyboard, time zone or regional formats in the Installer; language is a code such as es, keyboard a layout code such as de (keyboardVariant such as nodeadkeys), timezone an IANA name such as Asia/Kolkata, formats a locale such as en_IN.UTF-8. This live session uses them at once and the installed system gets them. A plan the person already reviewed is dropped, and they continue from Your account.",
    intents: ["install in Spanish", "set the keyboard in the installer", "set the time zone for the installation"], returns: "own",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      language: { type: "string", maxLength: 32 },
      keyboard: { type: "string", maxLength: 32 },
      keyboardVariant: { type: "string", maxLength: 64 },
      timezone: { type: "string", maxLength: 64 },
      formats: { type: "string", maxLength: 32 } } },
    enabled() { return assistantMayChange(this); },
    verify(input) {
      const { profile } = this;
      return { passed: (!input.language || profile.language.startsWith(input.language.split(/[_.]/)[0])) && ["keyboard", "timezone", "formats"].every(key => input[key] === undefined || profile[key] === input[key]) };
    }
  }, function (input) { return setRegion(this, input); });

  assistantCarry = command({
    id: "installer.carry.set", risk: "local-write", description: "Choose what comes along into the installed system: the files saved while trying, the settings, and the AppMage Account sign-in. A plan the person already reviewed is dropped, and they continue from Your account.",
    intents: ["choose what comes along into the installed system"],
    returns: "own",
    inputSchema: { type: "object", additionalProperties: false, properties: { files: { type: "boolean" }, settings: { type: "boolean" }, keepSignedIn: { type: "boolean" } } },
    enabled() { return assistantMayChange(this); },
    verify(input, result) { return { passed: Object.keys(input).every(key => result[key] === input[key]) }; }
  }, function (input) { return setCarry(this, input); });

  assistantRefresh = command({
    id: "installer.refresh", risk: "local-write", description: "Read this computer's drives again, on How to install or when the Installer got no answer.",
    returns: "own", evidence: "result", inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this._installerLoaded && !this.busy && !this._confirming && !this.checkingInstall && !this.installComplete && (!this.status || this.view === "how")); }
  }, async function () {
    await this.refresh();
    this.resumeRunningExecution();
    return { answered: Boolean(this.status), drivesUnread: this.disksUnread === true, diskCount: this.disks.length };
  });

  assistantBack = command({
    id: "installer.page.back", risk: "local-write", description: "Go back one page in the Installer.",
    returns: "own", evidence: "result", inputSchema: { type: "object", additionalProperties: false },
    enabled() { return assistantMayChange(this) && Boolean(this.backTarget()); }
  }, function () { return goBack(this); });

  assistantContinue = command({
    id: "installer.page.continue", risk: "local-write", description: "Go on from the Language, region and time page, the network page or, signed in, the AppMage Account page. How to install, Your account and Review end with the person's own press; this never makes a plan, installs or writes to a drive.",
    intents: ["go on from the first page of the installer"],
    returns: "own", evidence: "result", inputSchema: { type: "object", additionalProperties: false },
    enabled() { return assistantMayChange(this) && mayContinue(this); }
  }, function () { return goOn(this); });

  constructor(config) {
    // Its own process (it must outlive the desktop shell), but the same app title bar, window
    // buttons and drag as every other app: launched --client-decorated.
    super({ appId: "org.appmage.Installer", title: "Install AppMageOS", menuEnabled: false,
      titlebar: { title: { text: "Install AppMageOS" } }, ...config });
    this._installerObservers = new Set(); this._installerLoaded = false; this._installerDisposed = false;
    this.status = null;
    this.disks = [];
    this.plan = null;
    this.busy = false;
    this.resumedExecution = false;
    // null | "checking" | "late": the installer service hasn't answered whether an install runs.
    this.checkingInstall = null;
    this.portableExecution = false;
    this.notice = "";
    // On Your account, after the Assistant changed something the person had reviewed.
    this.assistantNotice = "";
    this.planNotice = ""; // Review only: why its plan was made again
    this.portableComplete = false;
    this.online = true;
    // Step 1: the chosen way to install (an option id from installOptions) and, installing
    // alongside another system, how much space AppMageOS gets.
    this.choiceId = null;
    this.otherSystemShutDown = this.hibernatedSystemGone = false;
    this.coexistStrategy = null;
    // "Choose partitions yourself": { stableId, choices, answer, checking, error } of the chosen drive.
    this.manual = null;
    // Review's recovery key: whether to say that the plan's key replaced one the person saw or may have
    // saved, whether a plan of this window had a key, and the plan an installation was started with.
    this.keyChangedNotice = false; this._keyMade = false; this._usedPlanId = null;
    // "Encrypt this computer" on Review. Off unless the person turns it on, until the recovery key can be saved to
    // the account. The daemon only encrypts when this machine has a working security chip (plan.encryption).
    this.encrypt = false;
    // Review's "Comes with you" (InstallerRpc.getCarryOver), the person's choices, and whether its
    // Change is open.
    this.carrySummary = null;
    this.carryLoading = false;
    this.carry = { files: true, settings: true };
    this.carryOpen = false;
    // The live session's state, read each time the installer opens (Language, region and time; the battery warning).
    this.battery = null;
    this.openWindows = [];
    this.returnView = null;
    this.installComplete = false;
    this.rebootRequired = false;
    // The network step's live model (connectivity signal + Wi-Fi), made on first use.
    this.network = null;
    this.networkNextView = null;
    this.showcaseIndex = 0;
    this.showcaseTimer = null;
    this.installProgress = null;
    // Opened by the live boot (?tab=first-run, OSDesktopInitService, the first open of
    // each live boot) it is Try or Install: Language, region and time, the network, the AppMage
    // Account, then Try or Install. Opened from its icon it starts with the same page, or at
    // step 1, How to install, once the page was confirmed this live session.
    this.firstRun = installerStartTab() === "first-run";
    this.view = this.firstRun || !regionConfirmed() ? "language" : "how";
    // The live session's AppMage Account (AppMageAccountRpc.status): sign-in on the first screen,
    // the name on step 2 and "Keep me signed in". Never a token.
    this.account = null;
    this.keepSignedIn = true;
    this.profile = {
      fullName: "",
      username: "",
      computerName: "",
      language: "en_US.UTF-8",
      keyboard: "us",
      // The layout's variant ("" for the layout's own), e.g. "nodeadkeys" for German.
      keyboardVariant: "",
      // Only a zone someone set (not UTC) is taken before the live state loads; otherwise none yet.
      timezone: setZone(Intl.DateTimeFormat().resolvedOptions().timeZone),
      // Regional formats (FormatsPicker.js): follow the language and the zone's country until picked.
      formats: "en_US.UTF-8"
    };
    this.formatsChosen = false;
    this.formatLocales = null;
    // Every keyboard layout of the system (OSConfigurationRpc.getKeyboardState, the XKB registry),
    // named in the language they were read in; the short list until it arrives.
    this.keyboards = null;
    this.keyboardsLanguage = null;
    // Where the computer roughly is (SystemRpc.guessLocation), only ever asked while online.
    this.geo = null;
    this.applyStyles("OsInstallerApp-style", this.constructor.styles);
  }

  t(key, vars) { return super.t(driveText(key), vars); }

  async initialize() {
    const savedTheme = localStorage.getItem("theme") || "dark";
    document.documentElement.setAttribute("data-bs-theme", savedTheme);
    localStorage.setItem("theme", savedTheme);
    this.createShell();
    this.workspaceHost.classList.add("installer-workspace");
    this.render();
    // No answer yet must still show a window ("Inspecting…", "Checking whether…"), never an empty one.
    let answered = false, timer;
    const first = this.refresh().then(() => { answered = true; this.startAfterFirstAnswer(); });
    await Promise.race([first, new Promise(resolve => { timer = setTimeout(resolve, FIRST_SCREEN_MS); })]);
    clearTimeout(timer);
    if (this._installerDisposed) return;
    await super.initialize();
    if (this._installerDisposed) return;
    // super.initialize() writes the constructor's title once; the screen decides it from here on.
    this.syncWindowTitle({ force: true });
    if (answered) this.markInstallerLoaded();
    else first.then(() => this.markInstallerLoaded()).catch(error => this.log.warn("installer.start-failed", { code: error?.code || null }));
  }

  markInstallerLoaded() {
    if (this._installerDisposed) return;
    this._installerLoaded = true;
    for (const notify of this._installerObservers) notify();
  }

  /** Everything that needs the first status: runs once, when the installer service has answered. */
  startAfterFirstAnswer() {
    if (this._installerDisposed) return;
    // Started from initialize() but not awaited: it polls until the
    // install finishes, and initialization must not wait for that.
    this.resumeRunningExecution();
    // Online/offline follows the one connectivity signal for the installer's whole life.
    this.networkModel();
    this.watchAccount();
    // Closing the window mid-install leaves a notice that it goes on.
    this._offClose = window.AppMageWindow?.onClose?.(() => this.noteWindowClosed());
    // The live language, keyboard, time zone and battery, read now and again
    // whenever the window is shown (it is a singleton that can stay open in the background).
    this.loadLiveState();
    this._onVisible = () => { if (document.visibilityState !== "hidden") this.loadLiveState(); };
    document.addEventListener?.("visibilitychange", this._onVisible);
  }

  /** The live session's language, keyboard, time zone and battery. Each read is optional. */
  async loadLiveState() {
    if (this._installerDisposed) return;
    const read = (method, params) => this.rpc(method, params).catch(error => { this.log.debug?.("installer.live-state", { method, code: error?.code }); return null; });
    const [locale, keyboard, timezone, power] = await Promise.all([
      read("OSConfigurationRpc.getSettings", { name: "locale" }),
      read("OSConfigurationRpc.getSettings", { name: "keyboard-layout" }),
      read("SystemRpc.getTimezone"),
      read("PowerRpc.getState"),
    ]);
    if (this._installerDisposed) return;
    if (locale?.language) this.profile.language = localeFor(locale.language, this.languages());
    if (keyboard?.layout) {
      this.profile.keyboard = String(keyboard.layout);
      this.profile.keyboardVariant = typeof keyboard.variant === "string" ? keyboard.variant : "";
    }
    // Formats someone already chose in this live session (Settings or this installer) are kept.
    if (typeof locale?.formats === "string" && /^[a-z]{2,3}_[A-Z]{2}\.UTF-8$/u.test(locale.formats)) {
      this.profile.formats = locale.formats; this.formatsChosen = true;
    }
    if (!this.formatLocales) {
      const list = await read("SystemRpc.listFormatLocales");
      if (Array.isArray(list?.locales) && list.locales.length) this.formatLocales = list.locales;
    }
    await this.loadKeyboards();
    if (this._installerDisposed) return;
    // The system zone when set, else a guess from language and keyboard, until the person picks one.
    await suggestInstallerTimezone(this, String(timezone?.timezone || this.systemTimezone || ""));
    if (this._installerDisposed) return;
    this.battery = power?.battery || null;
    if (this.isInstallStep()) this.render();
    // On Language, region and time a redraw would drop what the person is choosing right now.
    else if (this.view === "language") { if (this.choosingOnRegionPage()) this.refreshRegionPickers(); else this.render(); }
    this.askWhereThisIs();
  }

  /** The location guess, not awaited: offline it answers null at once, online within 5 s. */
  askWhereThisIs() {
    // Not before the live zone was read (loadLiveState asks then): a guess that came first would replace it.
    if (this.systemTimezone === undefined) return;
    const asking = loadInstallerGeo(this);
    // "Finding your time zone…" in the page's network row while the guess is out, for at most
    // GEO_FINDING_MS (the lookup's own deadline), then the ordinary Connected line.
    if (this._geoAsking) {
      this._geoFindingUntil = Date.now() + GEO_FINDING_MS;
      clearTimeout(this._geoFindingTimer);
      this._geoFindingTimer = setTimeout(() => this.updateNetworkLine(), GEO_FINDING_MS);
      this.updateNetworkLine();
    }
    asking.then(changed => {
      if (this._installerDisposed) return;
      if (changed) {
        this.refreshRegionPickers();
        // The answer filled the zone (and unpicked formats): the live system uses them now too.
        if (!this.timezoneChosen) this.applyTimezone();
        if (!this.formatsChosen && this.profile.timezone) this.applyFormats();
      }
      this.updateNetworkLine();
    }).catch(error => this.log.debug?.("installer.geo", { code: error?.code }));
  }

  /** True while the location guess is out (and the person has not picked a time zone), within its deadline. */
  findingTimezone() {
    return Boolean(this._geoAsking && !this.timezoneChosen && Date.now() < (this._geoFindingUntil || 0));
  }

  /** True while focus is in the Language, region and time page's form (a select or a picker). */
  choosingOnRegionPage() {
    const form = this.workspaceHost?.querySelector?.("#installer-language-form");
    return Boolean(form?.contains?.(globalThis.document?.activeElement));
  }

  /** The Language, region and time page's time zone and formats rows, redrawn in place with the
   *  current values (a later guess, formats following a picked zone). A row whose search is open
   *  is left alone: the person is choosing there. */
  refreshRegionPickers({ only = null } = {}) {
    if (this.view !== "language" || !this.workspaceHost?.querySelector) return;
    for (const name of ["timezone", "formats"]) {
      if (only && only !== name) continue;
      const row = this.workspaceHost.querySelector(`[data-installer-region="${name}"]`);
      if (!row || row.querySelector(".os-tz-search:not([hidden])")) continue;
      row.innerHTML = this.regionFieldHtml(name);
      this.attachRegionPicker(name);
    }
  }

  isInstallStep() { return STEPS.includes(this.view); }
  /** The live boot's first screen, first visit: the brand moment above language and keyboard. */
  isWelcomeView() { return this.view === "language" && this.firstRun && !this.returnView; }

  /** The live boot's first screen (language, network, account, Try or Install), not a Change target. */
  /** The pages before the install steps (language, network, account, try or install), from either
   *  entry: they share one column and one top line so moving between them does not jump. */
  isFirstRunPage() { return FIRST_RUN_VIEWS.includes(this.view) && !this.isInstallStep(); }

  isFirstRunView() { return this.firstRun && !this.returnView && FIRST_RUN_VIEWS.includes(this.view); }

  /** The window's title: "Try or Install" on the first screen, "Install AppMageOS" from step 1 on. */
  windowTitleKey() {
    const installing = this.isShowingInstallProgress() || this.resumedExecution || this.portableExecution || this.installComplete;
    return !installing && this.isFirstRunView() ? "Try or Install" : "Install AppMageOS";
  }

  /** Puts windowTitleKey() in the shared title bar and the native window title, translated. */
  syncWindowTitle({ force = false } = {}) {
    const key = this.windowTitleKey();
    if (!force && key === this._windowTitleKey) return;
    this._windowTitleKey = key;
    // config.title is what OsAppShellBase re-applies on a language change.
    this.config.title = key;
    this.titlebar?.update({ title: { text: key } });
    if (this.titleLabel || this.titlebar) this.setWindowTitle(this.t(key));
  }
  stepNumber() { return STEPS.indexOf(this.view) + 1; }

  // The app title bar already says "Install AppMageOS" (see
  // the `title:` passed to super() in the constructor) -- repeating it
  // verbatim in the in-page header too just doubled up the same text.
  // This gives the header real, step-specific context instead.
  stepTitle() {
    const titles = {
      language: this.t("Language, region and time"),
      network: this.t("Network"),
      how: this.t("How to install"),
      who: this.t("Your account"),
      review: this.t("Review"),
      account: this.t("AppMage Account"),
      "try-or-install": this.t("Try or Install")
    };
    return titles[this.view] || this.t("Install AppMageOS");
  }

  escape(value) { return escapeHtml(value); }

  // Errors surface as native overlay dialogs (window.AppMageDialog, a
  // Rust-owned GTK/WebKit layer-shell window -- see subsystems/web-runtime/
  // shell/src/bridge.rs) rather than an inline div in the installer's own
  // page content. That div was easy to miss under the fold and looked like
  // ordinary page text; a modal overlay is unmissable and matches how the
  // rest of the desktop already surfaces alerts/confirmations.
  // The title says what went wrong in a few words; the message (a translated sentence, never the
  // daemon's own text) says why and what to do next (first-run spec §4).
  async showError(message, title = this.t("Something went wrong")) {
    if (!message || this._installerDisposed) return;
    try {
      await this.alertDialog(message, { title, severity:"error", icon:"error", originLabel:this.t("AppMageOS Installer"), labels: { primary: this.t("Close") } });
    } catch {
      this.notice = message;
      this.render();
    }
  }

  async refresh() {
    this.busy = true;
    this.otherSystemShutDown = this.hibernatedSystemGone = false;
    this.render();
    let listing = false;
    try {
      const status = await this.rpc("InstallerRpc.getStatus");
      // Ask before the first screen is drawn: a window opened during an installation must never
      // offer the setup pages, not even for a moment.
      const running = status?.available ? await this.runningExecution() : null;
      if (this._installerDisposed) return;
      this.status = status;
      setSystemDrive(status?.systemDrive);
      if (running) {
        this.installProgress = running;
        this.resumedExecution = true;
      }
      listing = Boolean(status?.available);
      this.disks = listing && !running ? await this.rpc("InstallerRpc.listDisks") : [];
      this.disksUnread = false;
    } catch (error) {
      // An old list is no answer: the person may have changed the drives since.
      if (listing) { this.disks = []; this.disksUnread = true; }
      await this.showError(installerErrorMessage(error), this.t("The installer couldn't start"));
    } finally {
      this.busy = false;
      this.ensureChoice();
      this.render();
    }
    void this.checkAlongside();
  }

  /** Asks for one drive after the other whether AppMageOS can go next to its system. Every other way to install can be chosen meanwhile. */
  async checkAlongside() {
    const disks = this.disks;
    const waiting = this.installOptions().options.filter(option => option.kind === "coexist" && awaitsCheck(option.disk));
    for (const { disk } of waiting) {
      let answer;
      // A plan or a new list ends a running check (CHECK_STOPPED): ask again.
      for (let asked = 0; asked < 5; asked += 1) {
        try { answer = await this.rpc("InstallerRpc.checkAlongside", { stableId: disk.stableId }, { timeoutMs: PLAN_WAIT_MS }); }
        catch (error) { answer = { refused: !error?.code || error.code === "RPC_TIMEOUT" ? "DRIVE_CHECK_TOO_SLOW" : error.code }; }
        if (this._installerDisposed || this.disks !== disks) return;
        if (answer?.refused !== "CHECK_STOPPED") break;
      }
      if (answer?.refused === "INSTALL_RUNNING") return;
      disk.alongside = { refused: answer?.refused ?? null, space: answer?.space ?? null };
      this.ensureChoice();
      if (this.view === "how" && !this.busy) this.render();
    }
  }

  // ── Step 1: How to install ──

  installOptions() { return installOptions(this.disks, this.status || {}); }

  selectedOption() {
    return this.installOptions().options.find(option => option.id === this.choiceId && option.available) || null;
  }

  /** Keep the person's choice while it is still offered; otherwise the recommended one. */
  ensureChoice() {
    const { options } = this.installOptions();
    const chosen = options.find(option => option.id === this.choiceId);
    // The person's own choice, being checked again after Refresh: it comes back with the answer unless they choose another.
    if (chosen?.kind === "coexist" && awaitsCheck(chosen.disk)) this.choiceBeforeCheck = chosen.id;
    if (!chosen?.available) {
      const before = options.find(option => option.id === this.choiceBeforeCheck);
      this.choiceId = before && awaitsCheck(before.disk) ? null : (before?.available ? before : options.find(option => option.recommended))?.id || null;
      this.coexistStrategy = null;
    }
    if (this.choiceId) this.choiceBeforeCheck = null;
    const option = this.selectedOption();
    if (option?.kind === "coexist" && !this.coexistStrategy) this.coexistStrategy = defaultStrategy(option.disk);
    if (option?.kind !== "manual") this.manual = null;
    else if (this.manual?.stableId !== option.stableId) {
      this.manual = { stableId: option.stableId, choices: {}, answer: null, checking: true, error: null };
      void this.checkPartitions();
    }
  }

  /** The installer service reads the partitions and says what the choices would do. Nothing is written. */
  async checkPartitions() {
    const manual = this.manual;
    if (!manual) return;
    const choices = { ...manual.choices };
    const asked = manual.asked = (manual.asked || 0) + 1;
    manual.checking = true;
    let answer = null, error = null;
    try {
      answer = await this.rpc("InstallerRpc.checkPartitionChoices", { stableId: manual.stableId, choices }, { timeoutMs: PLAN_WAIT_MS });
    } catch (failure) {
      this.log.warn("installer.partitions.check", { code: failure?.code || "PARTITIONS_CHECK_FAILED" });
      error = failure?.code || "INSTALLER_FAILED";
    }
    // A later choice, another card or a closed window: this answer is about the past.
    if (this._installerDisposed || this.manual !== manual || manual.asked !== asked) return;
    Object.assign(manual, { answer, error, checking: false });
    this.render();
  }

  choosePartition(id, choice) {
    if (!this.manual) return;
    this.manual.choices = { ...this.manual.choices, [id]: choice };
    this.otherSystemShutDown = this.hibernatedSystemGone = false;
    this.plan = null;
    const checked = this.checkPartitions();
    this.render();
    return checked;
  }

  chooseOption(id) {
    if (id === this.choiceId) return;
    this.choiceId = id;
    this.coexistStrategy = null;
    this.otherSystemShutDown = this.hibernatedSystemGone = false;
    this.plan = null;
    this.ensureChoice();
    this.render();
  }

  isPortableChoice() { return this.selectedOption()?.kind === "portable"; }
  isKeepChoice() { return this.selectedOption()?.kind === "reinstall-keep"; }
  // Design question Q4: keeping the files of an encrypted drive asks for this computer's recovery
  // key alone. The disk list says which drives hold an encrypted AppMageOS (appmageVarEncrypted).
  isEncryptedKeepChoice() { return this.isKeepChoice() && this.selectedOption()?.disk?.appmageVarEncrypted === true; }

  /** The encrypted system that stays on the chosen drive ("windows", "linux"), or null. */
  encryptedNeighbour() {
    const option = this.selectedOption();
    if (option?.kind === "coexist") return encryptedSystem(option.disk?.children);
    if (option?.kind === "manual") return encryptedSystem((this.manual?.answer?.rows || []).filter(row => (this.manual.choices[row.id] || "keep") === "keep"));
    return null;
  }

  /** The note of a hibernated system on no connected drive, when the choice keeps other systems. */
  goneSystem() {
    const note = this.status?.hibernationNote;
    return note?.state === "gone" && /^(coexist|manual|reinstall)/.test(this.selectedOption()?.kind || "") ? note : null;
  }

  canLeaveHow() {
    const option = this.selectedOption();
    if (!option) return false;
    if (this.encryptedNeighbour() && this.otherSystemShutDown !== true) return false;
    if (this.goneSystem() && this.hibernatedSystemGone !== true) return false;
    if (option.kind === "coexist") return canConfirmStrategy({ strategy: this.coexistStrategy });
    if (option.kind === "manual") return canConfirmManual(this.manual);
    return true;
  }

  // New passwords need MIN_PASSWORD_LENGTH. Keeping the files of an earlier installation, or after
  // the daemon found a partly set-up account on a kept drive, the password only has to open that
  // account, so any non-empty one is sent.
  passwordMinimum() {
    return this.verifyExistingPassword || this.isKeepChoice() ? 1 : MIN_PASSWORD_LENGTH;
  }

  // ── Step 3 → 4: the plan ──

  loadCarryOver() {
    if (this.carrySummary) return Promise.resolve(this.carrySummary);
    this._carryLoad ||= this.readCarryOver().finally(() => { this._carryLoad = null; });
    return this._carryLoad;
  }

  async readCarryOver() {
    this.carryLoading = true;
    try {
      this.carrySummary = await this.rpc("InstallerRpc.getCarryOver");
      if (!filesCarryable(this.carrySummary)) this.carry.files = false;
    } catch (error) {
      this.log.warn("installer.carry.summary", { code: error?.code || "CARRY_SUMMARY_FAILED" });
      this.carrySummary = { files: { folders: [], totalBytes: 0, fits: false }, settings: { groups: 0 }, wifi: { networks: 0, names: [] }, apps: [] };
      this.carry.files = false;
    } finally {
      this.carryLoading = false;
    }
    return this.carrySummary;
  }

  /** The profile the plan is made with: step 2's answers plus Review's "Comes with you" choices. */
  planProfile() {
    const profile = { ...this.profile };
    // "Keep me signed in": one switch for every install path; only a kept account can't take it.
    if (this.account?.signedIn && !signInCarryReason({ keep: this.isKeepChoice() })) profile.keepSignedIn = this.keepSignedIn !== false;
    // Keeping the files keeps the account on the drive, whose home stays closed: nothing is copied into it.
    if (this.isKeepChoice()) profile.carry = { files: false, settings: false };
    else if (!this.isPortableChoice()) profile.carry = { files: Boolean(this.carry.files && filesCarryable(this.carrySummary)), settings: Boolean(this.carry.settings) };
    // The person's choice, said every time; a kept drive stays as it is and a USB drive is never encrypted.
    if (!this.isKeepChoice() && !this.isPortableChoice()) profile.encrypt = this.encrypt === true;
    // The plan this one replaces, by id only: the daemon keeps that plan's recovery key when the
    // drive and the user are the same, so a key the person already saw stays right.
    if (this._lastPlanId) profile.previousPlan = this._lastPlanId;
    if (this.encryptedNeighbour()) profile.otherSystemShutDown = this.otherSystemShutDown === true;
    if (this.goneSystem()) profile.hibernatedSystemGone = this.hibernatedSystemGone === true;
    return profile;
  }

  /** Step 2's Continue, and a changed choice on Review: the daemon makes the plan (nothing is written) and Review shows it. */
  async createPlan() {
    const option = this.selectedOption();
    this.planNotice = "";
    this.assistantNotice = "";
    if (!option) return;
    // No time zone yet: Review shows "Not set" with Change and why Install is off; the daemon
    // would refuse the plan anyway (TIMEZONE_INVALID). The plan is made once one is chosen.
    if (!this.profile.timezone) {
      this.plan = null;
      this.view = "review";
      return this.render();
    }
    this.busy = true;
    this.plan = null;
    this.render();
    let refused = null;
    try {
      // Every plan carries profile.password: the daemon holds it with the plan and creates the
      // first person's account on the target with it (CreateErasePlan's validated_profile(require_password=True)).
      // Keeping the files of an encrypted drive carries profile.recoveryKey instead (design question Q4).
      const profile = this.planProfile();
      const wait = { timeoutMs: PLAN_WAIT_MS };
      if (option.kind === "erase") this.plan = await this.rpc("InstallerRpc.createErasePlan", { stableId: option.stableId, profile }, wait);
      else if (option.kind === "coexist") this.plan = await this.rpc("InstallerRpc.createCoexistPlan", { stableId: option.stableId, strategy: this.coexistStrategy, profile }, wait);
      else if (option.kind === "manual") this.plan = await this.rpc("InstallerRpc.createManualPlan", { stableId: option.stableId, choices: this.manual?.choices || {}, profile }, wait);
      else if (option.kind === "reinstall-keep" || option.kind === "reinstall-reset") {
        this.plan = await this.rpc("InstallerRpc.createReinstallPlan", { stableId: option.stableId, mode: option.kind === "reinstall-keep" ? "retain" : "reset", profile }, wait);
      } else if (option.kind === "portable") this.plan = await this.rpc("InstallerRpc.createPortablePlan", { profile }, wait);
      if (this.plan?.id) this._lastPlanId = this.plan.id;
      this._planRegion = regionOf(profile);
      // Held now, so the vault's ten minutes don't run out while the person reads Review.
      if (await this.holdRecoveryKey(this.plan)) this.noteRecoveryKey(this.plan);
      if (this._installerDisposed) return;
      this.view = "review";
    } catch (caught) {
      const error = caught?.code === "RPC_TIMEOUT" ? { code: "DRIVE_CHECK_TOO_SLOW" } : caught;
      // No plan to review: back to step 2, where the answers (and Back, the way to install) are.
      if (!this.plan && this.view === "review") this.view = "who";
      if (OTHER_SYSTEM_CODES.includes(error?.code)) refused = error;
      else await this.showError(installerErrorMessage(error), this.t("The installation can't go ahead yet"));
    } finally {
      this.busy = false;
      this.render();
    }
    if (refused && !this._installerDisposed) await this.otherSystemRefused(refused, option);
  }

  /** Another system has to be put right first; Check again asks the installer service anew. */
  async otherSystemRefused(error, option) {
    const again = await this.confirmDialog(installerErrorMessage(error, { disk: option.disk, note: this.status?.hibernationNote }), { title: this.t("The installation can't go ahead yet"),
      severity: "error", labels: { primary: this.t("Check again"), secondary: this.t("Close") }, originLabel: this.t("AppMageOS Installer"), humanOnly: true });
    if (again && !this._installerDisposed) await this.createPlan();
  }

  /** The network step's model, subscribed to the connectivity signal and Wi-Fi link events. */
  networkModel() {
    if (this.network || this._installerDisposed) return this.network;
    const originLabel = this.t("AppMageOS Installer");
    this.network = new InstallerNetwork({
      rpc: (method, params) => this.rpc(method, params),
      subscribeConnectivity: listener => this.onConnectivity(listener),
      socket: this.socket,
      onChange: () => this.onNetworkChanged(),
      ask: (kind, detail = {}) => {
        if (kind === "hidden-ssid") return this.promptDialog(this.t("Enter the name of the hidden network."), { title: this.t("Join hidden network"), placeholder: this.t("Network name"), labels: { primary: this.t("Next"), secondary: this.t("Cancel") }, originLabel });
        // The shared join (WifiJoin.js) gives the sentence and the dialog options, including the
        // validator that keeps the password dialog open until the join works.
        const message = detail.message || (kind === "hidden-password"
          ? this.t("Enter the password for {ssid}. Leave it empty for an open network.", { ssid: detail.ssid })
          : this.t("Enter the password for {ssid}.", { ssid: detail.ssid }));
        return this.promptDialog(message, { title: this.t("Join {ssid}", { ssid: detail.ssid }), labels: { primary: this.t("Join"), secondary: this.t("Cancel") }, placeholder: this.t("Password"), password: true, sensitive: true, ...(detail.options || {}), originLabel });
      },
    }).start();
    return this.network;
  }

  /** Every connectivity or Wi-Fi change: the network step and steps without typed input redraw;
   *  elsewhere only the strip and the Offline badge change, so forms keep what was typed. */
  onNetworkChanged() {
    if (this._installerDisposed || !this.network) return;
    this.online = this.network.online;
    // Back online: the location guess the server could not ask for while offline.
    if (this.online && !this.geo) this.askWhereThisIs();
    if (this.view === "network" || this.view === "how" || this.view === "review") return this.render();
    const badge = this.workspaceHost?.querySelector?.(".installer-top-actions");
    if (badge) badge.innerHTML = this.onlineBadgeHtml();
    this.updateNetworkLine();
  }

  /** The network row of the Language, region and time page. */
  renderNetworkLine() { return renderNetworkLine(this.network?.phase || "checking", { finding: this.findingTimezone() }); }

  updateNetworkLine() {
    if (this._installerDisposed) return;
    const line = this.workspaceHost?.querySelector?.(".installer-network-line[data-phase]");
    if (line) { line.outerHTML = this.renderNetworkLine(); this.attachNetworkLine(); }
  }

  attachNetworkLine() {
    this.workspaceHost?.querySelector?.("#installer-region-connect")?.addEventListener("click", () => this.goToNetworkStep("language"));
  }

  onlineBadgeHtml() {
    // The install steps' header is the logo and the steps; the Language, region and time page has its own network line.
    if (this.isInstallStep() || this.view === "language") return "";
    if (this.network?.phase === "sign-in") return `<span class="installer-offline-pill" title="${this.t("This network needs you to sign in before it can reach the internet.")}"><i class="bi bi-box-arrow-in-right"></i> ${this.t("Sign in to this network")}</span>`;
    return this.online ? "" : `<span class="installer-offline-pill" title="${this.t("No internet connection")}"><i class="bi bi-wifi-off"></i> ${this.t("Offline")}</span>`;
  }

  goToNetworkStep(nextView) {
    this.networkNextView = nextView;
    const network = this.networkModel();
    if (network) network.error = "";
    this.view = "network";
    this.render();
    return network?.refreshWifi();
  }

  async connectWifiNetwork(network, { hidden = false } = {}) {
    const model = this.networkModel();
    if (!model) return;
    const { result } = hidden ? await model.joinHidden() : await model.connect(network);
    // Joined from this step and the internet answers: on to the next step, as before.
    if (result === "connected" && this.view === "network" && this.networkNextView) {
      this.leaveNetworkStep();
    }
  }

  leaveNetworkStep() {
    if (this.networkNextView === "account") return this.accountOrChoice();
    this.view = this.networkNextView || "how";
    this.render();
  }

  /**
   * An encrypted drive opens by itself at startup; this computer's recovery key opens it
   * when the security chip can't (spec §8). "Show recovery key" on Review shows it (Hide closes it)
   * with the QR code, Print and "Save to a USB drive", never Copy; Install now shows it first when this
   * plan's key was not shown yet. Administrators can see it again in Settings › Security.
   * While trying AppMageOS the home is in memory, so the key is not offered as a file
   * there; it is shown as a QR code to scan with a phone, copied or printed instead.
   */
  async holdRecoveryKey(plan) {
    const revealId = plan?.recoveryKey?.revealId;
    if (!revealId) return false;
    if (heldRecoveryKeys.has(revealId)) return true;
    const taken = await this.rpc("RecoveryKeyRpc.take", { revealId }).catch(() => null);
    if (!taken?.recoveryKey) return false;
    // One plan at a time: a new plan's key replaces an older one's.
    heldRecoveryKeys.clear();
    heldRecoveryKeys.set(revealId, taken.recoveryKey);
    return true;
  }

  /**
   * "Your recovery key changed" is for someone who saw (or saved) an earlier key; it stays until they look at the new
   * one. The keys themselves are compared. A window opened again knows no earlier key, but the daemon does
   * (recoveryKeyChanged): the person may have saved that one before they closed the installer.
   */
  noteRecoveryKey(plan) {
    this.keyChangedNotice = seenRecoveryKey ? heldKey(plan) !== seenRecoveryKey
      : this.keyChangedNotice || (plan.recoveryKeyChanged === true && !this._keyMade);
    this._keyMade = true;
  }

  /** Whether the person has looked at exactly the key this plan would lock the drive with. */
  async recoveryKeySeen(plan) { return await this.holdRecoveryKey(plan) && heldKey(plan) === seenRecoveryKey; }

  async showRecoveryKey(plan) {
    if (!await this.holdRecoveryKey(plan)) return this.recoveryKeyUnreadable();
    const computer = this.profile?.computerName || "";
    const key = heldKey(plan);
    try {
      // One rule for this computer's recovery key everywhere: never to the clipboard (no Copy).
      await openRecoveryKeyReveal({ humanOnly: true, confirm: false, copy: false,
        key, t: (k, r) => this.t(k, r), rpc: (m, p) => this.rpc(m, p),
        title: this.t("This computer's recovery key"),
        intro: this.t("If this computer can't unlock its drive at startup (for example after a repair), type this key. Keep a copy away from this computer: save it to a USB drive, scan the QR code with your phone, or print it. Administrators can see it again in Settings › Security."),
        kitHeading: this.t("AppMageOS recovery key"),
        kitLines: [this.t("Computer: {name}", { name: computer }), this.t("Type it when this computer asks for its recovery key at startup.")],
        fileName: "appmage-recovery-key.txt",
        // The live home is memory: a file saved there is gone after the restart (spec §5).
        inMemory: true,
        qr: true,
        // Installerd writes the key it holds with the plan onto a USB drive (never the
        // live stick or the target); only the drive and the file's translated lines go to it.
        drives: this.recoveryKeyDrives(plan),
        doneLabel: this.t("Hide"),
      });
      // Seen (and so possibly saved to a USB drive or printed) only once the screen was really there.
      seenRecoveryKey = key;
      if (this.keyChangedNotice) { this.keyChangedNotice = false; this.render(); }
    } catch (error) {
      // Fixed text only: an error here never carries the key, but nothing of it is logged either way.
      this.log.warn("installer.recovery-key.show", { code: error?.code || "RECOVERY_KEY_SCREEN_FAILED" });
      await this.showError(this.t("The recovery key could not be shown. Try again."), this.t("This computer's recovery key"));
    }
  }

  /** A plan whose key can't be read is not installed with. A new plan of the same drive brings the key again. */
  async recoveryKeyUnreadable() {
    const again = this.t("Check again");
    const message = this.t("This computer's recovery key could not be read, so nothing has been installed. Select {action} to check the drive again, then look at the key before you install. If this happens again, restart this computer.", { action: again });
    if (await this.confirmDialog(message, { title: this.t("This computer's recovery key"), labels: { primary: again, secondary: this.t("Cancel") },
      originLabel: this.t("AppMageOS Installer"), humanOnly: true })) await this.createPlan();
  }

  /** The reveal screen's "Save to a USB drive": the drives installerd offers and the save itself. */
  recoveryKeyDrives(plan) {
    const planId = plan?.id;
    if (!planId) return null;
    const lines = {
      before: [this.t("AppMageOS recovery key"),
        this.t("Computer: {name}", { name: this.profile?.computerName || "" }),
        this.t("Saved on {date}", { date: new Date().toISOString().slice(0, 10) })],
      after: [this.t("Type it when this computer asks for its recovery key at startup."),
        this.t("Keep this file away from the computer, and delete it if you make a new recovery key.")],
    };
    return {
      list: async () => (await this.rpc("InstallerRpc.listRecoveryKeyDrives", { planId })) || [],
      save: async (device) => {
        try {
          const saved = await this.rpc("InstallerRpc.saveRecoveryKey", { planId, device, lines });
          return saved?.saved ? { ok: true, drive: saved.drive, fileName: saved.fileName, released: saved.released } : { error: installerErrorSentence("KEY_DRIVE_UNWRITABLE") };
        } catch (error) {
          this.log.warn("installer.recovery-key.drive", { code: error?.code || "KEY_DRIVE_UNWRITABLE" });
          return { error: installerErrorMessage(error) };
        }
      },
    };
  }

  // "Keep using this USB drive": save the session to the drive and show completion only after
  // the daemon confirms it. The plan was made on step 3.
  async startPortableSetup() {
    if (!this.plan) return;
    this.busy = true;
    this.render();
    let lost = null;
    let expired = false;
    try {
      const started = await this.rpc("InstallerRpc.executePortablePlan", { planId: this.plan.id });
      if (this._installerDisposed) return;
      // The daemon runs portable setup on a background thread and
      // answers {started: true} at once (appmage-installerd ExecutePlan,
      // persist-live-media): poll its real progress like executePlanNow,
      // and show completion only once the daemon confirms the final step.
      const result = started?.started ? await this.pollPortableExecution() : started;
      if (this._installerDisposed) return;
      this.portableComplete = true;
      this.installComplete = true;
      this.rebootRequired = Boolean(result?.rebootRequired);
      await this.loadOpenWindows();
    } catch (error) {
      if (error?.code === "INSTALLER_LOST") lost = error;
      else if (error?.code === "PLAN_EXPIRED") expired = true;
      else await this.showError(portableErrorMessage(error), this.t("This USB drive wasn't set up"));
    } finally {
      this.busy = false;
      if (lost) this.status = null;
      this.render();
    }
    if (lost) await this.recheckLostExecution(lost, this.t("This USB drive wasn't set up"));
    if (expired) await this.renewPlan();
  }

  /**
   * Install now's one confirmation (Review has no acknowledgement checkbox):
   * which drive, exactly what happens to it, and the button that does it. Erasing (a whole drive
   * or an earlier AppMageOS's data) is the danger kind; every kind opens with Cancel focused.
   * The daemon still checks everything again when it runs the plan.
   */
  installConfirmation(option = this.selectedOption()) {
    const confirmation = this.installConfirmationFor(option);
    // Encrypting: pressing the button is also "I have the recovery key".
    if (confirmation && this.plan?.encryption?.enabled && this.plan?.recoveryKey?.revealId) {
      confirmation.items = [...(confirmation.items || []), this.t("The drive will be encrypted. If it ever doesn't unlock at startup, only the recovery key you saved opens it.")];
    }
    return confirmation;
  }

  installConfirmationFor(option) {
    if (!option || !this.plan) return null;
    const systems = (option.disk?.detectedOperatingSystems || []).map(os => os.name).join(", ");
    const drive = option.disk ? driveName({ ...option.disk, size: this.plan.target?.size ?? option.disk.size }) : this.portableDriveName();
    const changes = this.plan.changes || [];
    const size = type => changes.find(change => change.type === type)?.sizeBytes;
    const shrink = changes.find(change => change.action === "shrink");
    // Friendly but clear (2026-12-16): the title is the question being decided, the
    // message says in one or two short sentences what happens, the items are only concrete
    // consequences, and the button says what it does.
    switch (option.kind) {
      case "erase": return { destructive: true, primary: this.t("Erase and install"),
        title: this.t("Erase this drive and install AppMageOS?"),
        message: this.t("Everything on {drive} will be erased, and AppMageOS installed in its place. This can't be undone.", { drive }),
        items: [...(option.disk.eraseWarnings || []).map(eraseWarningText).filter(Boolean),
          ...((option.disk.detectedOperatingSystems || []).length ? [this.t("Everything on this drive is deleted, including {system}.", { system: systems })] : [])] };
      case "coexist": return { destructive: false, primary: this.t("Install"),
        title: this.t("Install AppMageOS next to {systems}?", { systems }),
        message: this.t("AppMageOS will be installed on {drive}, next to {systems}. {systems} and its files stay.", { systems, drive }),
        items: [
          // Named by the system it belongs to, never by its device path.
          ...(shrink ? [this.t("{system} gets less space: from about {from} to {to}. Back up anything important first.", { system: systems, from: gb(shrink.fromBytesApprox), to: gb(shrink.toBytes) })] : []),
          ...(size("root") ? [this.t("Make a {size} space for the AppMageOS system", { size: gb(size("root")) })] : []),
          ...(size("var") ? [this.t("Make a {size} space for your files and apps", { size: gb(size("var")) })] : []),
          this.t("Add AppMageOS to the start-up menu. {system} stays there too.", { system: systems }),
        ] };
      case "manual": {
        const { erased, notices } = manualLists(this.plan);
        return { destructive: erased.length > 0, primary: eraseButtonText(this.plan),
          title: erased.length ? this.t("Erase these partitions and install AppMageOS?") : this.t("Install AppMageOS on {drive}?", { drive }),
          message: erased.length ? this.t("On {drive}, only the partitions listed here are erased. This can't be undone. Every other partition stays as it is.", { drive })
            : this.t("Nothing on {drive} is erased. AppMageOS uses its free space.", { drive }),
          items: [...erased, ...notices] };
      }
      case "reinstall-keep": return { destructive: false, primary: this.t("Reinstall"),
        title: this.t("Reinstall AppMageOS and keep your files?"),
        message: this.t("The AppMageOS system on {drive} will be replaced with a fresh copy. Your files, apps and settings stay.", { drive }),
        items: this.plan.keepsAccount ? [this.t("Keep your account and its password")] : [] };
      case "reinstall-reset": return { destructive: true, primary: this.t("Erase and reinstall"),
        title: this.t("Erase the earlier AppMageOS and reinstall?"),
        message: this.t("The AppMageOS installation on {drive} will be erased and replaced with a fresh copy. This can't be undone.", { drive }),
        items: [this.t("All files, settings and installed apps of the previous installation will be permanently erased.")] };
      case "portable": return { destructive: false, primary: this.t("Set up this USB drive"),
        title: this.t("Keep AppMageOS on this USB drive?"),
        message: drive ? this.t("{drive} will keep your files and settings, so you can take AppMageOS with you.", { drive })
          : this.t("This USB drive will keep your files and settings, so you can take AppMageOS with you."),
        items: [
          this.t("You get your own account, and the trial account is turned off."),
          this.t("Your files are kept in the drive's free space. A USB drive is not encrypted."),
          this.t("Nothing else on this drive or on this computer's own drives is changed."),
        ] };
      default: return null;
    }
  }

  /** The USB drive AppMageOS runs from, by name, when the drive list has it (the portable plan names its device). */
  portableDriveName() {
    const device = String(this.plan?.media?.device || "");
    const disk = device && (this.disks || []).find(d => d.path && (device === d.path || device.startsWith(d.path)));
    return disk ? driveName(disk) : "";
  }

  /** The daemon keeps a plan for ten minutes (expiresAt, seconds): the drive may have changed since. */
  planExpired() { return Number.isFinite(this.plan?.expiresAt) && this.plan.expiresAt <= Math.floor(Date.now() / 1000); }

  /**
   * Review stayed open longer than its plan lasts. Nothing was written and nobody did anything
   * wrong, so this is no error: check the drive again, show the new Review and say why. The
   * person presses Install now again, because what they confirm may have changed. The recovery
   * key stays the same (previousPlan).
   */
  async renewPlan() {
    await this.createPlan();
    if (this._installerDisposed || !this.plan) return;
    this.planNotice = this.t("This page was open for a while, so your drive was checked again. Nothing has been installed yet. Look through it, then select {action}.",
      { action: this.selectedOption()?.kind === "portable" ? this.t("Set up this USB drive") : this.t("Install now") });
    this.render();
  }

  /** Review's Install now (or Set up this USB drive): the one confirmation, then the install. */
  async installNow() {
    const option = this.selectedOption();
    // Trying again after an installation that didn't finish: a plan runs once, so the drive is checked and planned anew.
    if (this.plan?.id && this.plan.id === this._usedPlanId) {
      await this.createPlan();
      if (this._installerDisposed || !this.plan) return;
    }
    if (this.planExpired()) return this.renewPlan();
    // Encrypting: the recovery key is seen before anything is installed (replacing
    // 2026-12-16's "never a gate on Install now"): on the 0.3.0 test laptop the drive asked for a key nobody had kept.
    // It must be the very key of this plan, and one that can't be read is not installed with. A kept drive keeps the key
    // the person typed.
    if (this.plan?.encryption?.enabled && option?.kind !== "reinstall-keep" && !await this.recoveryKeySeen(this.plan)) {
      await this.showRecoveryKey(this.plan);
      if (!await this.recoveryKeySeen(this.plan)) return;
    }
    const confirmation = this.installConfirmation(option);
    if (!confirmation) return;
    // Only the plan the person read and confirmed runs: one that changed behind the question is shown first.
    const confirmed = this.plan.id;
    this._confirming = true;
    try { if (!await this.confirmInstall(confirmation)) return; } finally { this._confirming = false; }
    if (this._installerDisposed || this.plan?.id !== confirmed) return this.render();
    if (this.planExpired()) return this.renewPlan();
    if (option.kind === "portable") return this.startPortableSetup();
    return this.executePlanNow(confirmed);
  }

  /** The confirmation dialog: Cancel focused, the danger style only when something is erased. */
  async confirmInstall({ destructive, primary, title, message, items }) {
    const options = { title, labels: { primary, secondary: this.t("Cancel") }, items,
      originLabel: this.t("AppMageOS Installer"), focusCancel: true, humanOnly: true };
    return destructive ? this.destructiveDialog(message, options) : this.confirmDialog(message, options);
  }

  async executePlanNow(planId) {
    this.busy = true;
    this._usedPlanId = planId;
    this.showcaseIndex = 0;
    this.installProgress = null;
    // Rotates alongside the real progress bar below (not instead of
    // it) -- gives something to look at during any gap between step
    // transitions, never used as a substitute for real progress.
    this.showcaseTimer = setInterval(() => {
      this.showcaseIndex = (this.showcaseIndex + 1) % FEATURE_SHOWCASE.length;
      this.render();
    }, 4000);
    this.render();
    let lost = null;
    let expired = false;
    try {
      const started = await this.rpc("InstallerRpc.executePlan", { planId });
      if (this._installerDisposed) return;
      // Every disk install runs on a background thread server-side and
      // returns {started: true} at once, so this polls its real progress.
      const result = started?.started ? await this.pollExecutionProgress() : started;
      if (this._installerDisposed) return;
      this.installComplete = true;
      this.rebootRequired = Boolean(result.rebootRequired);
      await this.loadOpenWindows();
    } catch (error) {
      if (error?.code === "INSTALLER_LOST") lost = error;
      else if (error?.code === "PLAN_EXPIRED") expired = true;
      else await this.showError(installerErrorMessage(error), this.t("The installation didn't finish"));
    } finally {
      clearInterval(this.showcaseTimer);
      this.showcaseTimer = null;
      this.busy = false;
      this.installProgress = null;
      if (lost) this.status = null;
      this.render();
    }
    if (lost) await this.recheckLostExecution(lost, this.t("The installation didn't finish"));
    if (expired) await this.renewPlan();
  }

  /**
   * The installation the system installer service is running now, or null when it says none is.
   * No answer is not "none": until the service answers, the window says it is checking and shows
   * no setup page. It asks every second, then (the deadline) says so, offers Check again and
   * asks every CHECK_SLOW_MS.
   */
  async runningExecution({ intervalMs = 1000, deadlineMs = CHECK_DEADLINE_MS } = {}) {
    const started = Date.now();
    try {
      for (;;) {
        try {
          const progress = await this.rpc("InstallerRpc.getExecutionProgress");
          if (progress) {
            this.lastExecution = progress;
            return progress.running && !progress.complete ? progress : null;
          }
        } catch (error) {
          if (!this.checkingInstall) this.log.warn("installer.execution.check-failed", { code: error?.code || null });
        }
        if (this._installerDisposed) return null;
        const late = Date.now() - started >= deadlineMs;
        const state = late ? "late" : "checking";
        if (this.checkingInstall !== state) { this.checkingInstall = state; this.render(); }
        await new Promise(resolve => {
          this._checkAgain = resolve;
          setTimeout(resolve, late ? CHECK_SLOW_MS : intervalMs);
        });
        if (this._installerDisposed) return null;
      }
    } finally {
      this.checkingInstall = null;
      this._checkAgain = null;
    }
  }

  /**
   * Contact was lost during an installation, which may still be running. Find out before saying
   * anything or showing a setup page: go back to its progress, show that it finished, or report it.
   */
  async recheckLostExecution(error, title) {
    this.status = null;
    this.plan = null;
    this.lastExecution = null;
    await this.refresh();
    if (this._installerDisposed) return;
    if (this.resumedExecution) return this.resumeRunningExecution();
    if (this.lastExecution?.complete && this.lastExecution.success) {
      this.installComplete = true;
      this.rebootRequired = Boolean(this.lastExecution.result?.rebootRequired ?? true);
      await this.loadOpenWindows();
      return this.render();
    }
    await this.showError(installerErrorMessage(error), title);
  }

  // The installer window can be closed while the system installer service
  // keeps writing to disk. When it is opened again during that time, go
  // straight back to the live progress screen instead of the first screen.
  // The service also refuses a second ExecutePlan while one runs.
  async resumeRunningExecution() {
    if (!this.status?.available || this.busy) return;
    const progress = this.resumedExecution ? this.installProgress : await this.runningExecution();
    if (this._installerDisposed || !progress) return;
    this.busy = true;
    this.resumedExecution = true;
    this.installProgress = progress;
    this.showcaseIndex = 0;
    this.showcaseTimer = setInterval(() => {
      this.showcaseIndex = (this.showcaseIndex + 1) % FEATURE_SHOWCASE.length;
      this.render();
    }, 4000);
    this.render();
    let lost = null;
    try {
      const result = await this.pollExecutionProgress();
      if (this._installerDisposed) return;
      this.installComplete = true;
      this.rebootRequired = Boolean(result.rebootRequired);
      await this.loadOpenWindows();
    } catch (error) {
      if (error?.code === "INSTALLER_LOST") lost = error;
      else if (error?.code !== "CONTRACT_CLOSED") await this.showError(installerErrorMessage(error), this.t("The installation didn't finish"));
    } finally {
      clearInterval(this.showcaseTimer);
      this.showcaseTimer = null;
      this.busy = false;
      this.resumedExecution = false;
      this.installProgress = null;
      if (lost) this.status = null;
      this.render();
    }
    if (lost) await this.recheckLostExecution(lost, this.t("The installation didn't finish"));
    // The drives weren't read while the installation ran.
    else if (!this.installComplete && !this._installerDisposed && !this.disks.length) await this.refresh();
  }

  // Portable setup's live progress screen: the same progress view and
  // feature showcase as a disk install, shown while the daemon's
  // background thread saves the session to the USB drive.
  async pollPortableExecution() {
    this.portableExecution = true;
    this.installProgress = null;
    this.showcaseIndex = 0;
    this.showcaseTimer = setInterval(() => {
      this.showcaseIndex = (this.showcaseIndex + 1) % FEATURE_SHOWCASE.length;
      this.render();
    }, 4000);
    this.render();
    try {
      return await this.pollExecutionProgress();
    } finally {
      clearInterval(this.showcaseTimer);
      this.showcaseTimer = null;
      this.portableExecution = false;
      this.installProgress = null;
    }
  }

  // Polls InstallerRpc.getExecutionProgress until the background
  // install thread reports completion, updating this.installProgress
  // (real step index/label/percent, not simulated) as it goes.
  //
  // A poll that fails outright (RPC/D-Bus error, not a normal response)
  // is success ONLY when the last progress seen was the daemon's final
  // working step: a successful install writes its durable "complete"
  // record and then disables and stops the installer service as its own
  // last action, so the connection can legitimately drop right there.
  // Anywhere earlier a lost poll is retried a few times and then reported
  // as lost contact, never as a finished install (first-run
  // spec §1 Installer and §4 "Never claim success early"). A reply that
  // says nothing is running and nothing completed (the service restarted
  // mid-install) counts as a lost poll too.
  async pollExecutionProgress({ intervalMs = 800, maxLostPolls = 5 } = {}) {
    let lastProgress = this.installProgress;
    let lostPolls = 0;
    const closed = () => Object.assign(new Error("Installer view closed; backend execution is unaffected"), { code: "CONTRACT_CLOSED" });
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      if (this._installerDisposed) throw closed();
      let progress = null;
      try {
        progress = await this.rpc("InstallerRpc.getExecutionProgress");
      } catch {
        progress = null;
      }
      if (this._installerDisposed) throw closed();
      if (progress?.complete) {
        this.installProgress = progress;
        this.render();
        if (!progress.success) this.log.warn("installer.execution.failed", { error: String(progress.error || "") });
        // The daemon reports a stable code; anything else is only logged.
        const code = /^[A-Z][A-Z0-9_]{2,63}$/.test(String(progress.error || "")) ? progress.error : "INSTALL_FAILED";
        // A partly set-up account on a kept drive: the next password only has to open it,
        // so the new-password minimum no longer applies here. The daemon still requires it
        // for any account it creates (provision_first_person).
        if (!progress.success && code === "ACCOUNT_PASSWORD_MISMATCH") this.verifyExistingPassword = true;
        if (!progress.success) throw Object.assign(new Error(installerErrorSentence(code)), { code });
        return progress.result || { rebootRequired: true };
      }
      if (!progress || progress.running === false) {
        if (isFinalExecutionStep(lastProgress)) return { rebootRequired: true };
        lostPolls += 1;
        if (lostPolls >= maxLostPolls) {
          throw Object.assign(new Error(this.t("Lost contact with the installer before it finished. The installation may not be complete. Restart the computer and try again.")), { code: "INSTALLER_LOST" });
        }
        continue;
      }
      lostPolls = 0;
      lastProgress = progress;
      this.installProgress = progress;
      this.render();
    }
  }

  // True exactly when renderInstallProgress() is what's on screen, so the
  // surrounding <main> can switch to a full-bleed layout only then.
  isShowingInstallProgress() {
    return this.busy && (this.resumedExecution || this.portableExecution || (this.view === "review" && Boolean(this.plan) && Boolean(this.showcaseTimer)));
  }

  /** The window is closing: while the install runs, the server says it goes on (one notification). */
  noteWindowClosed() {
    if (!this.installRunningHere()) return null;
    return this.rpc("InstallerRpc.windowClosed").catch(error => this.log.debug?.("installer.window-closed", { code: error?.code }));
  }

  installRunningHere() {
    return Boolean(this.busy && !this.installComplete && (this.resumedExecution || this.portableExecution || this.showcaseTimer));
  }

  /** The Done screen: the windows that close when the computer restarts (DesktopWindowRpc). */
  async loadOpenWindows() {
    try {
      const windows = await this.rpc("DesktopWindowRpc.listWindows");
      this.openWindows = (Array.isArray(windows) ? windows : [])
        .filter(win => win && win.appId !== "org.appmage.Installer" && win.nativeAppId !== "org.appmage.Installer")
        .map(win => String(win.title || win.appName || win.name || win.appId || "").trim().slice(0, 80))
        .filter(Boolean).slice(0, 12);
    } catch (error) {
      this.log.debug?.("installer.done.windows", { code: error?.code });
      this.openWindows = [];
    }
  }

  // Nothing unmounts or powers off the USB stick -- the live system runs from it until
  // the restart, and the installed disk is first in the boot order either way. The person is
  // told to remove it once the screen goes dark. Portable setup keeps using the stick.
  renderCompleteOverlay() {
    const removalNotice = this.portableComplete ? ""
      : `<p class="installer-complete-removal"><i class="bi bi-usb-drive-fill"></i> ${this.t("Click Restart now. Remove the USB stick once the screen goes dark.")}</p>`;
    const windows = this.openWindows?.length ? `<div class="installer-complete-windows" data-testid="installer-open-windows">
        <strong>${this.t("These will close")}</strong>
        <p>${this.t("Save your work in these windows before you restart.")}</p>
        <ul>${this.openWindows.map(title => `<li>${this.escape(title)}</li>`).join("")}</ul>
      </div>` : "";
    return `<div class="installer-overlay" role="dialog" aria-modal="true" aria-labelledby="installer-complete-title">
      <div class="installer-overlay-card">
        <div class="installer-overlay-icon"><i class="bi bi-check-circle-fill"></i></div>
        <h2 id="installer-complete-title">${this.t("Installation complete")}</h2>
        <p>${this.rebootRequired ? this.t("Restart to finish setting up your new AppMageOS system.") : this.t("Your new AppMageOS system is ready.")}</p>
        ${windows}
        ${removalNotice}
        <div class="installer-complete-actions"><button class="installer-button primary" data-installer-power="reboot" autofocus><i class="bi bi-arrow-clockwise"></i> ${this.t("Restart now")}</button></div>
      </div>
    </div>`;
  }

  render() {
    if (this._installerDisposed) return;
    if (!this.workspaceHost) return this.createShell();
    this.releaseCommandBindings(this.workspaceHost);
    for (const notify of this._installerObservers) notify();
    const status = this.status;
    const unavailable = status && !status.available;
    const progress = this.isShowingInstallProgress() || this.resumedExecution || this.portableExecution;
    const step = Boolean(status?.available && this.isInstallStep() && !progress);
    const notice = this.notice || (this.view === "who" && !progress ? this.assistantNotice : "") || (this.view === "review" && !progress ? this.planNotice : "");
    // The entrance animation plays when the screen changes, not on every redraw (progress polls,
    // network and account updates redraw the same screen many times).
    const screen = progress ? "progress" : `${this.view}:${Boolean(status)}`;
    const entering = this._renderedScreen !== screen;
    this._renderedScreen = screen;
    const kind = progress ? "progress" : step ? "step" : "intro";
    this.syncWindowTitle();
    // Keyboard use (installerKeyboard.js): the focused control survives this redraw.
    const focus = captureFocus(this.workspaceHost);
    // One title per screen: the step's own heading in the page. The h1 names the screen for
    // assistive technology; on the install steps the stepper beside it shows where you are.
    // The logo has one place on every screen: the start of this header.
    this.workspaceHost.innerHTML = `
      <div class="installer-page installer-page--${kind}${!progress && this.isFirstRunPage() && status?.available ? " installer-page--first-run" : ""}${!progress && this.view === "language" && status?.available ? " installer-page--region" : ""}">
        <header class="installer-topbar">
          <div class="installer-brand" aria-label="${this.t("AppMageOS Installer")}">
            <img class="installer-logo" src="/public/logo.png" alt="AppMageOS">
          </div>
          <div class="installer-context" aria-live="polite"><h1>${this.escape(this.stepTitle())}</h1>${step ? this.renderSteps() : ""}</div>
          <div class="installer-top-actions">${this.onlineBadgeHtml()}</div>
        </header>
        <main class="installer-main ${progress ? "installer-main--fullbleed" : step ? "installer-main--step" : "installer-main--intro"}">
          <div class="installer-column ${entering && !progress ? "installer-enter" : ""}">
          ${notice && !this.installComplete ? `<div class="installer-notice" role="status" data-testid="installer-notice"><i class="bi bi-check-circle-fill"></i><span>${this.escape(notice)}</span></div>` : ""}
          ${this.checkingInstall ? this.renderCheckingInstall() : this.busy && !status ? `<div class="installer-loading"><span class="spinner-border"></span> ${this.t("Inspecting this system…")}</div>` : ""}
          ${unavailable ? `<div class="installer-notice"><i class="bi bi-shield-lock-fill"></i><div><strong>${this.t("Installer disabled")}</strong><p>${this.escape(installerErrorSentence(status.reason === "machine-policy" ? "MACHINE_POLICY" : "INSTALLED_SYSTEM"))}</p></div></div>` : ""}
          ${!status && !this.busy && !this.checkingInstall ? this.renderNotStarted() : ""}
          ${status?.available ? this.renderAvailable() : ""}
          </div>
        </main>
        ${status?.available ? this.renderNavigation() : ""}
      </div>
      ${this.installComplete ? this.renderCompleteOverlay() : ""}`;
    this.attachEvents();
    // A new screen focuses its heading; the same screen gets its focused control back.
    afterInstallerRender(this.workspaceHost, { entering, focus });
    return this.container;
  }

  /**
   * "Comes with you" opened: the page scrolls as a whole (the footer stays), and the opened choices
   * are brought into view, smoothly unless the person asked for reduced motion (* a scroll box of its own inside the row was confusing).
   */
  revealCarryPanel() {
    const panel = this.workspaceHost?.querySelector?.("#installer-carry-panel");
    if (typeof panel?.scrollIntoView !== "function") return;
    const reduce = Boolean(globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    panel.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }

  attachEvents() {
    const host = this.workspaceHost;
    const on = (selector, event, handler) => host.querySelector(selector)?.addEventListener(event, handler);
    on("#installer-check-again", "click", () => this._checkAgain?.());
    on("#installer-refresh", "click", () => this.refresh().then(() => this.resumeRunningExecution()));
    if (this.view === "how") {
      attachInstallOptionEvents(host, id => this.chooseOption(id), () => this.refresh());
      const option = this.selectedOption();
      if (option?.kind === "coexist" && this.coexistStrategy) attachStrategyEvents(host, option.disk, this.coexistStrategy, () => this.render());
      attachShutDownConfirm(host, checked => { this.otherSystemShutDown = checked; this.plan = null; this.render(); });
      attachGoneConfirm(host, checked => { this.hibernatedSystemGone = checked; this.plan = null; this.render(); });
      if (option?.kind === "manual") attachManualEvents(host, (id, choice) => this.choosePartition(id, choice));
    }
    if (this.view === "review") attachComesWithYouEvents(host, { onToggle: () => { this.carryOpen = !this.carryOpen; this.render(); if (this.carryOpen) this.revealCarryPanel(); }, onChange: (name, checked) => this.changeCarry(name, checked) });
    on("#installer-recovery-key", "click", () => this.showRecoveryKey(this.plan));
    if (this.view === "review") attachEncryptionEvents(host, checked => this.changeEncryption(checked));
    on("#installer-install-now", "click", () => this.installNow());
    on("#installer-how-continue", "click", () => { this.view = "who"; this.render(); });
    // Review's Change: the Language, region and time page, then back to Review.
    host.querySelectorAll("[data-installer-change]").forEach(button => button.addEventListener("click", () => this.openRegionPage()));
    host.querySelectorAll("[data-password-toggle]").forEach(button => {
      button.addEventListener("click", () => {
        const input = host.querySelector(`#${button.dataset.passwordToggle}`);
        if (!input) return;
        const showing = input.type === "text";
        input.type = showing ? "password" : "text";
        button.querySelector("i").className = showing ? "bi bi-eye" : "bi bi-eye-slash";
        button.setAttribute("aria-label", showing ? this.t("Show password") : this.t("Hide password"));
      });
    });
    on("#installer-network-continue", "click", () => this.leaveNetworkStep());
    host.querySelectorAll("[data-installer-view]").forEach(button => {
      button.addEventListener("click", () => {
        const leaving = this.view;
        this.view = button.dataset.installerView;
        // Back from the page opened by Review's Change: the time zone and formats chosen there
        // already apply, so Review shows them (with a new plan when they changed).
        if (leaving === "language" && this.returnView) { this.returnView = null; if (this.view === "review") return this.backToReview(); }
        if (this.view === "how") this.loadLiveState();
        this.render();
      });
    });
    if (this.view === "network" && this.network) {
      attachNetworkStepEvents(host, this.network, {
        onConnect: network => this.connectWifiNetwork(network),
        onJoinHidden: () => this.connectWifiNetwork(null, { hidden: true }),
        onRescan: () => this.network.rescan(),
        onSignIn: () => this.network.openSignIn()
      });
    }
    this.attachProfileEvents();
    on("#installer-language-select", "change", event => {
      // Live preview: the installer's own UI switches to the chosen language at once.
      const code = String(event.currentTarget.value).split(".")[0].split("_")[0];
      this.appClient?.tx?.setLanguage?.(code).catch?.(() => {});
      // "AppMageOS uses these now": the live session takes the language as soon as it is picked.
      this.profile.language = String(event.currentTarget.value || this.profile.language);
      this.applyLanguageAndKeyboard();
      // The keyboards' names in the new language (xkeyboard-config's translations).
      this.loadKeyboards().then(changed => { if (changed && this.view === "language") this.refreshKeyboardField(); });
    });
    this.attachKeyboardEvents();
    on("#installer-language-form", "submit", event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      this.profile.language = String(form.get("language") || "en_US.UTF-8");
      this.profile.keyboard = String(form.get("keyboard") || "us");
      this.profile.keyboardVariant = String(form.get("keyboardVariant") || "");
      this.applyLanguageAndKeyboard();
      suggestInstallerTimezone(this);
      rememberRegionConfirmed();
      if (this.firstRun && !this.returnView) return this.afterFirstLanguage();
      this.view = this.returnView || "how"; this.returnView = null;
      if (this.view === "review") return this.backToReview();
      this.render();
    });
    if (this.view === "language") {
      this.attachRegionPicker("timezone");
      this.attachRegionPicker("formats");
      this.attachNetworkLine();
      // Enter in a picker's search chooses the place there; it never submits the page. Only the
      // search: Enter on the field's own button still opens the picker (keyboard use, 2026-12-16).
      on("#installer-language-form", "keydown", event => { if (event.key === "Enter" && event.target?.closest?.(".os-tz") && event.target?.tagName === "INPUT") event.preventDefault(); });
      this.floatRegionLists();
    }
    on("#installer-account-signin", "click", () => this.signInToAccount());
    on("#installer-account-continue", "click", () => this.skipAccount());
    const tryButton = host.querySelector("#installer-choose-try");
    if (tryButton) this.bindCommand(tryButton, { commandId: "installer.first-run.try" });
    const installButton = host.querySelector("#installer-choose-install");
    if (installButton) this.bindCommand(installButton, { commandId: "installer.first-run.install" });
    host.querySelectorAll("[data-installer-power]").forEach(button => button.addEventListener("click", () => this.requestPower(button.dataset.installerPower)));
  }

  /** The time zone or formats row of the Language, region and time page: a choice applies to the
   *  profile at once (formats also to the live session); unchosen formats follow a picked zone. */
  attachRegionPicker(name) {
    const row = this.workspaceHost?.querySelector?.(`[data-installer-region="${name}"]`);
    if (!row) return;
    if (name === "timezone") {
      attachTimezonePickerEvents(row, value => {
        this.profile.timezone = value;
        this.timezoneChosen = true; this.timezoneSuggested = false;
        row.querySelector(".installer-suggested")?.remove();
        // Unchosen formats follow the zone now, and are "Suggested" from here on. Both reach the
        // live system at once (the clock, the Assistant), as Settings › Date & Time does.
        suggestInstallerFormats(this);
        this.refreshRegionPickers({ only: "formats" });
        this.applyTimezone();
        if (!this.formatsChosen) this.applyFormats();
      }, { rpc: (method, params) => this.rpc(method, params), suggestion: this.timezoneHint || "" });
    } else {
      attachInstallerFormatsEvents(row, value => {
        this.profile.formats = value;
        this.formatsChosen = true; this.formatsFallback = "";
        row.querySelector(".installer-suggested")?.remove();
        this.applyFormats();
      }, this);
    }
  }

  /** The pickers' open lists float over the page (placeRegionList): placed whenever one opens,
   *  fills, or the page scrolls or the window changes size. */
  floatRegionLists() {
    const form = this.workspaceHost?.querySelector?.("#installer-language-form");
    if (!form) return;
    const place = () => placeRegionList(this.workspaceHost);
    this._regionListObserver?.disconnect();
    if (typeof MutationObserver === "function") {
      this._regionListObserver = new MutationObserver(place);
      this._regionListObserver.observe(form, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
    }
    form.addEventListener("input", place);
    this.workspaceHost.querySelector(".installer-main")?.addEventListener("scroll", place, { passive: true });
    if (!this._onRegionResize) {
      this._onRegionResize = () => placeRegionList(this.workspaceHost);
      window.addEventListener?.("resize", this._onRegionResize);
    }
  }

  /** Review's Change: the Language, region and time page; its Done returns to Review. */
  openRegionPage() {
    this.returnView = this.view;
    this.view = "language";
    this.render();
  }

  /** Back on Review from the Language, region and time page. The plan holds the profile it was
   *  made with, so changed settings make a new plan (as going back to step 3 and on does). */
  backToReview() {
    this.view = "review";
    if (!this.busy && this.profile.timezone && (!this.plan || !sameRegion(this._planRegion, regionOf(this.profile)))) return this.createPlan();
    return this.render();
  }

  attachProfileEvents() {
    const form = this.workspaceHost.querySelector("#installer-profile-form");
    this.attachKeyboardRetry();
    if (!form) { this.accountKeyboard?.leave(); return; }
    this.accountKeyboard ||= new AccountKeyboard(this);
    this.accountKeyboard.attach(form.querySelector(".installer-account-keyboard"));
    const fullNameInput = form.querySelector("input[name='fullName']");
    const usernameInput = form.querySelector("input[name='username']");
    const computerNameInput = form.querySelector("input[name='computerName']");
    // What is typed is kept as it is typed: a redraw (network, battery, a
    // location answer) while on this step puts it back instead of dropping it. Passwords stay in
    // memory only and are put back into the fields by script, never into the page's markup.
    const passwordInput = form.querySelector("input[name='password']");
    const confirmInput = form.querySelector("input[name='passwordConfirmation']");
    const recoveryInput = form.querySelector("input[name='recoveryKey']");
    const draft = this._passwordDraft || (this._passwordDraft = { password: "", confirmation: "", recoveryKey: "" });
    if (passwordInput && draft.password) passwordInput.value = draft.password;
    if (recoveryInput && draft.recoveryKey) recoveryInput.value = draft.recoveryKey;
    if (confirmInput && draft.confirmation) confirmInput.value = draft.confirmation;
    const keep = () => {
      if (fullNameInput) this.profile.fullName = fullNameInput.value;
      if (usernameInput) this.profile.username = usernameInput.value;
      if (computerNameInput) this.profile.computerName = computerNameInput.value;
      if (passwordInput) draft.password = passwordInput.value;
      if (confirmInput) draft.confirmation = confirmInput.value;
      if (recoveryInput) draft.recoveryKey = recoveryInput.value;
    };
    if (fullNameInput && usernameInput && computerNameInput) {
      // Whether the person typed their own username or computer name survives a redraw too.
      this._usernameEdited ??= Boolean(this.profile.username);
      this._computerNameEdited ??= Boolean(this.profile.computerName);
      usernameInput.addEventListener("input", () => { this._usernameEdited = true; });
      computerNameInput.addEventListener("input", () => { this._computerNameEdited = true; });
      fullNameInput.addEventListener("input", () => {
        const slug = suggestUsername(fullNameInput.value);
        if (!this._usernameEdited) usernameInput.value = slug;
        if (!this._computerNameEdited) computerNameInput.value = slug ? `${slug}-pc` : "";
      });
    }
    form.addEventListener("input", keep);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const base = () => ({
        fullName: String(data.get("fullName") || "").trim(),
        username: String(data.get("username") || "").trim().toLowerCase(),
        computerName: String(data.get("computerName") || "").trim().toLowerCase(),
        language: this.profile.language,
        keyboard: this.profile.keyboard,
        keyboardVariant: this.profile.keyboardVariant || "",
        timezone: this.profile.timezone,
        formats: this.profile.formats
      });
      if (this.isEncryptedKeepChoice()) {
        // The recovery key alone (design question Q4): no account password. Checked for its shape here; the
        // daemon checks that it opens the drive (RECOVERY_KEY_WRONG) before the plan is shown.
        const recoveryKey = String(data.get("recoveryKey") || "").trim();
        if (!looksLikeRecoveryKey(recoveryKey)) {
          this.showError(installerErrorSentence("RECOVERY_KEY_INVALID"), this.t("Check the recovery key"));
          return;
        }
        this.profile = { ...base(), recoveryKey };
      } else {
        const password = String(data.get("password") || "");
        const keep = this.isKeepChoice();
        const confirmation = keep ? password : String(data.get("passwordConfirmation") || "");
        if (password.length < this.passwordMinimum()) {
          this.showError(keep ? this.t("Enter the password of your account on this drive.") : installerErrorSentence("PASSWORD_TOO_SHORT"), this.t("Check your password"));
          return;
        }
        if (password !== confirmation) {
          this.showError(this.t("The two passwords don't match. Type the same password in both boxes."), this.t("Check your password"));
          return;
        }
        this.profile = { ...base(), password };
      }
      // On to Review: what comes along is read first (its files choice needs the sizes), then the plan.
      this.plan = null;
      this.view = "review";
      this.render();
      await this.loadCarryOver();
      if (this._installerDisposed || this.view !== "review") return;
      return this.createPlan();
    });
  }

  /** A "Comes with you" switch on Review: the choice, then a new plan with it (the plan holds them). */
  changeCarry(name, checked) {
    if (name === "keepSignedIn") this.keepSignedIn = Boolean(checked);
    else if (name === "files" || name === "settings") this.carry[name] = Boolean(checked);
    else return;
    return this.createPlan();
  }

  /** Review's "Encrypt this computer" switch: the choice, then a new plan with it (the daemon
   *  keeps the recovery key's lineage through previousPlan, so turning it back on reuses the key). */
  changeEncryption(checked) {
    this.encrypt = Boolean(checked);
    return this.createPlan();
  }

  /** Restart from the Done screen. Refused while an install runs (DesktopSessionService): say why. */
  async requestPower(action) {
    try {
      const result = await this.rpc("DesktopSessionRpc.requestAction", { action });
      // SESSION_END_BUSY: the desktop is asking the person about open work. Every other refusal is said here.
      if (result?.accepted === false && !["INSTALL_RUNNING", "SESSION_END_BUSY"].includes(result.code)) throw Object.assign(new Error("The session action was refused"), { code: result.code || "POWER_REFUSED" });
      if (result?.accepted === false && result.code === "INSTALL_RUNNING") await this.showError(this.t("AppMageOS is being installed. Restart once it finishes."), this.t("Wait for the installation"));
      return result;
    } catch (error) {
      this.log.warn("installer.power", { code: error?.code || "POWER_FAILED" });
      await this.showError(this.t("The computer could not be restarted. Try again, or restart it from the power menu."));
      return null;
    }
  }

  /** Formats the person picked, applied to the live session at once (Settings › Language & Region
   *  reads the same `locale.formats`); they come with the settings into the installed system. */
  applyFormats() {
    const value = this.profile.formats;
    return this.queueLocaleWrite("formats", () => this.rpc("OSConfigurationRpc.setSetting", { group: "locale", key: "formats", value }));
  }

  /** The chosen time zone, applied to the live system at once through Settings' own path
   *  (OSConfigurationRpc.saveSettings "locale" -> timedated; the live user is allowed by
   *  20-datetime.rules, no password). The session server and the panel clock follow it there.
   *  Read back: a zone the system refused is logged, never reported as applied. */
  applyTimezone() {
    const zone = this.profile.timezone;
    if (!zone) return Promise.resolve();
    return this.queueLocaleWrite("timezone", async () => {
      const read = await this.rpc("OSConfigurationRpc.getSettings", { name: "locale", withRevision: true });
      const base = read?.settings || {};
      if (base.timezone === zone) return;
      await this.rpc("OSConfigurationRpc.saveSettings", { name: "locale", settings: { ...base, timezone: zone }, ...(read?.revision ? { expectedRevision: read.revision, base } : {}) });
      const applied = await this.rpc("OSConfigurationRpc.getSettings", { name: "locale" }).catch(() => null);
      if (applied && applied.timezone !== zone) this.log.warn("installer.timezone", { code: "NOT_APPLIED" });
    });
  }

  /** The installer's writes to the live locale settings, one after another (each reads the last). */
  queueLocaleWrite(label, write) {
    // Nothing waiting: start now (in the same event as the choice); else after the last one.
    const start = () => { try { return Promise.resolve(write()); } catch (error) { return Promise.reject(error); } };
    const pending = this._localeWrites;
    const run = (pending ? pending.then(start) : start())
      .catch(error => this.log.warn(`installer.${label}`, { code: error?.code || "SAVE_FAILED" }))
      .finally(() => { if (this._localeWrites === run) this._localeWrites = null; });
    this._localeWrites = run;
    return run;
  }

  /** The chosen language and keyboard, applied to the live session at once (as Settings does): the
   *  next key press, the password fields included, uses the layout (KeyboardLayout -> wayfire.ini). */
  applyLanguageAndKeyboard() {
    const keyboard = { layout: this.profile.keyboard, ...(this.profile.keyboardVariant ? { variant: this.profile.keyboardVariant } : {}) };
    this.keyboardApplied = this.applyKeyboard(keyboard);
    const code = String(this.profile.language).split(/[_.]/)[0];
    this.queueLocaleWrite("language", () => this.rpc("OSConfigurationRpc.setSetting", { group: "locale", key: "language", value: code }));
  }

  /** Turns the picked keyboard on and makes sure it is: the save answers before a key is typed, not
   *  whether the compositor has the layout. A failure is shown on this page and the account step,
   *  because a password typed with another keyboard would not open the installed system. */
  async applyKeyboard({ layout, variant = "" }) {
    const pick = this._keyboardPick = Symbol(layout);
    let problem = null;
    try {
      await this.rpc("OSConfigurationRpc.saveSettings", { name: "keyboard-layout", settings: { layout, ...(variant ? { variant } : {}) } });
      await this.rpc("OSConfigurationRpc.switchKeyboardLayout", { layout: variant ? `${layout}(${variant})` : layout });
    } catch (error) {
      this.log.warn("installer.keyboard", { code: error?.code || "SAVE_FAILED" });
      const now = await this.rpc("OSConfigurationRpc.getActiveKeyboard", {}).catch(() => null);
      problem = { active: now?.layouts?.[now.index]?.name || "" };
    }
    // Another keyboard was picked meanwhile: its answer counts.
    if (this._keyboardPick !== pick || this._installerDisposed) return;
    const shown = Boolean(this.keyboardProblem);
    this.keyboardProblem = problem;
    if (problem || shown) this.drawKeyboardProblem();
  }

  /** The keyboard that could not be turned on, with Try again; empty when it is on. */
  keyboardProblemHtml() {
    if (!this.keyboardProblem) return "";
    const chosen = keyboardLabel(this.profile.keyboard, this.profile.keyboardVariant, this.keyboardChoices()), name = this.keyboardProblem.active;
    const words = name ? this.t("This keyboard could not be turned on. You are still typing with {name}, but the installed system will use {chosen}. A password typed now may not work there.", { name, chosen })
      : this.t("This keyboard could not be turned on, but the installed system will use {chosen}. A password typed now may not work there.", { chosen });
    return `<div class="installer-notice warning" role="alert"><i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i><div><span>${this.escape(words)}</span> <button type="button" class="installer-link-button" data-keyboard-retry>${this.t("Try again")}</button></div></div>`;
  }

  drawKeyboardProblem() {
    const place = this.workspaceHost?.querySelector?.("[data-installer-keyboard-problem]");
    if (!place) return;
    place.innerHTML = this.keyboardProblemHtml();
    this.attachKeyboardRetry();
  }

  attachKeyboardRetry() {
    this.workspaceHost?.querySelector?.("[data-keyboard-retry]")?.addEventListener("click", async (event) => {
      event.currentTarget.disabled = true;
      this.keyboardApplied = this.applyKeyboard({ layout: this.profile.keyboard, variant: this.profile.keyboardVariant || "" });
      await this.keyboardApplied;
      this.accountKeyboard?.applied();
    });
  }

  renderAvailable() {
    // A running install always wins, even over the first screen of a live boot.
    if (this.resumedExecution || this.portableExecution) return this.renderInstallProgress();
    if (this.isShowingInstallProgress()) return this.renderInstallProgress();
    if (this.view === "language") return this.renderLanguageForm();
    if (this.view === "account") return this.renderAccountStep();
    if (this.view === "try-or-install") return this.renderTryOrInstall();
    if (this.view === "network") return this.network ? renderNetworkStep(this.network.view()) : `<div class="installer-loading"><span class="spinner-border"></span> ${this.t("Checking the internet connection…")}</div>`;
    if (this.view === "who") return `${this.renderStepCount()}${this.renderProfileForm()}`;
    if (this.view === "review") return `${this.renderStepCount()}${this.renderReviewStep()}`;
    return `${this.renderStepCount()}${this.renderHowStep()}`;
  }

  /** The page before this one, or null. */
  backTarget() {
    if (this.view === "language") return this.returnView || null;
    return { network: "language", account: "language", "try-or-install": "language", how: this.firstRun ? "try-or-install" : "language", who: "how", review: "who" }[this.view] || null;
  }

  renderNavigation() {
    if (this.resumedExecution || this.portableExecution || this.isShowingInstallProgress()) return "";
    const change = Boolean(this.returnView);
    const backTo = this.backTarget();
    const option = this.selectedOption();
    const config = {
      // The live boot's first screen has nothing before it (coordinator, 2026-12-16).
      language: { label: change ? "Done" : "Continue", form: "installer-language-form", humanOnly: this.returnView === "review" },
      // Opened from the Language, region and time page (its Connect) it returns there.
      network: { label: this.networkNextView === "language" ? "Done" : this.online ? "Continue" : "Continue without a network", id: "installer-network-continue", disabled: Boolean(this.network?.connecting) },
      // Signed out, Not now is a quiet text button: signing in is the step's primary action.
      account: { label: this.account?.signedIn ? "Continue" : "Not now", id: "installer-account-continue", disabled: this.busy, quiet: !this.account?.signedIn },
      "try-or-install": {},
      // Continue takes the chosen way to install, the person's decision; back to Review can make a new plan.
      how: { humanOnly: true, label: "Continue", id: "installer-how-continue", disabled: this.busy || !this.canLeaveHow() },
      // Continue here makes the install plan and Install now runs it: the person's own presses
      // (data-human-only; InstallerRpc create*/execute* are human gates).
      who: { label: "Continue", form: "installer-profile-form", humanOnly: true },
      review: { humanOnly: true, label: option?.kind === "portable" ? "Set up this USB drive" : "Install now", id: "installer-install-now",
        disabled: this.busy || !this.profile.timezone || !this.plan || this.installComplete },
    }[this.view];
    if (!config) return "";
    const forward = config.label && config.quiet
      ? `<button id="${escapeHtml(config.id)}" type="button" class="installer-link-button installer-quiet-forward" ${config.disabled ? "disabled" : ""}>${escapeHtml(this.t(config.label))}</button>`
      : config.label ? `<button ${config.id ? `id="${escapeHtml(config.id)}"` : ""} class="installer-button primary" ${config.form ? `type="submit" form="${escapeHtml(config.form)}"` : 'type="button"'} ${config.humanOnly ? "data-human-only" : ""} ${config.disabled ? "disabled" : ""}>${escapeHtml(this.t(config.label))} <i class="bi bi-arrow-right"></i></button>` : `<span></span>`;
    const back = backTo ? `<button class="installer-back" data-installer-view="${escapeHtml(backTo)}" ${backTo === "review" ? "data-human-only" : ""} ${this.busy ? "disabled" : ""}><i class="bi bi-arrow-left"></i> ${this.t("Back")}</button>` : `<span></span>`;
    return `<nav class="installer-navigation" aria-label="${this.t("Installer navigation")}">${back}${forward}</nav>`;
  }

  /** The stepper in the header: done steps carry a check, the current one is lit. */
  renderSteps() {
    const labels = [this.t("How to install"), this.t("Your account"), this.t("Review")];
    const current = this.stepNumber();
    return `<ol class="installer-steps" aria-label="${this.t("Setup progress")}">${labels.map((label, index) => {
      const n = index + 1;
      const state = n < current ? "done" : n === current ? "current" : "";
      return `<li class="${n <= current ? "active" : ""} ${state}" ${n === current ? 'aria-current="step"' : ""}><span class="installer-step-dot" aria-hidden="true">${n < current ? '<i class="bi bi-check-lg"></i>' : n}</span><span class="installer-step-label"><span class="visually-hidden">${this.escape(this.t("Step {n}", { n }))} </span>${this.escape(label)}</span></li>`;
    }).join("")}</ol>`;
  }

  /** "Step 1 of 3" above the step's heading. */
  renderStepCount() {
    return `<p class="installer-step-count">${this.escape(this.t("Step {current} of {total}", { current: this.stepNumber(), total: STEPS.length }))}</p>`;
  }

  renderHowStep() {
    const choices = this.installOptions();
    const option = this.selectedOption();
    return `<section class="installer-section installer-flow" data-testid="installer-how-step">
      <div class="installer-disk-step-header installer-heading">
        <div><h2>${this.t("How do you want to install AppMageOS?")}</h2><p>${this.t("Nothing is written to a drive until you select Install now on the last step.")}</p></div>
        <button id="installer-refresh" class="installer-icon-button" aria-label="${this.t("Refresh drive list")}" title="${this.t("Refresh")}"><i class="bi bi-arrow-clockwise"></i></button>
      </div>
      ${renderInstallOptions(choices, this.choiceId, this.status || {}, { busy: this.busy, unread: this.disksUnread === true })}
      ${option?.kind === "coexist" && this.coexistStrategy ? renderStrategyForm(option.disk, this.coexistStrategy) : ""}
      ${option?.kind === "manual" && this.manual ? renderManualPanel(this.manual) : ""}
      ${renderShutDownConfirm(this.encryptedNeighbour(), this.otherSystemShutDown)}
      ${renderGoneConfirm(this.goneSystem(), this.hibernatedSystemGone)}
    </section>`;
  }

  renderProfileForm() {
    const keep = this.isKeepChoice();
    const portable = this.isPortableChoice();
    // Prefilled from the AppMage Account the first time (install flow, 2026-12-16).
    if (!this.profile.fullName && this.account?.signedIn && this.account.name) {
      this.profile.fullName = String(this.account.name).slice(0, 100);
      if (!this.profile.username) this.profile.username = suggestUsername(this.profile.fullName);
      if (!this.profile.computerName && this.profile.username) this.profile.computerName = `${this.profile.username}-pc`;
    }
    const lockedKeep = this.isEncryptedKeepChoice();
    const intro = lockedKeep
      ? this.t("This drive is encrypted. Enter its recovery key to keep your files.")
      : keep
      ? this.t("Your files stay on the drive. Enter the name and password of your account on it.")
      : portable ? this.t("Your account, files, apps and settings will stay with this USB drive.")
        : this.t("This account will be able to install apps and approve changes to the computer.");
    const passwordFields = lockedKeep
      // A sensitive field: typed by the person, held only in memory (like the password), never in markup.
      ? `<label class="installer-field wide"><span>${this.t("Recovery key")}</span><input type="text" id="installer-recovery-key-input" name="recoveryKey" autocomplete="off" autocapitalize="off" spellcheck="false" data-sensitive="true" required placeholder="${this.t("8 groups of 8 letters")}"><small>${this.t("The key you saved when AppMageOS was installed on this drive. Administrators can also see it in Settings › Security.")}</small></label>`
      : keep
      ? `<label class="installer-field wide"><span>${this.t("Confirm your password")}</span><div class="installer-password-field"><input type="password" id="installer-password-input" name="password" autocomplete="current-password" required><button type="button" class="installer-password-toggle" data-password-toggle="installer-password-input" aria-label="${this.t("Show password")}"><i class="bi bi-eye"></i></button></div><small>${this.t("The password you use to sign in to AppMageOS on this drive.")}</small></label>`
      : `<label class="installer-field"><span>${this.t("Password")}</span><div class="installer-password-field"><input type="password" id="installer-password-input" name="password" autocomplete="new-password" minlength="10" required><button type="button" class="installer-password-toggle" data-password-toggle="installer-password-input" aria-label="${this.t("Show password")}"><i class="bi bi-eye"></i></button></div><small>${this.t("Use at least 10 characters.")}</small></label>
        <label class="installer-field"><span>${this.t("Confirm password")}</span><div class="installer-password-field"><input type="password" id="installer-password-confirm-input" name="passwordConfirmation" autocomplete="new-password" minlength="10" required><button type="button" class="installer-password-toggle" data-password-toggle="installer-password-confirm-input" aria-label="${this.t("Show password")}"><i class="bi bi-eye"></i></button></div></label>`;
    return `<section class="installer-section installer-flow" data-testid="installer-who-step">
      <div class="installer-heading"><h2>${this.t("Your account")}</h2><p>${this.escape(intro)}</p></div>
      <form id="installer-profile-form" class="installer-profile-form" data-human-only>
        <div class="installer-account-keyboard wide" hidden></div>
        <div class="wide" data-installer-keyboard-problem>${this.keyboardProblemHtml()}</div>
        <label class="installer-field wide"><span>${this.t("Your name")}</span><input name="fullName" autocomplete="name" value="${this.escape(this.profile.fullName)}" placeholder="${this.t("e.g. Jordan Lee")}" required></label>
        <label class="installer-field"><span>${this.t("Username")}</span><input name="username" autocomplete="username" value="${this.escape(this.profile.username)}" placeholder="${this.t("Suggested from your name")}" pattern="[a-z_][a-z0-9_-]{0,30}" required><small>${this.t("Lowercase letters, numbers, dashes, and underscores.")}</small></label>
        <label class="installer-field"><span>${this.t("Computer name")}</span><input name="computerName" value="${this.escape(this.profile.computerName)}" placeholder="${this.t("Suggested from your name")}" pattern="[a-z0-9][a-z0-9-]{0,62}" required><small>${this.t("How this computer appears on your network.")}</small></label>
        ${passwordFields}
      </form>
    </section>`;
  }

  /** Language, region and time: every setting of this computer on one page,
   *  first in the live boot's first run and when the installer is opened from its icon. Language
   *  and keyboard apply with Continue; the time zone and formats rows are the shared pickers and
   *  apply when chosen; the network line comes from the connectivity signal. */
  renderLanguageForm() {
    const languages = this.languages();
    const current = localeFor(this.profile.language, languages);
    const welcome = this.isWelcomeView();
    const eyebrow = welcome ? this.t("Welcome") : this.t("LANGUAGE, REGION & TIME");
    const heading = `<div class="${welcome ? "installer-welcome-hero " : ""}installer-heading"><p class="installer-eyebrow">${eyebrow}</p><h2>${this.t("Language, region and time")}</h2><p>${this.t("AppMageOS uses these now and after installing. You can change them later in Settings.")}</p></div>`;
    return `<section class="installer-section installer-flow installer-region-card ${welcome ? "installer-language-welcome" : ""}" data-testid="installer-region-page">
      ${heading}
      <form id="installer-language-form" class="installer-profile-form installer-card installer-region-form" data-next-view="${this.firstRun && !this.returnView ? "first-network" : "back"}">
        ${this.renderNetworkLine()}
        <label class="installer-field"><span><i class="bi bi-translate" aria-hidden="true"></i> ${this.t("Language")}</span><select name="language" id="installer-language-select">${languages.map(entry => `<option value="${escapeHtml(entry.locale)}" ${entry.locale === current ? "selected" : ""}>${this.escape(entry.label())}</option>`).join("")}</select></label>
        <div class="installer-keyboard-fields" data-installer-region="keyboard">${this.keyboardFieldHtml()}</div>
        <div class="wide" data-installer-keyboard-problem>${this.keyboardProblemHtml()}</div>
        <div class="installer-field" data-installer-region="timezone">${this.regionFieldHtml("timezone")}</div>
        <div class="installer-field" data-installer-region="formats">${this.regionFieldHtml("formats")}</div>
        ${renderBatteryWarning(this.battery)}
      </form>
    </section>`;
  }

  /** The languages to choose from: every translated language the system has a locale for. */
  languages() {
    return languageList(this.appClient?.tx?.getAvailableLanguages?.() || null, this.formatLocales);
  }

  /** The keyboards to choose from: the system's full list once read, else the short list. */
  keyboardChoices() {
    return keyboardList(this.keyboards);
  }

  /** Every layout of the system with its variants, named in the chosen language. True when the
   *  list changed. A failed read keeps what is there (the short list at worst). */
  async loadKeyboards() {
    const language = String(this.profile.language || "en").split(/[_.]/)[0];
    if (this.keyboards && this.keyboardsLanguage === language) return false;
    const state = await this.rpc("OSConfigurationRpc.getKeyboardState", { language }).catch(error => {
      this.log.debug?.("installer.keyboards", { code: error?.code || "READ_FAILED" });
      return null;
    });
    if (this._installerDisposed || !Array.isArray(state?.layoutsList) || !state.layoutsList.length) return false;
    this.keyboards = state.layoutsList;
    this.keyboardsLanguage = language;
    return true;
  }

  /** The keyboard layout select and, when the layout has variants, the variant select (its first
   *  entry is the layout's own). A layout the list does not know is kept as it is. */
  keyboardFieldHtml() {
    const list = this.keyboardChoices();
    const known = list.find(entry => entry.code === this.profile.keyboard);
    const layouts = known ? list : [...list, { code: this.profile.keyboard, name: this.profile.keyboard, variants: [] }];
    const variant = this.profile.keyboardVariant || "";
    const variants = [...(known?.variants || [])];
    if (variant && !variants.some(entry => entry.code === variant)) variants.push({ code: variant, name: variant });
    const option = (entry, selected) => `<option value="${this.escape(entry.code)}" ${selected ? "selected" : ""} data-i18n-skip>${this.escape(entry.name)}</option>`;
    const icon = '<i class="bi bi-keyboard" aria-hidden="true"></i>';
    const layoutHtml = `<label class="installer-field"><span>${icon} ${this.t("Keyboard")}</span><select name="keyboard" id="installer-keyboard-select">${layouts.map(entry => option(entry, entry.code === this.profile.keyboard)).join("")}</select></label>`;
    const variantHtml = variants.length
      ? `<label class="installer-field"><span>${icon} ${this.t("Keyboard variant")}</span><select name="keyboardVariant" id="installer-keyboard-variant-select">${option({ code: "", name: known?.name || this.profile.keyboard }, !variant)}${variants.map(entry => option(entry, entry.code === variant)).join("")}</select></label>`
      : "";
    return layoutHtml + variantHtml;
  }

  /** The keyboard selects: a pick applies at once; a new layout starts with its own variant and
   *  shows its own variant list. */
  attachKeyboardEvents() {
    const row = this.workspaceHost?.querySelector?.('[data-installer-region="keyboard"]');
    if (!row) return;
    row.querySelector("#installer-keyboard-select")?.addEventListener("change", event => {
      this.profile.keyboard = String(event.currentTarget.value || this.profile.keyboard);
      this.profile.keyboardVariant = "";
      this.applyLanguageAndKeyboard();
      this.refreshKeyboardField({ focus: "#installer-keyboard-select" });
    });
    row.querySelector("#installer-keyboard-variant-select")?.addEventListener("change", event => {
      this.profile.keyboardVariant = String(event.currentTarget.value || "");
      this.applyLanguageAndKeyboard();
    });
  }

  /** The keyboard fields redrawn in place (a new layout's variants, names in a new language),
   *  keeping the rest of the page and the focus. */
  refreshKeyboardField({ focus = null } = {}) {
    if (this.view !== "language") return;
    const row = this.workspaceHost?.querySelector?.('[data-installer-region="keyboard"]');
    if (!row) return;
    row.innerHTML = this.keyboardFieldHtml();
    this.attachKeyboardEvents();
    if (focus) row.querySelector(focus)?.focus?.();
  }

  /** The time zone or formats field: its label, with "Suggested" beside it until the person picks,
   *  and the shared picker as a select-like button named by that label. */
  regionFieldHtml(name) {
    const zone = name === "timezone";
    const suggested = zone ? Boolean(this.timezoneSuggested) : formatsSuggested(this);
    const labelId = `installer-region-${name}-label`;
    const why = zone
      ? (this.timezoneSuggestedFrom === "geo" ? this.t("Suggested from where this computer is. Change it if it is wrong.") : this.t("Suggested from your language and keyboard. Change it if it is wrong."))
      : this.t("Suggested from your time zone and language. Change it if it is wrong.");
    const picker = zone
      ? renderTimezonePicker(this.profile.timezone, { suggested, suggestedFrom: this.timezoneSuggestedFrom, labelledBy: labelId })
      : renderInstallerFormatsPicker(this, { labelledBy: labelId });
    return `<span id="${labelId}"><i class="bi ${zone ? "bi-clock" : "bi-calendar3"}" aria-hidden="true"></i> ${this.t(zone ? "Time zone" : "Formats")}${suggested ? ` <span class="os-tz-badge installer-suggested" title="${this.escape(why)}">${this.t("Suggested")}</span>` : ""}</span>${picker}`;
  }

  /** A Review row for a setting of the Language, region and time page, with Change (that page, then back to Review). */
  reviewRegionRow(id, label, value) {
    return `<div class="installer-summary-region"><dt id="installer-review-${id}">${label}</dt><dd><span>${this.escape(value)}</span><button type="button" class="installer-link-button installer-summary-change" data-installer-change="language" aria-describedby="installer-review-${id}" ${this.busy ? "disabled" : ""}>${this.t("Change")}</button></dd></div>`;
  }

  /** Step 3: one plain summary with "Comes with you", the drive's own warning and acknowledgement, the recovery key. */
  renderReviewStep() {
    const option = this.selectedOption();
    const noZone = !this.profile.timezone;
    if (!option || (!this.plan && !noZone)) return `<div class="installer-loading"><span class="spinner-border"></span> ${this.t("Checking the installation…")}</div>`;
    const text = optionText(option, this.status || {});
    const zone = noZone ? this.t("Not set") : timezonePlace(this.profile.timezone);
    // "Comes with you": one row with real values, and Change opens the real
    // choices in place. With no time zone it is open, so its Change to the region page is there.
    const comes = renderComesWithYou({
      summary: this.carrySummary, choice: this.carry, keep: this.isKeepChoice(), portable: this.isPortableChoice(),
      account: this.accountLabel(), keepSignedIn: this.keepSignedIn !== false, joinsAccount: this.accountJoinsAtInstall(),
      region: { language: languageLabel(this.profile.language, this.languages()), keyboard: keyboardLabel(this.profile.keyboard, this.profile.keyboardVariant, this.keyboardChoices()), timezone: zone },
      regionRows: `${this.reviewRegionRow("language", this.t("Language and keyboard"), `${languageLabel(this.profile.language, this.languages())}, ${keyboardLabel(this.profile.keyboard, this.profile.keyboardVariant, this.keyboardChoices())}`)}
      ${this.reviewRegionRow("timezone", this.t("Time zone"), zone)}
      ${this.reviewRegionRow("formats", this.t("Formats"), formatsPlace(this.profile.formats))}`,
      open: this.carryOpen || noZone, busy: this.busy });
    const encryption = encryptionSummaryText(this.plan);
    const summary = `<dl class="installer-summary">
      <div><dt>${this.t("How")}</dt><dd>${/* label-ok: our own names of the choices */ this.escape(text.title)}</dd></div>
      ${option.disk ? `<div><dt>${this.t("Drive")}</dt><dd>${this.escape(driveName(option.disk))}</dd></div>` : ""}
      <div><dt>${this.t("Account")}</dt><dd data-i18n-skip>${this.escape(`${this.profile.fullName} (${this.profile.username})`)}</dd></div>
      <div><dt>${this.t("Computer")}</dt><dd>${this.escape(this.profile.computerName)}</dd></div>
      ${encryption ? `<div data-testid="installer-review-encryption"><dt>${this.t("Encryption")}</dt><dd>${this.escape(encryption)}</dd></div>` : ""}
      ${comes}
    </dl>`;
    if (noZone) {
      return `<section class="installer-section installer-plan" data-testid="installer-review-step">
      <div class="installer-heading"><h2>${this.t("Review and install")}</h2></div>
      ${summary}<div class="installer-notice warning" role="status" data-testid="installer-review-no-timezone"><i class="bi bi-clock"></i><span>${this.t("Choose a time zone first.")}</span></div>
    </section>`;
    }
    let details = "";
    if (option.kind === "erase") {
      const warnings = (option.disk.eraseWarnings || []).length;
      // The red notice stays: it says what happens. The one confirmation is Install now's dialog.
      details = `<div class="installer-notice danger"><i class="bi bi-exclamation-octagon-fill"></i><div><strong>${this.t("The selected drive will be erased")}</strong><p>${warnings ? this.t("Everything on it is deleted, including encrypted and LVM volumes. This cannot be undone.") : this.t("All files currently stored on that drive will be permanently deleted. This cannot be undone.")}</p></div></div>`;
    } else if (option.kind === "coexist") details = renderReview(option.disk, this.plan);
    else if (option.kind === "manual") details = renderManualReview(this.plan);
    else if (option.kind === "reinstall-keep" || option.kind === "reinstall-reset") details = renderReinstallReview(option.disk, this.plan);
    // What apply_portable_profile does: a new account on the stick, the trial account off.
    else details = `<p class="installer-muted">${this.t("This USB drive gets a new account for you, with your files in its free space; the trial account is turned off. Nothing else on this drive or on this computer's own drives is changed.")}</p>`;
    const revealId = this.plan.recoveryKey?.revealId;
    // The key row: what it is for and Show. Install now opens it first when it was never shown (since
    // 2026-12-19; on 2026-12-16 it was never a gate).
    // A new drive or user made a new key: the one the person may have saved no longer works.
    const changed = this.keyChangedNotice === true
      ? `<p class="installer-key-changed" role="status" data-testid="installer-recovery-key-changed"><i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i> ${this.t("Your recovery key changed — the earlier one won't work.")}</p>` : "";
    // Erasing a drive that already held an encrypted AppMageOS makes a new key: the old one stops working.
    const replaced = this.plan.replacesEncryptedDrive === true
      ? `<p data-testid="installer-old-key-stops">${this.t("The old recovery key for this drive stops working.")}</p>` : "";
    const key = !revealId ? "" : `<div class="installer-notice${changed ? " warning" : ""}" data-testid="installer-recovery-key-row"><i class="bi bi-key-fill"></i><div><strong>${this.t("Recovery key")}</strong>${changed || `<p>${this.t("If this computer can't unlock its drive at startup (for example after a repair), type this key. Keep it somewhere other than this computer. Administrators can see it again in Settings › Security.")}</p>`}${replaced}</div>
          <button type="button" class="installer-button" id="installer-recovery-key" data-human-only>${this.t("Show recovery key")}</button></div>`;
    return `<section class="installer-section installer-plan" data-testid="installer-review-step">
      <div class="installer-heading"><h2>${this.t("Review and install")}</h2></div>
      ${summary}${renderBatteryWarning(this.battery)}${details.replace(/<h2>[^<]*<\/h2>/, "")}${renderEfiMarkNote(this.plan)}${renderEncryptionChoice(this.plan, { busy: this.busy })}${key}
      <p class="installer-muted">${this.t("You can keep using AppMageOS while it installs.")}</p>
    </section>`;
  }

  // ── Try or Install (the first open of each live boot) and the AppMage Account ──

  /** The live session's AppMage Account, as Settings › Online Accounts shows it (no token). */
  async loadAccount() {
    try {
      this.account = await this.rpc("AppMageAccountRpc.status");
    } catch (error) {
      this.log.warn("installer.account.status", { code: error?.code || "ACCOUNT_STATUS_FAILED" });
      this.account = null;
    }
    if (this._installerDisposed) return;
    clearTimeout(this._accountTimer);
    // While the browser sign-in is open, appmage-account-changed (watchAccount) says when it ends:
    // signed in, refused or expired (AppMageAccountService emits it on every end). No polling;
    // one look at the flow's own deadline, in case that event was missed.
    if (this.account?.pending) this._accountTimer = setTimeout(() => this.loadAccount(), ACCOUNT_PENDING_DEADLINE_MS);
    if (this.view === "account" || this.view === "who" || this.view === "try-or-install") this.render();
  }

  watchAccount() {
    this._onAccountChanged = () => this.loadAccount();
    this.socket?.on?.("appmage-account-changed", this._onAccountChanged);
    this.loadAccount();
  }

  /** The sign-in allowed "join the computer you install": the portal said so (machine.atInstall), never the scope. */
  accountJoinsAtInstall() {
    return Boolean(this.account?.signedIn) && this.account?.joinAtInstall === true;
  }

  accountLabel() {
    return this.account?.signedIn ? String(this.account.email || this.account.name || "") : "";
  }

  /** First run, after language and keyboard: the network step only when there is no internet. */
  afterFirstLanguage() {
    if (this.networkModel()?.online) return this.accountOrChoice();
    return this.goToNetworkStep("account");
  }

  /** Online: offer the AppMage Account (so the Assistant works while trying); offline: straight to Try or Install. */
  accountOrChoice() {
    this.online = this.network ? this.network.online : this.online;
    this.view = this.online ? "account" : "try-or-install";
    this.render();
  }

  async signInToAccount() {
    this.busy = true; this.render();
    try {
      // A live session never joins the computer (it would not be kept). The consent page asks to
      // join the computer AppMageOS gets installed on instead: it joins at its first start
      // (the installed system comes up joined, with the mesh and remote access).
      const result = await this.rpc("AppMageAccountRpc.signIn", { join: false, joinAtInstall: true });
      if (result?.ok === false) await this.showError(this.t("The sign-in could not start. Check the internet connection and try again."), this.t("Sign-in didn't start"));
      // The portal can't join the computer you install yet: say so before the person signs in.
      else if (result?.joinAtInstallUnavailable) this.accountJoinUnavailable = true;
    } catch (error) {
      this.log.warn("installer.account.signin", { code: error?.code || "ACCOUNT_SIGN_IN_FAILED" });
      await this.showError(this.t("The sign-in could not start. Check the internet connection and try again."), this.t("Sign-in didn't start"));
    } finally {
      this.busy = false;
      await this.loadAccount();
      this.render();
    }
  }

  renderAccountStep() {
    const signedIn = Boolean(this.account?.signedIn);
    const body = signedIn
      ? `<div class="installer-persistence-state" data-testid="installer-account-signed-in"><i class="bi bi-check-circle-fill"></i><div><strong>${this.escape(this.t("Signed in as {account}", { account: this.accountLabel() }))}</strong><span>${this.t("The Assistant works while you try AppMageOS.")}</span>${this.accountJoinUnavailable && !this.accountJoinsAtInstall() ? `<span data-testid="installer-account-join-unavailable">${this.t("Joining the computer you install to your account isn't available yet. You'll stay signed in, and can join it later in Settings › Online Accounts.")}</span>` : ""}</div></div>`
      // Signing in is the one prominent action (a large primary button under
      // three short benefits); Not now is the quiet text button in the navigation (renderNavigation),
      // and asks once what is missed (skipAccount).
      // Alignment, 2026-12-16: one card, the same width as the region page's, everything
      // in it lined up on the card's start edge; the button fills the card.
      : `<div class="installer-account-hero installer-card">
        <ul class="installer-account-benefits" data-testid="installer-account-benefits">
          <li><i class="bi bi-mic-fill" aria-hidden="true"></i><span>${this.t("Talk to your Assistant hands-free: just say its name")}</span></li>
          <li><i class="bi bi-stars" aria-hidden="true"></i><span>${this.t("It can set things up, find files and run apps for you")}</span></li>
          <li><i class="bi bi-arrow-repeat" aria-hidden="true"></i><span>${this.t("Your settings and files follow you to every computer")}</span></li>
        </ul>
        <p class="installer-muted">${this.t("Free includes voice and chat, with an hourly and weekly limit.")}</p>
        ${this.account?.pending ? `<p class="installer-muted" role="status">${this.t("Finish signing in in the browser window. This updates by itself.")}</p>` : ""}
        <button type="button" class="installer-button primary installer-account-signin" id="installer-account-signin" aria-describedby="installer-account-signin-note" data-testid="installer-account-primary" ${this.busy ? "disabled" : ""}><i class="bi bi-person-circle" aria-hidden="true"></i><span>${this.account?.pending ? this.t("Open the sign-in again") : this.t("Sign in to your AppMage Account")}</span><i class="bi bi-box-arrow-up-right" aria-hidden="true"></i></button>
        <p class="installer-muted installer-account-signin-note" id="installer-account-signin-note">${this.t("You sign in on the AppMage website in the browser.")}</p>
      </div>`;
    return `<section class="installer-section installer-flow installer-account-step" data-testid="installer-account-step">
      <div class="installer-heading installer-heading--center"><p class="installer-eyebrow">${this.t("Optional")}</p><h2>${this.t("Your AppMage Account")}</h2></div>
      ${body}
    </section>`;
  }

  /** The words of the one "Continue without your AppMage Account?" question: only what is really
   *  missed right now (spec §3 "as built": voice and chat need the account or an AI account of your
   *  own; sync needs the account; the sign-in can only be carried into the install when signed in). */
  accountSkipMessage() {
    return {
      message: this.t("If you continue without it, you won't have:"),
      // A real list in the shared dialog (hanging indent), not "•" lines.
      items: [
        this.t("The Assistant's voice and chat, ready without setting up an AI account of your own"),
        this.t("Your settings and files following you to your other computers"),
        this.t("Your sign-in carried into AppMageOS once it's installed"),
      ],
      detail: this.t("You can sign in, or add your own AI account, any time in Settings."),
    };
  }

  /** Not now / Continue on the account step. Signed out, it asks once per first run (like skipping
   *  the account on other systems, but honest: the account is never required). Sign in starts the
   *  sign-in; only the explicit Continue without goes on. Escape or closing the question is no
   *  answer: the person stays on the step and the next Not now asks again. Answered once, it never
   *  asks again. */
  async skipAccount() {
    if (this._accountSkipAsking) return;
    if (this.account?.signedIn || this.accountSkipAsked) return this.leaveAccountStep();
    this._accountSkipAsking = true;
    let answer = "secondary";
    try {
      const { message, items, detail } = this.accountSkipMessage();
      answer = await this.askDialog(message, {
        title: this.t("Continue without your AppMage Account?"), icon: "info", items, detail,
        labels: { primary: this.t("Sign in"), secondary: this.t("Continue without") },
        originLabel: this.t("AppMageOS Installer"),
      });
    } catch (error) {
      // No dialog service: never trap the person on this step.
      this.log.warn("installer.account.skip-dialog", { code: error?.code || "DIALOG_UNAVAILABLE" });
    } finally {
      this._accountSkipAsking = false;
    }
    if (this._installerDisposed || this.view !== "account" || answer === "dismissed") return;
    this.accountSkipAsked = true;
    if (answer === "primary") return this.signInToAccount();
    return this.leaveAccountStep();
  }

  leaveAccountStep() {
    this.view = "try-or-install";
    this.render();
  }

  renderTryOrInstall() {
    return `<section class="installer-welcome" data-testid="installer-try-or-install">
      <div class="installer-heading installer-heading--center"><p class="installer-eyebrow">${this.t("Ready")}</p><h2>${this.t("Try or Install")}</h2><p class="installer-welcome-note">${this.t("You're running AppMageOS from this USB drive. Try it as long as you like, or install it on this computer.")}</p></div>
      <div class="installer-secondary-actions installer-hero-choices">
        <button class="installer-try installer-hero-choice" id="installer-choose-try"><i class="bi bi-play-circle-fill"></i><span><strong>${this.t("Try AppMageOS")}</strong><small>${this.t("Go to the desktop. The Installer icon there opens the installer.")}</small></span><i class="bi bi-arrow-right"></i></button>
        <button class="installer-try installer-hero-choice installer-hero-choice--primary" id="installer-choose-install" ${this.status?.available ? "" : "disabled"}><i class="bi bi-device-ssd"></i><span><strong>${this.t("Install AppMageOS")}</strong><small>${this.t("Install on this computer, next to Windows or Linux, or keep using this USB drive.")}</small></span><i class="bi bi-arrow-right"></i></button>
      </div>
      <div class="installer-notice installer-notice--quiet" role="note" data-testid="installer-live-note"><i class="bi bi-info-circle-fill"></i><div><strong>${this.t("Changes are not kept")}</strong><p>${this.t("While you try AppMageOS, files, settings and sign-ins are kept in memory and are gone after a restart. Install it to keep them.")}</p></div></div>
    </section>`;
  }

  /** The installer service gave no answer at all: never an empty window, always a way to ask again. */
  renderNotStarted() {
    return `<div class="installer-notice warning" role="alert" data-testid="installer-not-started"><i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i><div><strong>${this.t("The installer couldn't start")}</strong>
      <button id="installer-refresh" type="button" class="installer-link-button">${this.t("Try again")}</button></div></div>`;
  }

  /** The installer service hasn't said yet whether an installation is running. */
  renderCheckingInstall() {
    const late = this.checkingInstall === "late";
    return `<div class="installer-loading" role="status" data-testid="installer-checking">
      <p><span class="spinner-border"></span> ${this.t("Checking whether an installation is already running…")}</p>
      ${late ? `<p>${this.t("The installer isn't answering yet. If an installation is running, it continues. Don't turn off your computer.")}</p>
      <button id="installer-check-again" type="button" class="installer-link-button">${this.t("Check again")}</button>` : ""}
    </div>`;
  }

  renderInstallProgress() {
    const feature = FEATURE_SHOWCASE[this.showcaseIndex % FEATURE_SHOWCASE.length];
    const progress = this.installProgress;
    // `percent` is the whole installation's one number (appmage_install_progress.py): bytes the
    // drive has taken, never smaller than before, 100 only with success. Shown as it is.
    const hasSteps = progress && progress.stepTotal > 0;
    const percent = hasSteps && Number.isFinite(progress.percent) ? Math.min(100, Math.max(0, Math.round(progress.percent))) : null;
    const standstill = this.standstillText(progress);
    return `<section class="installer-progress">
      <div class="installer-progress-carousel" style="background-image:url('${feature.bg}')">
        <div class="installer-progress-carousel-content">
          <i class="bi ${feature.icon}"></i>
          <h3>${/* label-ok: our own feature texts */ this.escape(feature.title)}</h3>
          <p>${/* label-ok: our own feature texts */ this.escape(feature.description)}</p>
        </div>
        <div class="installer-showcase-dots">${FEATURE_SHOWCASE.map((_, index) => `<span class="${index === this.showcaseIndex ? "active" : ""}"></span>`).join("")}</div>
      </div>
      <div class="installer-progress-bottom">
        <p class="installer-progress-heading"><span class="spinner-border spinner-border-sm"></span> ${this.portableExecution ? this.t("Setting up this USB drive…") : this.t("Installing AppMageOS…")}</p>
        ${hasSteps ? `
          <div class="installer-progress-bar-track">
            <div class="installer-progress-bar-fill" style="inline-size:${percent ?? 0}%"></div>
          </div>
          <p class="installer-progress-step">
            ${this.escape(this.stepLabel(progress.label))}
            ${percent === null ? "" : ` — ${percent}%`}
            <span class="installer-muted">${this.escape(this.t("Step {current} of {total}", { current: Math.min(progress.stepIndex + 1, progress.stepTotal), total: progress.stepTotal }))}</span>
          </p>
        ` : `<p class="installer-muted">${this.t("This can take a few minutes. Don't turn off your computer.")}</p>`}
        ${standstill ? `<p class="installer-progress-standstill" role="status" data-testid="installer-standstill">${this.escape(standstill)}</p>` : ""}
        <p class="installer-muted">${this.t("You can keep using AppMageOS while this runs. Closing this window doesn't stop the installation.")}</p>
        <p class="installer-muted">${this.t("Restart, shut down and sleep are paused until it finishes.")}</p>
      </div>
    </section>`;
  }

  /** What is being waited for when the number has stood still for a while, else "". */
  standstillText(progress) {
    const idle = Number(progress?.idleSeconds);
    if (!progress || progress.complete || !(idle >= STANDSTILL_SECONDS)) return "";
    if (progress.label === "Shrinking existing partition") return this.t("Files of the other system are being moved. On a large or slow drive this can take hours. Leave the computer on and plugged in.");
    const why = progress.activity === "writing" ? this.t("Waiting for the drive to take more data. Slow drives pause like this.")
      : progress.activity === "flushing" ? this.t("Waiting for the drive to finish writing. This can take a few minutes on a slow drive.")
        : this.t("Still working on this step. Its progress can't be measured.");
    const minutes = Math.floor(idle / 60);
    return minutes < 2 ? why : `${why} ${this.t("No change for {minutes} minutes.", { minutes })}`;
  }

  // The daemon's step names, in the person's language. An unknown step shows a neutral word
  // rather than untranslated daemon text.
  stepLabel(label) {
    const labels = {
      "Preparing": this.t("Preparing"),
      "Preparing storage": this.t("Preparing storage"),
      "Checking the other system": this.t("Checking the other system"),
      "Shrinking existing partition": this.t("Making room on the drive"),
      "Creating partitions": this.t("Creating partitions"),
      "Removing previous AppMageOS partitions": this.t("Removing the previous AppMageOS installation"),
      "Writing system image": this.t("Copying system files"),
      "Copying system files": this.t("Copying system files"),
      "Setting up storage": this.t("Setting up storage"),
      "Protecting your data": this.t("Protecting your data"),
      "Creating your account": this.t("Creating your account"),
      "Saving your session to the drive": this.t("Saving your session to the drive"),
      "Configuring boot menu": this.t("Configuring the start-up menu"),
      "Finishing setup": this.t("Finishing setup"),
      "Finishing installation": this.t("Finishing installation")
    };
    return Object.hasOwn(labels, String(label)) ? labels[label] : this.t("Working…");
  }

  destroy() {
    this._installerDisposed = true; this._installerLoaded = false; this._checkAgain?.();
    this.network?.dispose(); this.network = null;
    this.accountKeyboard?.leave();
    clearTimeout(this._accountTimer);
    if (this._onAccountChanged) this.socket?.off?.("appmage-account-changed", this._onAccountChanged);
    if (this._onVisible) document.removeEventListener?.("visibilitychange", this._onVisible);
    this._offClose?.(); this._offClose = null;
    this._regionListObserver?.disconnect(); clearTimeout(this._geoFindingTimer);
    if (this._onRegionResize) window.removeEventListener?.("resize", this._onRegionResize);
    clearInterval(this.showcaseTimer); this.showcaseTimer = null;
    this._installerObservers.clear();
    super.destroy();
  }
}

OsInstallerApp.styles = `${OsAppShellBase.styles}
  /* ── Layout system: the app title bar on top, then one header row (brand,
     stepper, status), one centred scrolling column and a footer bar
     with Back at the start and the next action at the end. Logical properties only (RTL-safe). */
  .oas-workspace { padding-block-start: 0; }
  .installer-workspace { overflow: hidden; background:
      radial-gradient(ellipse 70% 55% at 50% -8%, color-mix(in srgb, var(--bs-primary) 20%, transparent), transparent 70%),
      radial-gradient(ellipse 40% 40% at 100% 100%, color-mix(in srgb, var(--os-accent-secondary, var(--bs-primary)) 8%, transparent), transparent 70%),
      var(--bs-body-bg); }
  .installer-page {
    --installer-gutter: clamp(16px, 3vw, 40px);
    --installer-column: clamp(600px, 58vw, 920px);
    --installer-gap: clamp(14px, 1.9vh, 22px);
    --installer-card-bg: color-mix(in srgb, var(--bs-secondary-bg) 78%, transparent);
    --installer-card-border: color-mix(in srgb, var(--bs-border-color) 70%, transparent);
    /* The wizard's own scale of the kit (the approved look): rounder cards, taller fields. */
    --os-card-radius: var(--os-radius-lg);
    --os-field-height: 44px;
    --os-field-radius: var(--os-radius-md, 10px);
    --installer-ease: var(--os-motion-easing-decelerate, cubic-bezier(0.16, 1, 0.3, 1));
    inline-size: 100%; block-size: 100%; min-block-size: 0; box-sizing: border-box; margin-inline: auto; padding: 0; display: flex; flex-direction: column; gap: 0; overflow: hidden; }
  .installer-page .visually-hidden, .installer-context h1 { position: absolute !important; inline-size: 1px; block-size: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

  /* Header: brand | stepper | status, one row under the title bar. */
  .installer-topbar { flex: 0 0 auto; display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: clamp(12px, 2vw, 28px); min-block-size: 64px; box-sizing: border-box; padding: clamp(10px, 1.6vh, 16px) var(--installer-gutter); }
  .installer-brand { min-inline-size: 0; display: flex; align-items: center; user-select: none; }
  .installer-logo { inline-size: clamp(104px, 9vw, 132px); block-size: auto; aspect-ratio: 930 / 330; object-fit: contain; object-position: left center; opacity: .92; }
  [dir="rtl"] .installer-logo { object-position: right center; }
  .installer-context { min-inline-size: 0; display: flex; justify-content: center; }
  .installer-top-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-inline-size: 0; }

  /* Stepper: numbered dots joined by a rail; done steps carry a check. */
  .installer-steps { list-style: none; margin: 0; padding: 0; display: flex; align-items: center; gap: 0; }
  .installer-steps li { display: flex; align-items: center; gap: 8px; color: var(--bs-secondary-color); font-size: var(--os-text-sm); font-weight: 600; white-space: nowrap; transition: color var(--os-motion-duration-base) var(--installer-ease); }
  .installer-steps li + li::before { content: ""; inline-size: clamp(16px, 3vw, 44px); block-size: 2px; margin-inline: 10px; border-radius: 2px; background: var(--bs-border-color); transition: background var(--os-motion-duration-base) var(--installer-ease); }
  .installer-steps li.active + li.active::before { background: linear-gradient(90deg, var(--bs-primary), color-mix(in srgb, var(--bs-primary) 60%, var(--bs-border-color))); }
  [dir="rtl"] .installer-steps li.active + li.active::before { background: linear-gradient(-90deg, var(--bs-primary), color-mix(in srgb, var(--bs-primary) 60%, var(--bs-border-color))); }
  .installer-step-dot { display: inline-grid; place-items: center; inline-size: 26px; block-size: 26px; flex: 0 0 auto; box-sizing: border-box; border-radius: 50%; border: 1.5px solid var(--bs-border-color); font-size: var(--os-text-xs); font-weight: 750; font-variant-numeric: tabular-nums; transition: background var(--os-motion-duration-base) var(--installer-ease), border-color var(--os-motion-duration-base) var(--installer-ease), box-shadow var(--os-motion-duration-base) var(--installer-ease); }
  .installer-steps li.done { color: var(--bs-body-color); }
  .installer-steps li.done .installer-step-dot { border-color: transparent; background: color-mix(in srgb, var(--bs-primary) 26%, transparent); color: var(--bs-link-color, var(--bs-primary)); }
  .installer-steps li.current { color: var(--bs-heading-color, var(--bs-body-color)); }
  .installer-steps li.current .installer-step-dot { border-color: var(--bs-primary); background: var(--bs-primary); color: var(--os-on-color, #fff); box-shadow: 0 0 0 4px color-mix(in srgb, var(--bs-primary) 22%, transparent), 0 0 18px color-mix(in srgb, var(--bs-primary) 45%, transparent); }

  /* Language, region and time: the heading high under the logo row, the subtitle on one line where
     it fits, and a wider card right below it so each field has room. */
  .installer-page.installer-page--region, .installer-page.installer-page--first-run { --installer-column: clamp(560px, 78vw, 820px); }
  /* Fade in only: a moving (transformed) column would carry the pickers' floating lists with it. */
  .installer-page--region .installer-enter { animation-name: installer-fade-in; }
  @keyframes installer-fade-in { from { opacity: 0; } to { opacity: 1; } }
  /* Every page before the install steps starts its eyebrow and title on the same lines. */
  .installer-page--first-run :is(.installer-heading, .installer-flow > div:first-child) { gap: 6px; }
  .installer-page--first-run .installer-eyebrow { margin: 0; }
  .installer-page--first-run .installer-welcome { padding-block-start: 0; }
  .installer-page--region .installer-main, .installer-page--first-run .installer-main { align-content: start; padding-block-start: clamp(0px, 1vh, 10px); }

  /* Language, region and time: one card, the four fields on the same two-column grid as the
     account form (one column when narrow). The time zone and formats fields are the shared
     pickers' select-like buttons, drawn exactly like the selects; "Suggested" sits by the label. */
  .installer-region-form .installer-field > span { min-block-size: 22px; }
  .installer-region-form.installer-card { backdrop-filter: none; }
  /* The keyboard layout and its variant sit on the form's grid like the other fields. */
  .installer-region-form .installer-keyboard-fields { display: contents; }
  .installer-region-form .installer-suggested { padding-block: 0; line-height: 1.6; font-size: var(--os-text-2xs, 11px); font-weight: 650; }
  /* The same box as the theme's selects (themes.css "select"): field height, size, corners,
     background, border and the accent chevron 14 px from the end. */
  .installer-region-picker .os-tz-change.os-tz-select { min-block-size: var(--os-field-height, 44px); padding-block: var(--os-space-1, 4px); padding-inline: var(--os-space-3, 12px) 14px; border: 1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius: var(--os-field-radius, var(--os-radius-md)); background: var(--os-field-bg, color-mix(in srgb, var(--bs-body-color) 6%, var(--bs-body-bg))); color: var(--os-text-primary, var(--bs-body-color)); font-family: var(--os-font-ui, inherit); font-size: var(--os-field-size, inherit); line-height: 1.4; transition: border-color var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast), background var(--os-motion-duration-fast); }
  .installer-region-picker .os-tz-change.os-tz-select:hover { border-color: color-mix(in srgb, var(--bs-primary) 45%, var(--os-border-color, var(--bs-border-color))); background: var(--os-field-bg, color-mix(in srgb, var(--bs-body-color) 6%, var(--bs-body-bg))); }
  .installer-region-picker .os-tz-select-chevron { color: #8b5cf6; }
  .installer-region-picker .os-tz-change.os-tz-select:focus-visible { outline: none; border-color: var(--bs-primary); box-shadow: var(--os-focus-ring); }
  .installer-region-picker .os-tz-select .os-tz-place { font-weight: 400; }
  /* Open: the search field leaves room for its icon; each choice is its name (wrapping between
     words) over its muted detail, the check at the end; the list floats (placeRegionList). */
  .installer-region-picker .os-tz-input { padding-inline: 40px 14px; }
  .installer-region-picker .os-tz-list { box-shadow: var(--os-shadow-lg); }
  .installer-region-picker .os-tz-option { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 12px; row-gap: 2px; }
  .installer-region-picker .os-tz-option-main { grid-column: 1; grid-row: 1; min-inline-size: 0; }
  .installer-region-picker .os-tz-option-city, .installer-region-picker .os-tz-option-country { overflow-wrap: break-word; word-break: normal; }
  .installer-region-picker .os-tz-option-side { grid-column: 1; grid-row: 2; flex-direction: row; align-items: baseline; gap: 6px; color: var(--bs-secondary-color); font-size: var(--os-text-xs); }
  .installer-region-picker .os-tz-option-check { grid-column: 2; grid-row: 1 / span 2; }
  .installer-region-picker .os-formats-note { margin: 0; color: var(--bs-secondary-color); font-size: var(--os-text-xs); }
  .installer-region-form .installer-network-line { grid-column: 1 / -1; margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--bs-secondary-color); font-size: var(--os-text-sm); }
  .installer-network-line > i { color: var(--bs-link-color, var(--bs-primary)); }
  .installer-region-form .installer-network-line > span { min-block-size: 0; font-weight: 400; font-size: inherit; color: inherit; }
  /* The network: a slim status row at the top of the card, Connect at its end, a divider under it. */
  .installer-region-form .installer-status-bar { padding-block-end: 12px; border-block-end: 1px solid var(--installer-card-border); }
  .installer-region-form .installer-status-bar { flex-wrap: nowrap; }
  .installer-region-form .installer-status-bar > i { flex: 0 0 auto; }
  .installer-region-form .installer-status-bar > span { flex: 1 1 0; min-inline-size: 0; }
  .installer-region-form .installer-status-bar .installer-link-button { flex: 0 0 auto; margin-inline-start: auto; }
  .installer-network-line.warning, .installer-network-line.warning > i { color: var(--bs-warning); }
  .installer-network-line .installer-link-button { padding: 0 4px; font-weight: 650; }
  .installer-summary-region dd { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 10px; }
  .installer-summary-change { padding: 0 6px; margin-inline-end: -6px; font-size: var(--os-text-xs); font-weight: 650; }

  /* The scrolling column. Short screens sit in the middle; the install steps start at the top so
     the heading never jumps between steps. "safe" keeps tall content reachable from its top. */
  .installer-main { flex: 1 1 auto; min-block-size: 0; display: grid; align-content: center; align-content: safe center; gap: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable both-edges; padding: var(--installer-gap) var(--installer-gutter) calc(var(--installer-gap) * 1.6); box-sizing: border-box; }
  .installer-main--step { align-content: start; padding-block-start: clamp(10px, 2.4vh, 28px); }
  .installer-column { inline-size: min(100%, var(--installer-column)); box-sizing: border-box; justify-self: center; display: grid; gap: var(--installer-gap); align-content: start; }
  .installer-page--intro { --installer-column: clamp(560px, 50vw, 800px); }
  .installer-enter { animation: installer-enter var(--os-motion-duration-slow, 380ms) var(--installer-ease) both; }
  @keyframes installer-enter { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
  .installer-main--fullbleed { display: block; overflow: hidden; padding: 0 var(--installer-gutter) var(--installer-gutter); }
  .installer-main--fullbleed > .installer-column { inline-size: 100%; block-size: 100%; display: block; }
  .installer-main--fullbleed .installer-progress { inline-size: 100%; block-size: 100%; }

  /* Footer bar: Back at the start, the next action at the end, aligned with the column. */
  .installer-navigation { flex: 0 0 auto; inline-size: 100%; min-block-size: 68px; box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-block: 12px; padding-inline: max(var(--installer-gutter), calc((100% - var(--installer-column)) / 2)); border-block-start: 1px solid color-mix(in srgb, var(--bs-border-color) 55%, transparent); background: color-mix(in srgb, var(--bs-body-bg) 72%, transparent); backdrop-filter: blur(16px); }
  .installer-navigation[hidden] { display: none; }
  .installer-navigation .installer-button.primary { min-inline-size: 148px; min-block-size: 42px; padding-inline: 22px; justify-content: center; font-weight: 650; }

  /* Headings: one title per screen. */
  .installer-offline-pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: var(--os-radius-pill); border: 1px solid color-mix(in srgb, var(--bs-warning) 60%, transparent); background: color-mix(in srgb, var(--bs-warning) 10%, transparent); color: var(--bs-warning); font-size: var(--os-text-xs); font-weight: 650; white-space: nowrap; }
  .installer-eyebrow, .installer-step-count { margin: 0 0 6px; color: var(--bs-link-color, var(--bs-primary)); font-size: var(--os-text-2xs); font-weight: 800; letter-spacing: .16em; text-transform: uppercase; }
  .installer-step-count { margin: 0 0 calc(var(--installer-gap) * -1 + 6px); }
  .installer-step-count ~ .installer-flow > div:first-child > .installer-eyebrow { display: none; }
  .installer-heading, .installer-flow > div:first-child:not([class]) { display: grid; gap: 6px; }
  .installer-page :is(.installer-heading, .installer-flow > div:first-child:not([class])) h2 { margin: 0; color: var(--bs-heading-color, var(--bs-body-color)); font-family: var(--os-font-display, inherit); font-size: clamp(24px, 2.3vw, 34px); font-weight: 750; letter-spacing: -.025em; line-height: 1.15; text-wrap: balance; }
  .installer-page :is(.installer-heading, .installer-flow > div:first-child:not([class])) > p:not(.installer-eyebrow), .installer-page .installer-disk-step-header > div > p { margin: 0; max-inline-size: 72ch; color: var(--bs-secondary-color); font-size: var(--os-text-base); line-height: 1.55; text-wrap: pretty; }
  .installer-heading .installer-eyebrow { margin: 0; }
  .installer-heading--center { justify-items: center; text-align: center; }
  .installer-page .installer-heading--center p { margin-inline: auto; }
  .installer-section-title p, .installer-notice p { margin: 4px 0 0; color: var(--bs-secondary-color); line-height: 1.5; }
  .installer-section { padding: clamp(16px, 2vw, 22px); border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-lg); background: var(--installer-card-bg); box-shadow: var(--os-shadow-sm); }
  .installer-section h2 { margin: 0; font-size: calc(var(--os-text-base) * 1.357); }
  .installer-column > .installer-flow, .installer-column > .installer-plan, .installer-column > .installer-welcome { inline-size: 100%; box-sizing: border-box; }
  .installer-column > .installer-flow, .installer-column > .installer-plan { padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
  .installer-flow { display: grid; gap: var(--installer-gap); }
  .installer-plan { display: grid; gap: 14px; } .installer-plan ol { margin: 0; padding-inline-start: 24px; display: grid; gap: 8px; }
  .installer-card { padding: clamp(16px, 2vw, 24px); border: 1px solid var(--installer-card-border); border-radius: var(--os-card-radius); background: var(--installer-card-bg); box-shadow: var(--os-shadow-xl); backdrop-filter: blur(14px); }
  .installer-section-title { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-block-end: 16px; }
  .installer-disk-step-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  .installer-disk-step-header > div { display: grid; gap: 6px; }

  /* Welcome (first screen of the live boot): the brand moment. */
  .installer-welcome-hero { justify-items: center; text-align: center; gap: 8px; }
  .installer-page .installer-welcome-hero p { margin-inline: auto; }
  .installer-language-welcome { justify-items: stretch; }
  .installer-region-card { inline-size: 100%; justify-self: center; }

  /* Option cards (step 1): icon tile, title and badge, one line, a selection mark at the end. */
  .installer-options { display: grid; gap: 10px; }
  .installer-option { position: relative; display: grid; grid-template-columns: 44px minmax(0, 1fr) 22px; align-items: center; gap: 14px; padding: 14px 16px; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); background: var(--installer-card-bg); cursor: pointer; transition: border-color var(--os-motion-duration-fast) var(--installer-ease), background var(--os-motion-duration-fast) var(--installer-ease), box-shadow var(--os-motion-duration-base) var(--installer-ease), transform var(--os-motion-duration-fast) var(--installer-ease); }
  .installer-option input { position: absolute; inset-block-start: 50%; inset-inline-end: 16px; inline-size: 22px; block-size: 22px; margin: 0; margin-block-start: -11px; opacity: 0; cursor: inherit; }
  .installer-option::after { content: ""; grid-column: 3; grid-row: 1; inline-size: 22px; block-size: 22px; box-sizing: border-box; border-radius: 50%; border: 1.5px solid var(--bs-border-color); transition: border-color var(--os-motion-duration-fast), background var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast); }
  .installer-option > i { grid-column: 1; grid-row: 1; display: grid; place-items: center; inline-size: 44px; block-size: 44px; border-radius: var(--os-radius-lg, 12px); font-size: calc(var(--os-text-base) * 1.4); color: var(--bs-link-color, var(--bs-primary)); background: color-mix(in srgb, var(--bs-primary) 14%, transparent); border: 1px solid color-mix(in srgb, var(--bs-primary) 22%, transparent); transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast); }
  .installer-option-text { grid-column: 2; grid-row: 1; display: grid; gap: 3px; min-inline-size: 0; }
  .installer-option-text strong { color: var(--bs-heading-color, var(--bs-body-color)); font-weight: 650; line-height: 1.35; }
  .installer-option-text small { color: var(--bs-secondary-color); line-height: 1.45; }
  .installer-option-text small.installer-option-warning { color: var(--bs-warning); }
  .installer-option:hover:not(.disabled) { border-color: color-mix(in srgb, var(--bs-primary) 60%, var(--bs-border-color)); background: color-mix(in srgb, var(--bs-primary) 5%, var(--installer-card-bg)); transform: translateY(-1px); }
  .installer-option:active:not(.disabled) { transform: scale(.995); }
  :root:not([data-input-modality="pointer"]) .installer-option:has(input:focus-visible) { outline: 2px solid var(--bs-primary); outline-offset: 2px; }
  .installer-option.selected { border-color: var(--bs-primary); background: linear-gradient(135deg, color-mix(in srgb, var(--bs-primary) 14%, var(--bs-body-bg)), color-mix(in srgb, var(--bs-primary) 5%, var(--bs-body-bg))); box-shadow: 0 0 0 1px var(--bs-primary), 0 10px 32px color-mix(in srgb, var(--bs-primary) 22%, transparent); }
  .installer-option.selected::after { border-color: var(--bs-primary); background: radial-gradient(circle, var(--os-on-color, #fff) 0 4px, var(--bs-primary) 5px); box-shadow: 0 0 12px color-mix(in srgb, var(--bs-primary) 60%, transparent); }
  .installer-option.selected > i { background: var(--bs-primary); color: var(--os-on-color, #fff); border-color: transparent; }
  .installer-option.disabled { cursor: not-allowed; }
  /* The reason and "Check again" stay readable. */
  .installer-option.disabled > input, .installer-option.disabled > i, .installer-option.disabled strong { opacity: .55; }
  .installer-recommended { display: inline-flex; align-items: center; margin-inline-start: 8px; padding: 2px 9px; border-radius: var(--os-radius-pill); background: color-mix(in srgb, var(--bs-success) 15%, transparent); border: 1px solid color-mix(in srgb, var(--bs-success) 35%, transparent); color: var(--bs-success); font-size: var(--os-text-2xs); font-weight: 750; letter-spacing: .02em; vertical-align: 2px; }
  .installer-unavailable { border: 1px dashed var(--installer-card-border); border-radius: var(--os-radius-md); padding: 10px 16px; }
  .installer-unavailable summary { cursor: pointer; color: var(--bs-secondary-color); font-weight: 600; font-size: var(--os-text-sm); }
  .installer-unavailable summary:hover { color: var(--bs-body-color); }
  .installer-unavailable ul { margin: 8px 0 0; padding-inline-start: 18px; display: grid; gap: 6px; }
  .installer-unavailable li span { display: block; color: var(--bs-secondary-color); }

  /* Disk list, coexistence and reinstall panels. */
  .installer-disk-step { inline-size: 100%; box-sizing: border-box; display: grid; gap: 18px; }
  .installer-disks { display: grid; gap: 10px; }
  .installer-disk { display: grid; grid-template-columns: 44px minmax(0,1fr) auto; align-items: center; gap: 13px; padding: 13px; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); background: var(--installer-card-bg); transition: border-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
  .installer-disk:not(.disabled):hover { border-color: var(--bs-primary); transform: translateY(-1px); }
  .installer-disk.disabled { opacity: .62; }
  .installer-disk-icon { font-size: calc(var(--os-text-base) * 1.786); color: var(--bs-primary); text-align: center; }
  .installer-disk-main { min-inline-size: 0; display: grid; gap: 2px; }
  .installer-disk-main span, .installer-disk-main small { color: var(--bs-secondary-color); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .installer-disk-main small { color: var(--bs-warning); }
  .installer-disk-main small.installer-disk-free { color: var(--bs-success); }
  .installer-disk-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
  .installer-coexist-strategy, .installer-coexist-review { display: grid; gap: 16px; }
  .installer-column .installer-how-step .installer-coexist-strategy, .installer-flow .installer-coexist-strategy { border-radius: var(--os-radius-lg); }
  .installer-page .installer-flow .installer-coexist-strategy > div:first-child h2 { font-size: clamp(19px, 1.6vw, 24px); }
  .installer-coexist-slider { display: grid; gap: 8px; padding: 14px 16px; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); background: color-mix(in srgb, var(--bs-body-bg) 50%, transparent); }
  .installer-coexist-slider label { display: flex; justify-content: space-between; align-items: baseline; font-weight: 650; }
  .installer-coexist-slider label strong { color: var(--bs-link-color, var(--bs-primary)); font-size: calc(var(--os-text-base) * 1.214); font-variant-numeric: tabular-nums; }
  .installer-coexist-slider input[type="range"] { inline-size: 100%; accent-color: var(--bs-primary); }
  .installer-coexist-slider-labels { display: flex; justify-content: space-between; font-size: var(--os-text-xs); color: var(--bs-secondary-color); }
  .installer-coexist-shrink-toggle { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); cursor: pointer; }
  .installer-coexist-shrink-toggle input { accent-color: var(--bs-primary); inline-size: 18px; block-size: 18px; }
  .installer-manual, .installer-manual-review { display: grid; gap: 16px; }
  .installer-manual-review h3 { margin: 0 0 8px; font-size: var(--os-text-base); }
  .installer-manual-review ul { margin: 0; padding: 0; list-style: none; }
  .installer-manual-status { display: grid; gap: 10px; }
  .installer-partitions { margin: 0; padding: 0; list-style: none; display: grid; gap: 8px; }
  .installer-partition { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px; padding: 12px 14px; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); transition: border-color var(--os-motion-duration-fast), background var(--os-motion-duration-fast); }
  .installer-partition:hover { border-color: color-mix(in srgb, var(--bs-primary) 60%, var(--bs-border-color)); }
  .installer-partition[data-choice="use"] { border-color: var(--bs-primary); background: color-mix(in srgb, var(--bs-primary) 8%, transparent); }
  .installer-partition[data-choice^="format"] { border-color: var(--bs-warning); background: color-mix(in srgb, var(--bs-warning) 8%, transparent); }
  .installer-partition label { flex: 1 1 220px; min-inline-size: 0; display: grid; gap: 2px; overflow-wrap: anywhere; }
  .installer-partition small, .installer-partition-fixed { color: var(--bs-secondary-color); }
  .installer-partition select { flex: 0 1 auto; max-inline-size: 100%; }
  .installer-disk-usage-bar .segment.format, .installer-usage-dot.format { background: var(--bs-warning); }
  .installer-reinstall-mode { display: grid; gap: 14px; }
  .installer-reinstall-option { display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); cursor: pointer; transition: border-color var(--os-motion-duration-fast), background var(--os-motion-duration-fast); }
  .installer-reinstall-option:hover { border-color: color-mix(in srgb, var(--bs-primary) 60%, var(--bs-border-color)); }
  .installer-reinstall-option:has(input:checked) { border-color: var(--bs-primary); background: color-mix(in srgb, var(--bs-primary) 8%, transparent); }
  .installer-reinstall-option input { accent-color: var(--bs-primary); inline-size: 18px; block-size: 18px; margin-block-start: 2px; }
  .installer-reinstall-option p { margin: 2px 0 0; color: var(--bs-secondary-color); }
  .installer-disk-usage { display: grid; gap: 8px; }
  .installer-disk-usage-bar { display: flex; block-size: 14px; border-radius: var(--os-radius-pill); overflow: hidden; border: 1px solid var(--installer-card-border); background: var(--bs-tertiary-bg); }
  .installer-disk-usage-bar .segment { block-size: 100%; transition: inline-size var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
  .installer-disk-usage-bar .segment.used { background: var(--bs-secondary-color); opacity: .55; }
  .installer-disk-usage-bar .segment.appmage { background: linear-gradient(90deg, var(--bs-primary), color-mix(in srgb, var(--bs-primary) 70%, var(--os-icon-accent, #38bdf8))); }
  .installer-disk-usage-bar .segment.free { background: transparent; }
  .installer-disk-usage-legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-secondary-color); }
  .installer-usage-dot { display: inline-block; inline-size: 9px; block-size: 9px; border-radius: var(--os-radius-pill); margin-inline-end: 6px; vertical-align: middle; }
  .installer-usage-dot.used { background: var(--bs-secondary-color); opacity: .55; }
  .installer-usage-dot.appmage { background: var(--bs-primary); }
  .installer-usage-dot.free { border: 1px solid var(--bs-border-color); }

  /* Fields and forms. */
  .installer-password-field { position: relative; display: flex; }
  .installer-password-field input { padding-inline-end: 44px; }
  .installer-password-toggle { position: absolute; inset-inline-end: 4px; inset-block: 4px; inline-size: 36px; border: 0; border-radius: var(--os-radius-sm); background: transparent; color: var(--bs-secondary-color); cursor: pointer; display: grid; place-items: center; transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast); }
  .installer-password-toggle:hover { background: var(--os-hover-bg); color: var(--bs-body-color); }
  .installer-password-toggle:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
  .installer-account-keyboard { grid-column: 1 / -1; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: var(--os-text-sm); color: var(--os-text-secondary); }
  .installer-account-keyboard[hidden], [data-installer-keyboard-problem]:empty { display: none; }
  .installer-profile-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 18px; }
  .installer-column > .installer-flow > .installer-profile-form:not(.installer-card) { padding: clamp(16px, 2vw, 24px); border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-lg); background: var(--installer-card-bg); }
  .installer-field { display: grid; align-content: start; gap: 6px; } .installer-field.wide, .installer-form-actions.wide { grid-column: 1 / -1; }
  .installer-field > span { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; font-size: var(--os-text-sm); color: var(--bs-heading-color, var(--bs-body-color)); }
  .installer-field > span > i { color: var(--bs-link-color, var(--bs-primary)); }
  .installer-field small { color: var(--bs-secondary-color); font-size: var(--os-text-xs); }
  .installer-field input, .installer-field select { inline-size: 100%; min-block-size: 44px; box-sizing: border-box; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-md); padding-inline: 14px; background: color-mix(in srgb, var(--bs-body-color) 6%, var(--bs-body-bg)); color: var(--bs-body-color); font: inherit; transition: border-color var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast), background var(--os-motion-duration-fast); }
  .installer-field input:hover, .installer-field select:hover { border-color: color-mix(in srgb, var(--bs-primary) 45%, var(--bs-border-color)); }
  .installer-field input:focus, .installer-field select:focus { outline: none; border-color: var(--bs-primary); box-shadow: var(--os-focus-ring); background: color-mix(in srgb, var(--bs-primary) 5%, var(--bs-body-bg)); }
  .installer-form-actions { display: flex; justify-content: flex-end; gap: 10px; }
  .installer-inline-action { display: flex; justify-content: flex-end; margin-block-start: -12px; }


  /* Installing: the showcase fills the space, the real progress is pinned below it. */
  .installer-progress { display: flex; flex-direction: column; block-size: 100%; border-radius: var(--os-radius-lg); overflow: hidden; border: 1px solid var(--installer-card-border); box-shadow: var(--os-shadow-xl); }
  .installer-progress-carousel { flex: 1 1 auto; min-block-size: 0; position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; background-size: cover; background-position: center; transition: background-image var(--os-motion-duration-slow) var(--os-motion-easing-standard); padding: 24px; text-align: center; }
  .installer-progress-carousel::before { content: ""; position: absolute; inset: 0; background: linear-gradient(180deg, color-mix(in srgb, var(--os-scrim-color, #000) 5%, transparent) 0%, color-mix(in srgb, var(--os-scrim-color, #000) 55%, transparent) 100%); }
  .installer-progress-carousel-content { position: relative; z-index: 1; display: grid; justify-items: center; gap: 10px; max-inline-size: 560px; color: var(--os-on-color, #fff); text-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color, #000) 45%, transparent); }
  .installer-progress-carousel-content i { display: grid; place-items: center; inline-size: 64px; block-size: 64px; border-radius: var(--os-radius-xl, 18px); font-size: calc(var(--os-text-base) * 2); background: color-mix(in srgb, var(--os-on-color, #fff) 12%, transparent); border: 1px solid color-mix(in srgb, var(--os-on-color, #fff) 22%, transparent); backdrop-filter: blur(12px); }
  .installer-progress-carousel-content h3 { margin: 0; font-family: var(--os-font-display, inherit); font-size: clamp(22px, 2.2vw, 32px); letter-spacing: -.02em; }
  .installer-progress-carousel-content p { margin: 0; font-size: calc(var(--os-text-base) * 1.071); opacity: .92; line-height: 1.5; }
  .installer-progress-carousel > .installer-showcase-dots { position: relative; z-index: 1; }
  .installer-showcase-dots { display: flex; gap: 6px; }
  .installer-showcase-dots span { inline-size: 6px; block-size: 6px; border-radius: var(--os-radius-pill); background: color-mix(in srgb, var(--os-on-color, #fff) 40%, transparent); transition: inline-size var(--os-motion-duration-base) var(--installer-ease), background var(--os-motion-duration-base); }
  .installer-showcase-dots span.active { inline-size: 18px; background: var(--os-on-color, #fff); }
  .installer-progress-bottom { flex: 0 0 auto; display: grid; justify-items: center; gap: 8px; padding: 20px 24px 22px; background: color-mix(in srgb, var(--bs-body-bg) 92%, transparent); border-block-start: 1px solid var(--installer-card-border); }
  .installer-progress-heading { margin: 0; display: inline-flex; align-items: center; gap: 10px; font-weight: 700; font-size: var(--os-text-lg); color: var(--bs-heading-color, var(--bs-body-color)); }
  .installer-progress-heading .spinner-border { color: var(--bs-primary); }
  .installer-progress-standstill { margin: 0; max-inline-size: 60ch; text-align: center; color: var(--bs-body-color); }
  .installer-progress-bar-track { inline-size: min(100%, 560px); block-size: 8px; border-radius: var(--os-radius-pill); background: var(--bs-tertiary-bg); overflow: hidden; }
  .installer-progress-bar-fill { block-size: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--bs-primary), color-mix(in srgb, var(--bs-primary) 60%, var(--os-icon-accent, #38bdf8))); box-shadow: 0 0 12px color-mix(in srgb, var(--bs-primary) 60%, transparent); transition: inline-size var(--os-motion-duration-slow) var(--os-motion-easing-standard); }
  .installer-progress-step { margin: 0; font-size: calc(var(--os-text-base) * 0.964); text-align: center; font-variant-numeric: tabular-nums; }
  .installer-progress-step .installer-muted { display: block; margin-block-start: 2px; font-size: var(--os-text-xs); }
  .installer-progress-bottom > .installer-muted { margin: 0; font-size: var(--os-text-sm); text-align: center; }

  /* Done: a real modal layer above the whole page. */
  .installer-overlay { position: fixed; inset: 0; z-index: 50; display: grid; place-items: center; background: color-mix(in srgb, var(--os-scrim-color, #000) 60%, transparent); backdrop-filter: blur(10px); animation: installer-overlay-in var(--os-motion-duration-base) var(--os-motion-easing-standard); }
  @keyframes installer-overlay-in { from { opacity: 0; } to { opacity: 1; } }
  .installer-overlay-card { inline-size: min(92vw, 480px); box-sizing: border-box; display: grid; justify-items: center; gap: 14px; padding: 36px 32px 30px; text-align: center; border-radius: var(--os-card-radius); border: 1px solid var(--installer-card-border, var(--bs-border-color)); background: linear-gradient(180deg, color-mix(in srgb, var(--bs-success) 7%, var(--bs-secondary-bg)), var(--bs-secondary-bg) 40%); box-shadow: var(--os-shadow-xl); animation: installer-card-in var(--os-motion-duration-slow, 380ms) var(--os-motion-easing-decelerate, ease-out) both; }
  @keyframes installer-card-in { from { opacity: 0; transform: translateY(12px) scale(.97); } to { opacity: 1; transform: none; } }
  .installer-overlay-icon { display: grid; place-items: center; inline-size: 72px; block-size: 72px; border-radius: 50%; font-size: calc(var(--os-text-base) * 2.6); color: var(--bs-success); background: color-mix(in srgb, var(--bs-success) 14%, transparent); box-shadow: 0 0 0 8px color-mix(in srgb, var(--bs-success) 7%, transparent), 0 0 40px color-mix(in srgb, var(--bs-success) 30%, transparent); }
  .installer-overlay-card h2 { margin: 0; font-family: var(--os-font-display, inherit); font-size: calc(var(--os-text-base) * 1.714); letter-spacing: -.02em; color: var(--bs-heading-color, var(--bs-body-color)); }
  .installer-overlay-card > p { margin: 0; color: var(--bs-secondary-color); line-height: 1.5; }
  .installer-complete-removal { margin: 0; display: inline-flex; align-items: center; gap: 10px; padding: 10px 14px; border-radius: var(--os-radius-md); font-size: calc(var(--os-text-base) * 0.964); color: var(--bs-warning); background: color-mix(in srgb, var(--bs-warning) 10%, transparent); text-align: start; }
  .installer-complete-removal.is-safe { color: var(--bs-success); background: color-mix(in srgb, var(--bs-success) 10%, transparent); }
  .installer-complete-windows { inline-size: 100%; box-sizing: border-box; text-align: start; padding: 12px 16px; border-radius: var(--os-radius-md); border: 1px solid var(--installer-card-border, var(--bs-border-color)); background: color-mix(in srgb, var(--bs-body-bg) 50%, transparent); }
  .installer-complete-windows p { margin: 2px 0 6px; color: var(--bs-secondary-color); font-size: var(--os-text-sm); }
  .installer-complete-windows ul { margin: 0; padding-inline-start: 18px; max-block-size: 120px; overflow-y: auto; }
  .installer-complete-actions { inline-size: 100%; display: flex; justify-content: center; padding-block-start: 4px; }
  .installer-complete-actions .installer-button { min-inline-size: 180px; min-block-size: 44px; justify-content: center; font-weight: 650; }

  /* Buttons. */
  .installer-button, .installer-icon-button { display: inline-flex; align-items: center; gap: 8px; min-block-size: var(--os-button-height, 38px); padding-inline: 16px; border: 1px solid var(--bs-border-color); border-radius: var(--os-button-radius, var(--os-radius-sm)); background: var(--bs-tertiary-bg); color: var(--bs-body-color); font: inherit; cursor: pointer; transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-base), transform var(--os-motion-duration-fast); }
  .installer-icon-button { inline-size: 40px; padding: 0; justify-content: center; flex: 0 0 auto; }
  .installer-button:hover:not(:disabled), .installer-icon-button:hover { background: var(--os-hover-bg); border-color: color-mix(in srgb, var(--bs-primary) 50%, var(--bs-border-color)); }
  .installer-button:active:not(:disabled), .installer-icon-button:active { transform: scale(.97); }
  .installer-button:focus-visible, .installer-icon-button:focus-visible, .installer-back:focus-visible, .installer-link-button:focus-visible, .installer-try:focus-visible, .installer-network-row:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 2px; }
  .installer-button:disabled { opacity: .45; cursor: not-allowed; }
  .installer-button.primary { background: linear-gradient(180deg, color-mix(in srgb, var(--bs-primary) 88%, var(--os-on-color, #fff)), var(--bs-primary)); color: var(--os-on-color, #fff); border-color: var(--bs-primary); box-shadow: 0 6px 20px color-mix(in srgb, var(--bs-primary) 32%, transparent); }
  .installer-button.primary:hover:not(:disabled) { background: linear-gradient(180deg, color-mix(in srgb, var(--bs-primary) 78%, var(--os-on-color, #fff)), color-mix(in srgb, var(--bs-primary) 92%, var(--os-on-color, #fff))); border-color: var(--bs-primary); box-shadow: 0 8px 26px color-mix(in srgb, var(--bs-primary) 45%, transparent); }
  .installer-button.primary:disabled { box-shadow: none; }
  .installer-button.primary .bi-arrow-right { transition: transform var(--os-motion-duration-fast) var(--installer-ease); }
  .installer-button.primary:hover:not(:disabled) .bi-arrow-right { transform: translateX(3px); }
  .installer-back { border: 0; border-radius: var(--os-radius-sm); background: transparent; color: var(--bs-secondary-color); cursor: pointer; min-block-size: 40px; padding: 8px 12px; margin-inline-start: -12px; display: inline-flex; gap: 8px; align-items: center; font: inherit; font-weight: 600; transition: color var(--os-motion-duration-fast), background var(--os-motion-duration-fast); }
  .installer-back:hover:not(:disabled) { color: var(--bs-body-color); background: var(--os-hover-bg); }
  .installer-back:disabled { opacity: .45; cursor: not-allowed; }
  .installer-link-button { display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border: 1px solid transparent; border-radius: var(--os-button-radius); background: transparent; color: var(--bs-link-color, var(--bs-primary)); font: inherit; cursor: pointer; transition: background-color var(--os-motion-duration-fast), color var(--os-motion-duration-fast), transform var(--os-motion-duration-instant, 90ms); }
  .installer-link-button:hover:not(:disabled) { background: color-mix(in srgb, var(--bs-primary) 18%, transparent); color: var(--bs-link-hover-color, var(--bs-primary)); }
  .installer-link-button:active:not(:disabled) { transform: scale(.96); }
  .installer-link-button:disabled { opacity: .55; cursor: not-allowed; }
  /* The AppMage Account step: Sign in dominates; Not now stays quiet. */
  .installer-account-hero { display: grid; gap: 14px; justify-items: stretch; inline-size: 100%; box-sizing: border-box; text-align: start; }
  .installer-account-benefits { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
  .installer-account-benefits li { display: flex; align-items: center; gap: 12px; font-weight: 550; }
  .installer-account-benefits li > i { flex: 0 0 auto; inline-size: 1.4em; text-align: center; color: var(--bs-primary); font-size: 1.15em; }
  .installer-account-hero > .installer-muted { margin: 0; }
  .installer-account-hero > .installer-account-benefits + .installer-muted { padding-block-start: 12px; border-block-start: 1px solid var(--installer-card-border); }
  .installer-button.primary.installer-account-signin { inline-size: 100%; min-block-size: 52px; padding-inline: 28px; justify-content: center; gap: 10px; font-size: calc(var(--os-text-base) * 1.12); font-weight: 650; }
  .installer-account-signin .bi-box-arrow-up-right { font-size: .85em; opacity: .85; }
  /* Its words end on the column's end edge, as Back's start on its start edge. */
  .installer-navigation .installer-quiet-forward { margin-inline-end: -10px; }
  .installer-quiet-forward { color: var(--bs-secondary-color); font-weight: 550; }
  .installer-quiet-forward:hover:not(:disabled) { color: var(--bs-body-color); background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
  [dir="rtl"] .installer-page :is(.bi-arrow-right, .bi-arrow-left, .bi-chevron-right) { transform: scaleX(-1); }
  [dir="rtl"] .installer-button.primary:hover:not(:disabled) .bi-arrow-right { transform: scaleX(-1) translateX(3px); }

  /* Notices and states. */
  .installer-notice { display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px; border: 1px solid var(--installer-card-border, var(--bs-border-color)); border-radius: var(--os-radius-md); background: var(--installer-card-bg, var(--bs-secondary-bg)); }
  .installer-notice > i { font-size: calc(var(--os-text-base) * 1.3); color: var(--bs-link-color, var(--bs-primary)); line-height: 1.2; }
  .installer-notice.warning { border-color: color-mix(in srgb, var(--bs-warning) 45%, transparent); background: color-mix(in srgb, var(--bs-warning) 7%, var(--bs-secondary-bg)); }
  .installer-notice.danger { border-color: color-mix(in srgb, var(--bs-danger) 45%, transparent); background: color-mix(in srgb, var(--bs-danger) 7%, var(--bs-secondary-bg)); }
  .installer-notice.warning > i { color: var(--bs-warning); } .installer-notice.danger > i { color: var(--bs-danger); }
  .installer-notice > .installer-button { margin-inline-start: auto; align-self: center; flex: 0 0 auto; }
  /* Review's "Encrypt this computer" switch sits at the notice's end like a button. */
  .installer-notice > div { flex: 1 1 auto; min-inline-size: 0; } .installer-notice > input[role="switch"] { margin-inline-start: auto; align-self: center; flex: 0 0 auto; }
  .installer-encryption-switch { cursor: pointer; } .installer-notice > input[role="switch"]:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 2px; }
  .installer-notice--quiet { border-color: transparent; background: color-mix(in srgb, var(--bs-secondary-bg) 55%, transparent); }
  .installer-notice--quiet strong { font-size: var(--os-text-sm); }
  .installer-notice--quiet p { font-size: var(--os-text-sm); }
  .installer-review-list { display: grid; gap: 9px; } .installer-review-list > div { display: flex; align-items: center; gap: 9px; } .installer-review-list i { color: var(--bs-success); }
  .installer-loading, .installer-empty { padding: 28px; text-align: center; color: var(--bs-secondary-color); }
  .installer-loading .spinner-border { color: var(--bs-primary); margin-inline-end: 8px; vertical-align: middle; }
  .installer-muted { color: var(--bs-secondary-color); }
  .installer-column > .installer-plan > p.installer-muted { margin: 0; font-size: var(--os-text-sm); }
  .installer-security, .installer-persistence-state { display: flex; align-items: center; gap: 13px; padding: 14px 16px; border-radius: var(--os-radius-md); border: 1px solid color-mix(in srgb, var(--bs-success) 30%, transparent); background: color-mix(in srgb, var(--bs-success) 7%, var(--bs-secondary-bg)); }
  .installer-security i, .installer-persistence-state > i { color: var(--bs-success); font-size: calc(var(--os-text-base) * 1.5); }
  .installer-persistence-state div { display: grid; gap: 3px; } .installer-persistence-state span { color: var(--bs-secondary-color); }

  /* What comes with you. */
  .installer-carry-toggle { inline-size: 20px; block-size: 20px; accent-color: var(--bs-primary); cursor: pointer; }
  /* Review's "Comes with you" (ComesWithYou.js): one full-width row; Change opens the choices in place,
     one line each, so Review still fits the window without scrolling. */
  .installer-summary > div.installer-summary-carry.installer-summary-carry { grid-column: 1 / -1; border-inline-end: 0; border-block-end: 0; }
  .installer-summary-carry > dd { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 10px; }
  .installer-summary-carry > dd > span { flex: 1 1 18em; min-inline-size: 0; }
  .installer-summary > div.installer-summary-carry.is-open { display: flex; flex-wrap: wrap; align-items: baseline; padding-block: 8px 10px; gap: 6px 10px; }
  .installer-summary-carry.is-open > dt { flex: 1 1 auto; } .installer-summary-carry.is-open > :is(.installer-carry-panel, .installer-carry-warning) { flex: 1 0 100%; }
  .installer-summary-carry.is-open > dd > span { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  /* Flex, not grid, from the panel down to each row: WebKitGTK sized these nested grid rows from a
     near-zero width (each row hundreds of pixels tall, the text at the top), which drew the
     opened panel blank on the live VM (seen 2026-12-16). No scroll box of its own:
     the page scrolls. */
  .installer-summary div.installer-carry-panel { grid-column: 1 / -1; display: flex; flex-direction: column; gap: 6px; padding: 0; border: 0; }
  /* Review fits the window without page scrolling at 1078×860 and 760 wide: its
     summary, notices and the coexist/reinstall details are compact, and the details sit inside
     Review's card rather than in a second card of their own. */
  [data-testid="installer-review-step"] .installer-summary > div:not(.installer-summary-carry) { padding-block: 8px; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; }
  [data-testid="installer-review-step"] { gap: 8px; }
  [data-testid="installer-review-step"] > .installer-plan { padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; gap: 8px; }
  [data-testid="installer-review-step"] .installer-notice { padding: 8px 12px; gap: 10px; }
  [data-testid="installer-review-step"] .installer-notice p { margin-block-start: 2px; line-height: 1.4; }
  [data-testid="installer-review-step"] .installer-review-list { gap: 4px; }
  .installer-carry-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); overflow: hidden; }
  .installer-carry-row { display: flex; align-items: center; gap: 10px; padding: 3px 12px; min-block-size: 26px; box-sizing: border-box; font-weight: 500; }
  .installer-carry-row > i { flex: 0 0 20px; } .installer-carry-row > :is(span, label) { flex: 1 1 auto; } .installer-carry-row > input { flex: 0 0 auto; }
  .installer-carry-row + .installer-carry-row { border-block-start: 1px solid var(--installer-card-border); }
  .installer-carry-row > i { display: block; inline-size: auto; block-size: auto; padding: 0; background: none; color: var(--bs-link-color, var(--bs-primary)); text-align: center; line-height: 1; }
  .installer-carry-row > :is(span, label) { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 8px; min-inline-size: 0; cursor: default; } .installer-carry-row > label { cursor: pointer; }
  .installer-carry-row strong { font-weight: 600; }
  .installer-carry-row small { color: var(--bs-secondary-color); font-size: var(--os-text-xs); font-weight: 400; overflow-wrap: anywhere; }
  .installer-carry-region { margin: 0; display: flex; flex-direction: column; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-md); overflow: hidden; }
  .installer-summary .installer-carry-region > div.installer-summary-region { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; padding: 3px 12px; border: 0; }
  .installer-summary .installer-carry-region > div.installer-summary-region > dt { flex: 0 0 min(13em, 40%); } .installer-summary .installer-carry-region > div.installer-summary-region > dd { flex: 1 1 12em; min-inline-size: 0; }
  .installer-summary .installer-carry-region > div.installer-summary-region + div.installer-summary-region { border-block-start: 1px solid var(--installer-card-border); }
  .installer-carry-region dd { font-weight: 500; }
  .installer-summary-carry .installer-summary-change { min-block-size: 0; padding-block: 0; line-height: 1.3; }
  .installer-carry-apps { margin: 0; font-size: var(--os-text-xs); }
  .installer-notice .installer-key-changed { margin: 2px 0 0; font-weight: 650; color: var(--bs-warning-text-emphasis, var(--bs-body-color)); }
  .installer-carry-warning { grid-column: 1 / -1; margin: 6px 0 0; display: flex; gap: 8px; align-items: baseline; color: var(--bs-warning-text-emphasis, var(--bs-body-color)); font-size: var(--os-text-xs); font-weight: 500; }

  /* Review. */
  .installer-summary { margin: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-lg); background: var(--installer-card-bg); overflow: hidden; }
  .installer-summary div { padding: 14px 18px; display: grid; gap: 3px; min-inline-size: 0; border-block-end: 1px solid var(--installer-card-border); }
  .installer-summary div:nth-child(odd) { border-inline-end: 1px solid var(--installer-card-border); }
  .installer-summary div:nth-last-child(1), .installer-summary div:nth-last-child(2):nth-child(odd) { border-block-end: 0; }
  .installer-summary div:last-child:nth-child(odd) { grid-column: 1 / -1; border-inline-end: 0; }
  .installer-summary dt { color: var(--bs-secondary-color); font-size: var(--os-text-xs); font-weight: 600; letter-spacing: .02em; } .installer-summary dd { margin: 0; font-weight: 650; color: var(--bs-heading-color, var(--bs-body-color)); overflow-wrap: anywhere; }

  /* First-run screens: welcome, network, account, Try or Install. */
  .installer-welcome { display: grid; gap: clamp(18px, 3vh, 30px); padding-block: 4px; }
  .installer-welcome-note { margin: 0; color: var(--bs-secondary-color); font-size: var(--os-text-base); text-align: center; }
  .installer-welcome-intro { justify-items: center; text-align: center; padding-block: 24px; }
  .installer-welcome-highlights { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; inline-size: min(100%, 720px); }
  .installer-welcome-highlights > div { display: grid; justify-items: center; gap: 6px; padding: 18px 14px; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); background: color-mix(in srgb, var(--bs-body-bg) 60%, transparent); text-align: center; }
  .installer-welcome-highlights i { font-size: calc(var(--os-text-base) * 1.571); color: var(--bs-primary); }
  .installer-welcome-highlights strong { font-size: var(--os-text-base); }
  .installer-welcome-highlights span { font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-secondary-color); line-height: 1.4; }
  .installer-welcome-actions { display: flex; gap: 14px; }
  .installer-welcome-choice { flex: 1 1 0; min-block-size: 48px; font-size: calc(var(--os-text-base) * 1.071); }
  .installer-network-list { display: grid; gap: 0; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-lg); background: var(--installer-card-bg); overflow: hidden; }
  .installer-network-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-block-end: calc(var(--installer-gap) * -1 + 8px); }
  .installer-network-toolbar strong { flex: 1; min-inline-size: 0; font-size: var(--os-text-sm); color: var(--bs-secondary-color); text-transform: uppercase; letter-spacing: .08em; }
  .installer-network-sign-in { align-items: center; border-color: color-mix(in srgb, var(--bs-warning) 55%, transparent); }
  .installer-network-sign-in > span { flex: 1; min-inline-size: 0; }
  .installer-network-sign-in > i { color: var(--bs-warning); }
  .installer-network-row { display: grid; grid-template-columns: 22px minmax(0,1fr) auto auto; align-items: center; gap: 12px; padding: 13px 16px; border: 0; border-radius: 0; background: transparent; color: var(--bs-body-color); font: inherit; cursor: pointer; text-align: start; transition: background var(--os-motion-duration-fast); }
  .installer-network-row + .installer-network-row { border-block-start: 1px solid var(--installer-card-border); }
  .installer-network-row.connecting { background: color-mix(in srgb, var(--bs-primary) 8%, transparent); }
  .installer-network-row small { color: var(--bs-secondary-color); font-size: var(--os-text-xs); }
  .installer-network-row:hover:not(:disabled) { background: color-mix(in srgb, var(--bs-primary) 8%, transparent); }
  .installer-network-row:disabled { opacity: .55; cursor: not-allowed; }
  .installer-network-row.connected { background: color-mix(in srgb, var(--bs-success) 7%, transparent); }
  .installer-network-row i:first-child { color: var(--bs-link-color, var(--bs-primary)); font-size: calc(var(--os-text-base) * 1.214); }
  .installer-network-row .bi-lock-fill, .installer-network-row .bi-chevron-right { color: var(--bs-secondary-color); }
  .installer-network-row .bi-check-lg { color: var(--bs-success); }
  .installer-network-list > .installer-empty { padding: 22px; }
  /* The network page: one card like the other first-run pages; the list inside it is not a second card. */
  .installer-network-card { display: grid; gap: var(--installer-gap); }
  .installer-network-card .installer-network-list { border-radius: var(--os-radius-md); background: transparent; box-shadow: none; }
  .installer-secondary-actions { inline-size: 100%; justify-self: center; display: grid; gap: 14px; }
  .installer-try { position: relative; inline-size: 100%; min-block-size: 96px; box-sizing: border-box; border: 1px solid var(--installer-card-border); border-radius: var(--os-radius-lg); background: var(--installer-card-bg); color: var(--bs-body-color); font: inherit; cursor: pointer; padding: 20px 22px; display: grid; grid-template-columns: 48px minmax(0,1fr) auto; gap: 18px; align-items: center; text-align: start; transition: border-color var(--os-motion-duration-fast) var(--installer-ease), background var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-base) var(--installer-ease), transform var(--os-motion-duration-base) var(--installer-ease); }
  .installer-try:disabled { opacity: .55; cursor: not-allowed; transform: none; }
  .installer-try > i:first-child { display: grid; place-items: center; inline-size: 48px; block-size: 48px; border-radius: var(--os-radius-xl, 14px); font-size: calc(var(--os-text-base) * 1.6); color: var(--bs-link-color, var(--bs-primary)); background: color-mix(in srgb, var(--bs-primary) 14%, transparent); border: 1px solid color-mix(in srgb, var(--bs-primary) 24%, transparent); transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast); }
  .installer-try > i:last-child { color: var(--bs-secondary-color); transition: transform var(--os-motion-duration-fast) var(--installer-ease), color var(--os-motion-duration-fast); }
  .installer-try > span { display: grid; gap: 5px; min-inline-size: 0; }
  .installer-try strong { font-size: var(--os-text-lg); color: var(--bs-heading-color, var(--bs-body-color)); }
  .installer-try small { color: var(--bs-secondary-color); font-size: var(--os-text-sm); line-height: 1.5; }
  .installer-try:hover:not(:disabled) { border-color: color-mix(in srgb, var(--bs-primary) 70%, var(--bs-border-color)); background: color-mix(in srgb, var(--bs-primary) 7%, var(--installer-card-bg)); box-shadow: var(--os-shadow-lg); transform: translateY(-2px); }
  .installer-try:hover:not(:disabled) > i:last-child { color: var(--bs-link-color, var(--bs-primary)); transform: translateX(3px); }
  [dir="rtl"] .installer-try:hover:not(:disabled) > i:last-child { transform: scaleX(-1) translateX(3px); }
  .installer-try:hover:not(:disabled) > i:first-child { background: var(--bs-primary); color: var(--os-on-color, #fff); }
  .installer-try:active:not(:disabled) { transform: scale(.99); }
  /* Try or Install: two equal hero cards. */
  .installer-hero-choices { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: clamp(14px, 1.6vw, 22px); }
  .installer-hero-choice { min-block-size: clamp(200px, 30vh, 280px); grid-template-columns: minmax(0, 1fr) auto; grid-template-rows: auto 1fr; align-items: start; align-content: stretch; gap: 18px; padding: clamp(22px, 2.4vw, 32px); }
  .installer-hero-choice > i:first-child { grid-column: 1; grid-row: 1; inline-size: 60px; block-size: 60px; border-radius: var(--os-radius-xl, 18px); font-size: calc(var(--os-text-base) * 2); }
  .installer-hero-choice > span { grid-column: 1 / -1; grid-row: 2; align-self: start; gap: 8px; padding-block-start: clamp(8px, 2vh, 24px); }
  .installer-hero-choice > i:last-child { grid-column: 2; grid-row: 1; align-self: start; font-size: var(--os-text-lg); }
  .installer-hero-choice strong { font-family: var(--os-font-display, inherit); font-size: clamp(20px, 1.7vw, 26px); letter-spacing: -.015em; }
  .installer-hero-choice small { font-size: var(--os-text-base); }
  .installer-hero-choice--primary { border-color: color-mix(in srgb, var(--bs-primary) 55%, var(--bs-border-color)); background: linear-gradient(150deg, color-mix(in srgb, var(--bs-primary) 20%, var(--bs-body-bg)), color-mix(in srgb, var(--bs-primary) 5%, var(--bs-body-bg)) 70%); }
  .installer-hero-choice--primary > i:first-child { background: var(--bs-primary); color: var(--os-on-color, #fff); box-shadow: 0 8px 24px color-mix(in srgb, var(--bs-primary) 45%, transparent); }

  /* Narrow windows (down to about 800 px) and small heights. */
  /* (after the heading rules, so it wins) The Language, region and time subtitle on one line where it fits. */
  .installer-page.installer-page--region section.installer-region-card > .installer-heading > p:not(.installer-eyebrow) { max-inline-size: none; }
  @media (max-width: 1100px) { .installer-steps li:not(.current) .installer-step-label { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; } }
  /* Full-width column: the footer keeps the same scrollbar gutter as the page above it, so Back and
     Continue stay on the column's edges. */
  @media (max-width: 860px) { .installer-page { --installer-column: 100%; } .installer-page:not(.installer-page--first-run) .installer-navigation { overflow: hidden; scrollbar-gutter: stable both-edges; } .installer-hero-choice { min-block-size: 180px; } }
  @media (max-width: 680px) { .installer-topbar { grid-template-columns: 1fr auto; } .installer-brand { display: none; } .installer-context { justify-content: flex-start; } .installer-hero-choices { grid-template-columns: 1fr; } .installer-disk { grid-template-columns: 38px minmax(0,1fr); } .installer-disk .installer-button { grid-column: 1 / -1; inline-size: 100%; } .installer-summary { grid-template-columns: 1fr; } .installer-summary div:nth-child(odd) { border-inline-end: 0; } .installer-button.primary.installer-account-signin { inline-size: 100%; } }
  @media (max-width: 620px) { .installer-profile-form { grid-template-columns: 1fr; } .installer-field.wide, .installer-form-actions.wide { grid-column: auto; } }
  @media (max-height: 640px) { .installer-hero-choice { min-block-size: 160px; } .installer-topbar { min-block-size: 52px; } }
  @media (prefers-reduced-motion: reduce) {
    .installer-page *, .installer-page *::before, .installer-page *::after, .installer-overlay, .installer-overlay * { animation-duration: 1ms !important; animation-iteration-count: 1 !important; transition-duration: 1ms !important; }
    .installer-option:hover:not(.disabled), .installer-try:hover:not(:disabled) { transform: none; }
  }
`;
