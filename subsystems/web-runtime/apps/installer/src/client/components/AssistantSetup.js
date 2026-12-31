// What the Assistant may set in the installer: language, keyboard, time zone, formats, what comes
// along, and moving between the pages. Never the way to install, partitions, space, encryption, the
// account, the plan or the installation: those are the person's own presses (data-human-only, and
// InstallerRpc create*/execute* are agent: false). A change to something a plan holds takes the plan
// away and shows Your account again, so the person makes the new plan and sees the new Review.
import { cachedTimezoneTable } from "@appmage/app-sdk/timezone-picker";
import { suggestInstallerTimezone } from "./TimezonePicker.js";
import { suggestInstallerFormats } from "./FormatsPicker.js";
import { filesCarryable, signInCarryReason } from "./ComesWithYou.js";
import { rememberRegionConfirmed, regionOf, sameRegion } from "./BeforeYouStart.js";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Nothing is being asked, planned or installed right now. */
export const assistantMayChange = app => Boolean(app._installerLoaded && app.status?.available === true && !app.busy && !app._confirming
  && !app.installComplete && !app.resumedExecution && !app.portableExecution);

/** The plan no longer matches what was set: the person continues from Your account. */
function dropPlan(app) {
  const reviewed = app.view === "review";
  if (!app.plan && !reviewed) return;
  app.plan = null;
  app.planNotice = "";
  if (reviewed) toAccount(app);
}

function toAccount(app) {
  app.view = "who";
  app.returnView = null;
  app.assistantNotice = app.t("The Assistant changed something you had reviewed. Select Continue to look through it again.");
}

const knownZone = zone => {
  const rows = cachedTimezoneTable();
  if (rows) return zone === "UTC" || rows.some(row => row.zone === zone);
  if (!/^(UTC|[A-Za-z]+(\/[A-Za-z0-9_+-]+)+)$/u.test(zone)) return false;
  try { return Boolean(new Intl.DateTimeFormat("en", { timeZone: zone })); } catch { return false; }
};

/** Every value is checked before the first one is set. */
export async function setRegion(app, input) {
  if (!Object.keys(input).length) refuse("NOTHING_CHOSEN", "Name what to set.");
  const { profile } = app;
  const language = input.language === undefined ? null
    : app.languages().find(entry => entry.code === input.language || entry.locale === input.language) || refuse("LOCALE_INVALID", "This language is not offered here.");
  const code = input.keyboard ?? (input.keyboardVariant === undefined ? undefined : profile.keyboard);
  const layout = code === undefined ? null : app.keyboardChoices().find(entry => entry.code === code) || refuse("LOCALE_INVALID", "This keyboard is not offered here.");
  if (input.keyboardVariant && !layout.variants.some(entry => entry.code === input.keyboardVariant)) refuse("LOCALE_INVALID", "This keyboard has no such variant.");
  if (input.timezone !== undefined && !knownZone(input.timezone)) refuse("TIMEZONE_INVALID", "This time zone is not known.");
  if (input.formats !== undefined && !(app.formatLocales || [profile.formats]).includes(input.formats)) refuse("LOCALE_INVALID", "These formats are not available here.");
  const before = regionOf(profile);
  if (language) {
    profile.language = language.locale;
    app.appClient?.tx?.setLanguage?.(language.code)?.catch?.(() => {});
  }
  if (layout) { profile.keyboard = layout.code; profile.keyboardVariant = input.keyboardVariant || ""; }
  if (language || layout) app.applyLanguageAndKeyboard();
  if (language) await app.loadKeyboards();
  if (input.timezone !== undefined) { profile.timezone = input.timezone; app.timezoneChosen = true; app.timezoneSuggested = false; }
  else if (language || layout) await suggestInstallerTimezone(app);
  if (input.formats !== undefined) { profile.formats = input.formats; app.formatsChosen = true; app.formatsFallback = ""; }
  else suggestInstallerFormats(app);
  if (profile.timezone !== before.timezone) app.applyTimezone();
  if (profile.formats !== before.formats) app.applyFormats();
  // The answer comes once this session uses the values, not while they are still being saved.
  await Promise.all([app.keyboardApplied, app._localeWrites]);
  if (!sameRegion(before, regionOf(profile))) dropPlan(app);
  // Your account keeps what is being typed there; nothing of the region shows on it.
  if (app.view !== "who" || app.assistantNotice) app.render();
  return { region: regionOf(profile), keyboardWorks: !app.keyboardProblem };
}

export function setCarry(app, input) {
  if (!Object.keys(input).length) refuse("NOTHING_CHOSEN", "Name what to set.");
  const keep = app.isKeepChoice();
  if ((input.files !== undefined || input.settings !== undefined) && (keep || app.isPortableChoice())) refuse("NOT_OFFERED", "This way to install takes no files or settings along.");
  if (input.files === true && app.carrySummary && !filesCarryable(app.carrySummary)) refuse("CARRY_TOO_LARGE", "There are no files that can be taken along, or they are too big.");
  if (input.keepSignedIn !== undefined && (!app.account?.signedIn || signInCarryReason({ keep }))) refuse("NOT_OFFERED", "There is no sign-in that can be taken along.");
  const before = JSON.stringify([app.carry, app.keepSignedIn]);
  if (input.files !== undefined) app.carry.files = input.files;
  if (input.settings !== undefined) app.carry.settings = input.settings;
  if (input.keepSignedIn !== undefined) app.keepSignedIn = input.keepSignedIn;
  if (JSON.stringify([app.carry, app.keepSignedIn]) !== before) { dropPlan(app); app.render(); }
  return { files: app.carry.files, settings: app.carry.settings, keepSignedIn: app.keepSignedIn };
}

/** Language, region and time was opened from Review: back there only with the plan the person saw. */
function leaveChangePage(app) {
  if (app.returnView === "review" && !(app.plan && sameRegion(app._planRegion, regionOf(app.profile)))) { app.plan = null; toAccount(app); }
  else { app.view = app.returnView; app.returnView = null; }
  app.render();
  return { view: app.view };
}

/** Pages Continue may leave for the Assistant. How to install, Your account and Review end with the
 *  person's own decision, and Not now without an account asks the person. */
export const mayContinue = app => app.view === "language" || (app.view === "network" && !app.network?.connecting)
  || (app.view === "account" && Boolean(app.account?.signedIn));

export function goOn(app) {
  if (app.view === "network") app.leaveNetworkStep();
  else if (app.view === "account") app.leaveAccountStep();
  else {
    rememberRegionConfirmed();
    if (app.returnView) return leaveChangePage(app);
    if (app.firstRun) app.afterFirstLanguage();
    else { app.view = "how"; app.render(); }
  }
  return { view: app.view };
}

export function goBack(app) {
  if (app.view === "language") return leaveChangePage(app);
  app.view = app.backTarget();
  app.render();
  return { view: app.view };
}
