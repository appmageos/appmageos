import { escapeHtml } from "@appmage/app-sdk";
// App Center's store screens. MyCreationsView is the "My creations" tab: the person's
// AppMage Account and what they built, each as a card with where it is in the store; PublishFlow
// is the publish dialog (review what will be sent, send it with progress, then the result).
// StoreDetailsSection adds a store app's permissions, rating, reviews (with the publisher's
// replies), the person's own rating and review, reports and an update that stops to ask when the
// new version wants more permissions.
//
// Redesigned 2026-12-08 (reported: the publish UI was crude, and clicking Publish on Aquarium
// seemed to do nothing). What went wrong before, and the rules now:
//   - Publish opened an unlabelled inline form, and every result -- progress, success, refusal --
//     went only to App Center's status line, which sits at the top of the scrolled list: with the
//     creation further down, nothing visible happened. Now every action answers where it was
//     pressed: the publish dialog shows progress and then the result or the reason with the next
//     step; card actions show progress on the button and a notice on the card.
//   - The state came from matching the person's submissions by id and nothing else, so a creation
//     whose id another account had published (Aquarium) looked unpublished. The state now comes
//     from the server (AppStoreRpc.creations: the store's own records, StoreCreationState.js).
//   - No raw ids or JSON are shown; dialogs are the OS's (confirm/prompt/destructive) and progress
//     is the shared runWithProgress (core/ProgressAction.js).

/**
 * Who published a store listing, as App Center shows it on the card and the details page
 * (2026-12-16: the publisher's name must show in the store). The store's own placeholder,
 * "Publisher", stands only when the publisher has no name; non-store records have none.
 */
export function storePublisher(record, t = (s) => s) {
  if (record?.provider !== "store") return "";
  return String(record.publisher || "").trim() || t("Publisher");
}

/** One chip per store state (StoreCreationState.js STORE_STATES); `versioned` when a version is known. */
export const CREATION_CHIPS = Object.freeze({
  draft: { label: "Not published", icon: "circle", tone: "neutral" },
  // Published from another store account (often the person's own earlier one): named when the store says whose.
  taken: { label: "Published by another account", owned: "Published by {owner}", icon: "person-lock", tone: "warning" },
  checking: { label: "Checking", versioned: "Checking v{version}", icon: "hourglass-split", tone: "info" },
  "in-review": { label: "Waiting for review", versioned: "v{version} waiting for review", icon: "hourglass-split", tone: "info" },
  approved: { label: "Approved", versioned: "v{version} approved", icon: "check-circle", tone: "info" },
  "changes-requested": { label: "Changes requested", icon: "pencil-square", tone: "warning" },
  rejected: { label: "Not accepted", icon: "x-octagon", tone: "danger" },
  published: { label: "Published", versioned: "Published v{version}", icon: "check-circle-fill", tone: "success" },
  pulled: { label: "Taken down", icon: "slash-circle", tone: "danger" },
  withdrawn: { label: "Withdrawn", icon: "arrow-counterclockwise", tone: "neutral" },
});

/** The sentence under the chip: where it is and what happens next. */
const NOTES = Object.freeze({
  draft: "Not in the store yet.",
  "draft-signed-out": "Sign in with your AppMage Account to publish it.",
  taken: "This id is in the store under another account ({owner}). Sign in with that account to update it, or give your creation a new id.",
  "taken-unknown": "This id is in the store under another account. Sign in with that account to update it, or give your creation a new id.",
  checking: "The store is checking version {version}.",
  "in-review": "Version {version} is waiting for a store reviewer. You'll see the decision here.",
  approved: "Version {version} was approved and is being published.",
  "changes-requested": "The reviewer asked for changes to version {version}.",
  rejected: "Version {version} was not accepted. See what to fix.",
  published: "Version {version} is live in the AppMageOS store.",
  "published-update": "Version {live} is live. Version {version} is with the store.",
  pulled: "The store took it down.",
  withdrawn: "You withdrew version {version}. Publish again when it's ready.",
});

/** What each action is called, its icon, and whether it is the destructive kind. */
export const CREATION_ACTIONS = Object.freeze({
  publish: { label: "Publish", icon: "cloud-arrow-up" },
  "publish-again": { label: "Publish again", icon: "cloud-arrow-up" },
  "publish-update": { label: "Publish an update", icon: "cloud-arrow-up" },
  "view-in-store": { label: "View in store", icon: "shop" },
  "view-status": { label: "View status", icon: "clock-history" },
  "view-review": { label: "View review", icon: "clipboard-check" },
  "fix-issues": { label: "Fix issues", icon: "wrench-adjustable" },
  "fix-with-assistant": { label: "Fix with the Assistant", icon: "stars" },
  withdraw: { label: "Withdraw", icon: "arrow-counterclockwise" },
  appeal: { label: "Appeal the decision", icon: "megaphone" },
  "update-listing": { label: "Update store screenshots", icon: "images" },
  "delete-project": { label: "Delete project", icon: "trash", danger: true },
  "sign-in": { label: "Sign in to publish", icon: "box-arrow-in-right" },
});

/**
 * The store's review report in words ("I don't see any review report by the AI").
 * The same words as the portal's Store apps page and operator console (OSPortal storeReviewReport.js).
 */
export const REVIEW_VERDICTS = Object.freeze({
  passed: { label: "Passed the review", icon: "patch-check", tone: "success" },
  "needs-person": { label: "A store reviewer decides", icon: "person-check", tone: "warning" },
  "not-accepted": { label: "Not accepted", icon: "x-octagon", tone: "danger" },
  incomplete: { label: "Not fully reviewed", icon: "exclamation-circle", tone: "neutral" },
});
export const REVIEW_CHECKS = Object.freeze({
  security: "Security and permissions", privacy: "Privacy", content: "Content policy", functionality: "Works and launches", listing: "Store listing",
});
export const REVIEW_RESULTS = Object.freeze({
  pass: { label: "Passed", icon: "check-circle", tone: "success" },
  warning: { label: "Needs a look", icon: "exclamation-triangle", tone: "warning" },
  fail: { label: "Problem", icon: "x-circle", tone: "danger" },
  "not-checked": { label: "Not checked", icon: "dash-circle", tone: "neutral" },
});
const REVIEW_SEVERITIES = Object.freeze({ low: "Low severity", medium: "Medium severity", high: "High severity" });

const KINDS = Object.freeze({
  app: { label: "App", icon: "grid" }, web: { label: "Web app", icon: "globe2" }, theme: { label: "Theme", icon: "palette" },
  widget: { label: "Widget", icon: "columns-gap" }, applet: { label: "Panel applet", icon: "layout-text-sidebar-reverse" },
  experience: { label: "Experience", icon: "badge-3d" },
});

/** Groups, in the order shown. */
const GROUPS = Object.freeze([
  { title: "Needs your attention", states: ["rejected", "changes-requested", "pulled", "taken"] },
  { title: "With the store", states: ["checking", "in-review", "approved"] },
  { title: "In the store", states: ["published"] },
  { title: "Not published yet", states: ["draft", "withdrawn"] },
]);

/** Why publishing did not happen, by the server's code: what it means and what to do. */
export const PUBLISH_FAILURES = Object.freeze({
  STORE_SIGN_IN_REQUIRED: { text: "You're not signed in to the store, or the sign-in has ended.", next: "Sign in with your AppMage Account, then publish again.", action: "sign-in" },
  ID_TAKEN: { text: "This id is already in the AppMageOS store under another account.", next: "Sign in with the account that published it to update it, or give your creation a new id." },
  ALREADY_WAITING: { text: "A version of it is still with the store.", next: "Wait for its review, or withdraw it, before you send another version." },
  SYSTEM_ID: { text: "Ids starting with org.appmage. or com.appmage. are reserved for AppMageOS.", next: "Give it its own id below, then publish.", action: "change-id" },
  INVALID_ID: { text: "The store can't accept this id.", next: "An app's id has three parts, like local.me.WaterTracker. Change it below.", action: "change-id" },
  ID_IN_USE: { text: "Another of your creations or apps already uses that id.", next: "Pick another id." },
  NOT_INSTALLED: { text: "It isn't installed on this computer, so its window can't be opened for a picture.", next: "Install it here (this runs its check), or add your own screenshots.", action: "install" },
  DESCRIPTION_MISSING: { text: "The store listing needs a description.", next: "Say what it does in a sentence or two." },
  SCREENSHOTS_MISSING: { text: "The store listing needs at least one screenshot.", next: "Take screenshots of it, or add your own (the store recommends 3 to 5)." },
  INVALID_SCREENSHOT: { text: "Screenshots must be PNG or JPEG pictures.", next: "Pick a PNG or JPEG file." },
  SCREENSHOT_TOO_LARGE: { text: "That picture is larger than 1 MiB.", next: "Pick a smaller picture." },
  TOO_MANY_SCREENSHOTS: { text: "A listing has at most 5 screenshots.", next: "Remove one first." },
  SCREENSHOTS_NEEDED: { text: "The store listing needs at least one screenshot and none could be taken.", next: "Run its check (it takes the screenshots), or open it so a picture can be taken, then publish again." },
  CHECK_FAILED: { text: "The run check found problems, so nothing was sent.", next: "Fix what it found (the Assistant can), then publish again." },
  REVIEW_FINDINGS: { text: "The AI review found problems, so nothing was sent.", next: "Fix what it found (the Assistant can), then publish again." },
  STORE_UNREACHABLE: { text: "The AppMageOS store could not be reached.", next: "Check the network and try again." },
  STORE_UNAVAILABLE: { text: "The AppMageOS store didn't answer properly.", next: "Try again in a moment." },
  UPLOAD_KEY_REVOKED: { text: "This computer's publisher key was revoked in the store.", next: "Ask the store for a key reset, then publish again." },
  KEY_TAKEN: { text: "The store says this computer's publisher key for this account belongs to another publisher.", next: "Set up a new key for this account on this computer, then send it again. The old key is kept, so apps installed from it keep working.", action: "new-key" },
  SIGN_IN_AS_OWNER: { text: "This key belongs to another store account.", next: "Sign in with that account to revoke it." },
  KEYRING_LOCKED: { text: "Your Wallet is locked, so the publisher key can't be used.", next: "Unlock it in Wallet, then try again." },
  PUBLISHER_SUSPENDED: { text: "Your publisher account is suspended.", next: "Contact the AppMageOS store team." },
  NOT_FOUND: { text: "This project has nothing to publish.", next: "Open it in Projects and check it has a creation." },
});

const stars = (value, max = 5) => Array.from({ length: max }, (_, i) => `<i class="bi bi-star${i < Math.round(Number(value) || 0) ? "-fill" : ""}" aria-hidden="true"></i>`).join("");
const ORDER = GROUPS.flatMap((g) => g.states);

/** The chip for a creation's store state: { state, tone, icon, text } (text translated). */
export function chipFor(store, t, { owner = null } = {}) {
  const state = CREATION_CHIPS[store?.state] ? store.state : "draft";
  const chip = CREATION_CHIPS[state];
  const text = owner && chip.owned ? t(chip.owned, { owner }) : store?.version && chip.versioned ? t(chip.versioned, { version: store.version }) : t(chip.label);
  return { state, tone: chip.tone, icon: chip.icon, text };
}

/** The sentence under the chip for a creation (translated). */
export function noteFor(creation, { signedIn }, t) {
  const store = creation.store || {};
  const vars = { version: store.version || "", live: store.liveVersion || "", owner: creation.storeOwner || "" };
  switch (store.state) {
    case "draft": return t(signedIn ? NOTES.draft : NOTES["draft-signed-out"]);
    case "taken": return t(creation.storeOwner ? NOTES.taken : NOTES["taken-unknown"], vars);
    case "pulled": return store.pulledReason ? `${t(NOTES.pulled)} ${store.pulledReason}` : t(NOTES.pulled);
    case "checking": case "in-review": case "approved":
      return store.liveVersion && store.liveVersion !== store.version ? t(NOTES["published-update"], vars) : t(NOTES[store.state], vars);
    default: return NOTES[store.state] ? t(NOTES[store.state], vars) : "";
  }
}

/** A failure the person can act on: { text, next, action?, details[] } from a publish answer or error. */
export function publishFailure(answer, t) {
  const known = PUBLISH_FAILURES[answer?.code];
  const details = [
    ...(Array.isArray(answer?.errors) ? answer.errors : []),
    ...(Array.isArray(answer?.findings) ? answer.findings.map((f) => (typeof f === "string" ? f : f?.problem || f?.message || "")) : []),
  ].map(String).filter(Boolean).slice(0, 12);
  // The server's reason in its own words, when it says more than the code (e.g. why no screenshot could be taken).
  const reason = answer?.code === "SCREENSHOTS_NEEDED" ? String(answer?.error || "").match(/\(([^)]+)\)\.?$/u)?.[1] : null;
  if (known) return { text: t(known.text), next: t(known.next), action: known.action || null, details: reason ? [reason, ...details] : details };
  // The system's own words are for the details, never the sentence the person reads first.
  const raw = String(answer?.error || answer?.message || "").trim();
  return { text: t("Publishing did not work."), next: t("Try again. If it keeps failing, ask the Assistant to publish it: it shows what went wrong."), action: null, details: raw ? [raw, ...details] : details };
}

/** What stops the other store actions (reviews, reports, replies, sign-in, updates, unsigned apps), where publishing's words don't fit. */
const DAMAGED = "The package is damaged or was changed, so nothing was installed. Get it again from where it came from.";
export const STORE_PROBLEMS = Object.freeze({
  STORE_SIGN_IN_REQUIRED: "Sign in with your AppMage Account under My creations, then try again.",
  STORE_SIGN_IN_FAILED: "That email and password weren't accepted. Check them, then try again.",
  NOT_FOUND: "It isn't there any more. Refresh, then try again.",
  BAD_PACKAGE: DAMAGED, BAD_SIGNATURE: DAMAGED, KNOWN_BAD: "This package is known to be harmful, so it was not installed.",
  KEY_CHANGED: "This isn't signed by the publisher of the app you have, so nothing was installed.",
  INVALID_PACKAGE: "That isn't a working AppMageOS app, so nothing was installed.",
  OLDER_VERSION: "You already have a newer version of it.",
  OUTSIDE_HOME: "Put it in your home folder first, then choose it again.",
  NO_SPACE: "There isn't enough free disk space for this. Free some space, then try again.",
  NOTHING_TO_FIX: "There is nothing to fix in it now. Refresh to see where it is.",
});

/** The store took the call but its answer doesn't show the change. */
const unconfirmed = (answer) => Boolean(answer) && answer.ok !== false && answer.verified === false;
/** Whether a store action happened: a refusal and an unconfirmed answer are both no. */
export const storeActionDone = (outcome) => Boolean(outcome) && outcome.ok !== false && outcome.value?.ok !== false && !unconfirmed(outcome) && !unconfirmed(outcome.value);

/** A failed store action in one or two sentences, from a runWithProgress outcome or a plain answer. The raw reason goes to the log. */
export function storeProblemText(outcome, host) {
  const t = (text, vars) => host.t(text, vars);
  const answer = outcome?.value && outcome.value.ok === false ? outcome.value : outcome || {};
  host.log?.warn?.("Store action failed", { code: answer.code, message: answer.error });
  if (answer.code === "SERVICE_STARTING") return t(answer.error);
  if (unconfirmed(answer) || unconfirmed(answer.value)) return t("It couldn't be confirmed that this worked. Refresh to see.");
  if (STORE_PROBLEMS[answer.code]) return t(STORE_PROBLEMS[answer.code]);
  const known = PUBLISH_FAILURES[answer.code];
  return known ? `${t(known.text)} ${t(known.next)}` : t("That didn't work. Try again.");
}

/** "3 minutes ago", in the person's language. */
function relativeTime(at, lang) {
  const then = Date.parse(at || "");
  if (!Number.isFinite(then)) return "";
  const seconds = Math.round((then - Date.now()) / 1000);
  const steps = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]];
  try {
    const format = new Intl.RelativeTimeFormat(lang || undefined, { numeric: "auto" });
    for (const [unit, size] of steps) if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
    return format.format(0, "minute");
  } catch {
    return new Date(then).toLocaleDateString();
  }
}

/**
 * The publish dialog's logic and markup (MyCreationsView mounts and wires it). Phases: loading ->
 * review -> sending -> done | failed; a failure at any step is shown in the dialog, never only in
 * the status line.
 */
export class PublishFlow {
  /** mode "publish" sends a version for review; "listing" changes a live listing (StoreRpc.updateListing). */
  constructor(view, creation, { mode = "publish" } = {}) {
    this.view = view;
    this.host = view.host;
    this.creation = creation;
    this.mode = mode;
    this.phase = "loading";
    this.data = null;
    this.result = null;
    this.failure = null;
  }

  t(text, vars) { return this.view.t(text, vars); }
  esc(value) { return this.view.esc(value); }

  /** `quiet`: refresh what the review shows without blanking the dialog (after a screenshot or an id change). */
  async load({ quiet = false } = {}) {
    if (!quiet || this.phase !== "review") {
      this.phase = "loading";
      this.view.paintFlow?.(this);
    }
    try {
      const answer = await this.host.rpc("AppStoreRpc.prepare", { project: this.creation.project });
      if (!answer || answer.ok === false) throw Object.assign(new Error(answer?.error || ""), { answer: answer || {} });
      this.data = this.mode === "listing" ? { ...answer, blockers: (answer.blockers || []).filter((b) => b.code === "SCREENSHOTS_MISSING") } : answer;
      this.phase = "review";
    } catch (error) {
      this.failure = publishFailure(error.answer || { error: error.message }, (s, v) => this.t(s, v));
      this.phase = "failed";
    }
    this.view.paintFlow?.(this);
    return this;
  }

  /** Take, add or remove a listing screenshot, then show the review again with the answer. */
  async screenshots(action, { button = null, lock = null, file = null, index = null } = {}) {
    const calls = {
      take: ["Taking screenshots…", () => this.host.rpc("AppStoreRpc.captureScreenshots", { project: this.creation.project, count: 1 })],
      add: ["Adding the picture…", () => this.host.rpc("AppStoreRpc.addScreenshot", { project: this.creation.project, file })],
      remove: ["Removing…", () => this.host.rpc("AppStoreRpc.removeScreenshot", { project: this.creation.project, index })],
    };
    const [label, work] = calls[action];
    let outcome;
    try {
      outcome = typeof this.host.runWithProgress === "function" ? await this.host.runWithProgress(button, label, work, { lock })
        : await work().then((value) => ({ ok: value?.ok !== false, value, error: value?.error }));
    } catch (error) {
      outcome = { ok: false, value: null, error: error.message };
    }
    const answer = outcome?.value;
    const ok = outcome?.ok && answer?.ok !== false;
    this.shotError = ok ? null : publishFailure(answer && answer.ok === false ? answer : { error: outcome?.error }, (s, v) => this.t(s, v));
    this.shotNotice = !ok ? null : action === "remove" ? this.t("Screenshot removed.")
      : this.t("{count} screenshot added. It is in the list below.", { count: Array.isArray(answer?.saved) ? answer.saved.length : 1 });
    this.focusShots = true;
    await this.load({ quiet: true });
    return outcome;
  }

  /** An action on the review with progress on its button, then the review again (or the reason in the dialog). */
  async fixAction(what, { button = null, lock = null, id = null } = {}) {
    const calls = {
      "change-id": ["Changing the id…", () => this.host.rpc("AppStoreRpc.changeId", { project: this.creation.project, id })],
      install: ["Installing it on this computer…", () => this.host.rpc("CreationRpc.deploy", { project: this.creation.project })],
    };
    const [label, work] = calls[what];
    const outcome = await this.withProgress(button, label, work, lock);
    const answer = outcome?.value;
    const ok = outcome?.ok && answer && answer.ok !== false;
    this.fixError = ok ? null : publishFailure(answer && answer.ok === false ? answer : { error: outcome?.error }, (s, v) => this.t(s, v));
    this.shotError = what === "install" && !ok ? this.fixError : this.shotError;
    if (ok && what === "change-id") this.creation = { ...this.creation, id: answer.id || id };
    this.shotNotice = ok && what === "install" ? this.t("Installed. Take screenshots now.") : this.shotNotice;
    this.focusShots = what === "install";
    await this.load({ quiet: true });
    return outcome;
  }

  /** One call with progress on the button: { ok, value, error }. */
  async withProgress(button, label, work, lock) {
    try {
      return typeof this.host.runWithProgress === "function" ? await this.host.runWithProgress(button, label, work, { lock })
        : await work().then((value) => ({ ok: value?.ok !== false, value, error: value?.error }));
    } catch (error) {
      return { ok: false, value: null, error: error.message };
    }
  }

  /**
   * This account's publisher key on this computer (one per store account): made and registered
   * before the first send, inside Publish. `newKey` is the fix for KEY_TAKEN. True when ready.
   */
  async setUpKey({ button = null, lock = null, newKey = false } = {}) {
    const outcome = await this.withProgress(button, "Setting up publishing on this computer…", () => this.host.rpc("AppStoreRpc.registerKey", newKey ? { newKey: true } : {}), lock);
    const answer = outcome?.value;
    if (outcome?.ok && answer && answer.ok !== false) {
      if (this.data) this.data.uploadKeyRegistered = true;
      return true;
    }
    this.failure = publishFailure(answer && answer.ok === false ? answer : { error: outcome?.error }, (s, v) => this.t(s, v));
    this.phase = "failed";
    this.view.paintFlow?.(this);
    return false;
  }

  /** The KEY_TAKEN fix: a new key for this account, then back to the review to send again. */
  async newKey({ button = null } = {}) {
    if (await this.setUpKey({ button, newKey: true })) await this.load();
    return this;
  }

  /** Send to the store with visible progress; the answer is always shown in the dialog. */
  async send({ description, category } = {}, { button = null, lock = null } = {}) {
    if (this.phase !== "review") return this;
    if (this.data?.blockers?.length) return this;
    if (this.mode !== "listing" && description !== undefined && !String(description || "").trim() && !String(this.data?.description || "").trim()) {
      this.fieldError = publishFailure({ code: "DESCRIPTION_MISSING" }, (s, v) => this.t(s, v));
      this.view.paintFlow?.(this);
      return this;
    }
    this.fieldError = null;
    this.phase = "sending";
    this.view.paintFlow?.(this, { keepForm: true });
    const params = { project: this.creation.project, ...(description ? { description } : {}), ...(category ? { category } : {}) };
    const listing = this.mode === "listing";
    if (!listing && this.data && !this.data.uploadKeyRegistered && !(await this.setUpKey({ button, lock }))) {
      await this.view.afterPublish?.(this);
      return this;
    }
    const label = listing ? "Updating the store listing…" : "Checking, packaging and sending to the store…";
    const method = listing ? "AppStoreRpc.updateListing" : "AppStoreRpc.publish";
    let outcome;
    try {
      outcome = typeof this.host.runWithProgress === "function"
        ? await this.host.runWithProgress(button, label, () => this.host.rpc(method, params), { lock })
        : await this.host.rpc(method, params).then((value) => ({ ok: value?.ok !== false, value, error: value?.error }));
    } catch (error) {
      outcome = { ok: false, value: null, error: error.message };
    }
    const answer = outcome?.value;
    if (outcome?.ok && answer && answer.ok !== false && (answer.submission || (listing && answer.appId))) {
      this.result = answer;
      this.phase = "done";
    } else {
      this.failure = publishFailure(answer && answer.ok === false ? answer : { error: outcome?.error }, (s, v) => this.t(s, v));
      this.phase = "failed";
    }
    this.view.paintFlow?.(this);
    await this.view.afterPublish?.(this);
    return this;
  }

  title() {
    const name = this.data?.name || this.view.nameOf(this.creation);
    if (this.phase === "done") return this.t(this.mode === "listing" ? "Listing updated" : "Sent to the store");
    if (this.phase === "failed") return this.t("Not sent");
    return this.t(this.mode === "listing" ? "Store listing of {name}" : "Publish {name}", { name });
  }

  subtitle() {
    const d = this.data;
    if (!d) return "";
    const kind = this.t(KINDS[d.kind]?.label || "Creation");
    return d.version ? this.t("{kind} · version {version}", { kind, version: d.version }) : kind;
  }

  bodyHtml() {
    if (this.phase === "loading") {
      return `<div class="ac-loading-panel ac-publish-loading" role="status"><span class="ac-loading-spinner"></span><span>${this.t("Getting it ready to review…")}</span></div>`;
    }
    if (this.phase === "failed") return this.failureHtml();
    if (this.phase === "done") return this.resultHtml();
    return this.reviewHtml();
  }

  reviewHtml() {
    const d = this.data;
    const blockers = (d.blockers || []).map((b) => {
      const f = publishFailure(b, (s, v) => this.t(s, v));
      const changeId = b.fix === "change-id" || f.action === "change-id";
      const idField = changeId ? `<div class="ac-publish-fix">
          <label class="ac-publish-field">${this.t("New id")}<input name="newId" type="text" maxlength="120" spellcheck="false" autocomplete="off" value="${this.esc(d.suggestedId || "")}" aria-describedby="ac-id-help"></label>
          <small id="ac-id-help" class="ac-publish-muted">${this.esc(this.t("Now: {id}", { id: d.id || "" }))}</small>
          ${this.fixError ? `<span class="ac-publish-fix-error" role="alert">${this.esc(this.fixError.text)} ${this.esc(this.fixError.next)}</span>` : ""}
          <button type="button" class="ac-action primary" data-flow="change-id"><i class="bi bi-pencil" aria-hidden="true"></i> ${this.t("Change the id")}</button></div>` : "";
      // label-ok: our own sentence about what failed
      return `<div class="ac-publish-blocker" role="alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i><div><strong>${this.esc(f.text)}</strong><span>${this.esc(f.next)}</span>
        ${f.action === "sign-in" ? `<button type="button" class="ac-action" data-flow="sign-in">${this.t("Sign in")}</button>` : ""}${idField}</div></div>`;
    }).join("");
    const perms = (d.permissions || []).length
      ? `<ul class="ac-publish-perms">${d.permissions.map((p) => `<li><i class="bi bi-shield-check" aria-hidden="true"></i>${this.esc(this.t(p.label))}${p.scope ? ` <span>(${this.esc(p.scope)})</span>` : ""}</li>`).join("")}</ul>`
      : `<p class="ac-publish-muted">${this.t("It asks for no special permissions.")}</p>`;
    const sc = d.screenshots || {};
    const removable = sc.source === "listing";
    const shots = `${sc.previews?.length
      ? `<div class="ac-publish-shots">${sc.previews.map((src, i) => `<figure class="ac-publish-shot"><img src="${this.esc(src)}" alt="${this.esc(this.t("Screenshot {n}", { n: i + 1 }))}" loading="lazy">${removable ? `<button type="button" class="ac-action-icon" data-flow="remove-shot" data-index="${i + 1}" aria-label="${this.esc(this.t("Remove screenshot {n}", { n: i + 1 }))}" title="${this.t("Remove")}"><i class="bi bi-x-lg" aria-hidden="true"></i></button>` : ""}</figure>`).join("")}</div>`
      : `<p class="ac-publish-muted">${this.t("No screenshots yet. The store needs at least one and recommends 3 to 5.")}</p>`}
      <p class="ac-publish-muted">${sc.source === "check" ? this.t("These come from its check. Take screenshots of it to show it the way people will see it.") : this.t("PNG or JPEG, at most 1 MiB each, up to 5.")}</p>
      <div class="ac-publish-shot-actions">
        ${sc.canCapture && d.installed === false ? `<button type="button" class="ac-action" data-flow="install"><i class="bi bi-download" aria-hidden="true"></i> ${this.t("Install it here to take pictures")}</button>` : ""}
        ${sc.canCapture && d.installed !== false ? `<button type="button" class="ac-action" data-flow="take-shots" ${(sc.source === "listing" ? sc.count : 0) >= (sc.max || 5) ? "disabled" : ""}><i class="bi bi-camera" aria-hidden="true"></i> ${this.t("Take screenshots")}</button>` : ""}
        <button type="button" class="ac-action" data-flow="add-shot" ${(sc.source === "listing" ? sc.count : 0) >= (sc.max || 5) ? "disabled" : ""}><i class="bi bi-image" aria-hidden="true"></i> ${this.t("Add your own")}</button>
      </div>`;
    const compliance = d.compliance && this.view.details ? this.view.details.complianceHtml(d.compliance) : "";
    const categories = (d.categories || []).map((c) => `<option value="${this.esc(c)}" ${c === d.category ? "selected" : ""}>${this.esc(this.view.categoryLabel(c))}</option>`).join("");
    return `${blockers}
      <form class="ac-publish-form" data-flow-form novalidate>
        <dl class="ac-publish-summary">
          <div><dt>${this.t("Name")}</dt><dd data-i18n-skip>${this.esc(d.name)}</dd></div>
          <div><dt>${this.t("Version")}</dt><dd>${this.esc(d.version || this.t("Chosen when sent"))}${d.liveVersion ? ` <span class="ac-publish-muted">${this.esc(this.t("(v{version} is live now)", { version: d.liveVersion }))}</span>` : ""}</dd></div>
          <div><dt>${this.t("Publisher")}</dt><dd>${this.esc(d.account || this.t("Not signed in"))}</dd></div>
        </dl>
        <label class="ac-publish-field">${this.t("Description in the store")}
          <textarea name="description" rows="3" maxlength="4000" placeholder="${this.esc(this.t("What it does, in a sentence or two"))}" ${this.fieldError ? 'aria-invalid="true"' : ""}>${this.esc(d.description || "")}</textarea>
          ${this.fieldError ? `<span class="ac-publish-fix-error" role="alert">${this.esc(this.fieldError.text)} ${this.esc(this.fieldError.next)}</span>` : ""}</label>
        <label class="ac-publish-field">${this.t("Category")}<select name="category">${categories}</select></label>
        <section class="ac-publish-section"><h3>${this.t("Permissions it asks for")}</h3>${perms}</section>
        <section class="ac-publish-section" data-flow-shots><h3>${this.t("Screenshots")}</h3>
          ${this.shotError ? `<div class="ac-publish-blocker" role="alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i><div><strong>${this.esc(this.shotError.text)}</strong><span>${this.esc(this.shotError.next)}</span>
            ${this.shotError.details?.length ? `<span>${this.esc(this.shotError.details[0])}</span>` : ""}
            ${this.shotError.action === "install" && d.installed === false ? `<button type="button" class="ac-action" data-flow="install"><i class="bi bi-download" aria-hidden="true"></i> ${this.t("Install it here")}</button>` : ""}</div></div>` : ""}
          ${this.shotNotice && !this.shotError ? `<p class="ac-publish-notice" role="status"><i class="bi bi-check-circle-fill" aria-hidden="true"></i> ${this.esc(this.shotNotice)}</p>` : ""}
          ${shots}</section>
        ${compliance ? `<section class="ac-publish-section">${compliance}</section>` : ""}
        <p class="ac-publish-muted ac-publish-what">${this.t(this.mode === "listing" ? "This changes the pictures, description and category people see in the store, for the version that is live now. It doesn't send a new version." : "Sending runs its check and AI review, signs it with your publisher key and sends it to the store's review. It can take a few minutes.")}</p>
      </form>`;
  }

  resultHtml() {
    if (this.mode === "listing") {
      return `<div class="ac-publish-result" data-tone="success" role="status"><i class="bi bi-check-circle-fill" aria-hidden="true"></i>
        <p>${this.t("The store shows the new listing now.")}</p></div>`;
    }
    const s = this.result.submission || {};
    const chip = chipFor({ state: s.status === "submitted" ? "checking" : s.status, version: s.version }, (a, v) => this.t(a, v));
    const accepted = !["rejected", "changes-requested"].includes(s.status);
    const lead = s.status === "published" ? "It's live in the AppMageOS store."
      : s.status === "rejected" ? "The store's checks found problems, so it was not accepted."
        : s.status === "changes-requested" ? "The store asked for changes."
          : "It's with the store now. You'll see the decision under My creations.";
    const problems = (s.problems || []).map((p) => `<li><strong>${this.esc(p.message)}</strong>${p.fix ? `<span>${this.esc(p.fix)}</span>` : ""}</li>`).join("");
    return `<div class="ac-publish-result" data-tone="${escapeHtml(accepted ? chip.tone : "danger")}" role="status">
        <i class="bi bi-${accepted ? (s.status === "published" ? "check-circle-fill" : "send-check") : "x-octagon"}" aria-hidden="true"></i>
        <span class="ac-state-chip" data-tone="${escapeHtml(chip.tone)}" data-state="${escapeHtml(chip.state)}"><i class="bi bi-${escapeHtml(chip.icon)}" aria-hidden="true"></i> ${this.esc(chip.text)}</span>
        <p>${this.t(lead)}</p>
      </div>
      ${problems ? `<ul class="ac-store-problems">${problems}</ul>` : ""}`;
  }

  failureHtml() {
    const f = this.failure || publishFailure({}, (s, v) => this.t(s, v));
    // label-ok: our own sentence about what failed
    return `<div class="ac-publish-result" data-tone="danger" role="alert" data-publish-failure>
        <i class="bi bi-exclamation-octagon" aria-hidden="true"></i>
        <p><strong>${this.esc(f.text)}</strong></p>
        <p class="ac-publish-muted">${this.esc(f.next)}</p>
      </div>
      ${f.details.length ? `<details class="ac-publish-details"><summary>${this.t("What it found")}</summary><ul>${f.details.map((d) => `<li>${this.esc(d)}</li>`).join("")}</ul></details>` : ""}`;
  }

  footerHtml() {
    if (this.phase === "review" || this.phase === "sending") {
      const blocked = Boolean(this.data?.blockers?.length);
      return `<button type="button" class="ac-action" data-flow="close">${this.t("Cancel")}</button>
        <button type="button" class="ac-action primary" data-flow="send" ${blocked ? "disabled" : ""}><i class="bi bi-cloud-arrow-up" aria-hidden="true"></i> ${this.t(this.mode === "listing" ? "Update the listing" : "Send to the store")}</button>`;
    }
    if (this.phase === "failed") {
      const signIn = this.failure?.action === "sign-in" ? `<button type="button" class="ac-action" data-flow="sign-in">${this.t("Sign in")}</button>`
        : this.failure?.action === "new-key" ? `<button type="button" class="ac-action primary" data-flow="new-key"><i class="bi bi-key" aria-hidden="true"></i> ${this.t("Set up a new key")}</button>` : "";
      const fix = this.failure?.action === "new-key" ? "" : this.creation.project ? `<button type="button" class="ac-action" data-flow="assistant"><i class="bi bi-stars" aria-hidden="true"></i> ${this.t("Ask the Assistant")}</button>` : "";
      return `${signIn}${fix}<button type="button" class="ac-action" data-flow="retry">${this.t("Try again")}</button><button type="button" class="ac-action primary" data-flow="close">${this.t("Close")}</button>`;
    }
    if (this.phase === "done") {
      const s = this.result?.submission || {};
      const fix = ["rejected", "changes-requested"].includes(s.status) && s.submissionId
        ? `<button type="button" class="ac-action" data-flow="fix" data-submission="${this.esc(s.submissionId)}"><i class="bi bi-stars" aria-hidden="true"></i> ${this.t("Fix with the Assistant")}</button>` : "";
      return `${fix}<button type="button" class="ac-action primary" data-flow="close">${this.t("Done")}</button>`;
    }
    return `<button type="button" class="ac-action" data-flow="close">${this.t("Cancel")}</button>`;
  }

  html() {
    return `<section class="ac-modal ac-publish" role="dialog" aria-modal="true" aria-labelledby="ac-publish-title" data-phase="${this.phase}">
      <header><div><h2 id="ac-publish-title">${this.esc(this.title())}</h2>${this.subtitle() ? `<p>${this.esc(this.subtitle())}</p>` : ""}</div>
        <button type="button" class="ac-icon-btn" data-flow="close" aria-label="${this.t("Close")}"><i class="bi bi-x-lg" aria-hidden="true"></i></button></header>
      <div class="ac-publish-body">${this.bodyHtml()}</div>
      <footer class="ac-publish-footer">${this.footerHtml()}</footer>
    </section>`;
  }
}

export class MyCreationsView {
  constructor(host) {
    this.host = host;
    this.notices = new Map();
    this.details = typeof StoreDetailsSection === "function" ? new StoreDetailsSection(host) : null;
    this.flow = null;
    this.showEmailSignIn = false;
  }

  t(text, vars) { return this.host.t(text, vars); }
  esc(value) { return this.host.escape(value); }
  categoryLabel(id) { return this.host.categoryLabel ? this.host.categoryLabel(id) : id; }

  /** A person-facing name: never a bare reverse-DNS id. */
  nameOf(creation) {
    if (creation?.name) return creation.name;
    const id = String(creation?.id || "");
    const last = id.split(".").at(-1) || id;
    return last.replace(/[-_]+/gu, " ").replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/^\w/u, (c) => c.toUpperCase()) || this.t("Untitled");
  }

  async load() {
    const host = this.host;
    const answer = await host.rpc("AppStoreRpc.creations").catch((error) => ({ ok: false, error: error.message }));
    const failed = !answer || answer.ok === false;
    const account = failed ? { signedIn: false } : answer.account || {};
    const [reviews, keys] = await Promise.all([
      account.signedIn ? host.rpc("AppStoreRpc.myReviews", {}).then((r) => r?.reviews || []).catch(() => []) : [],
      host.rpc("AppStoreRpc.publisherKeys").then((r) => (r?.ok === false ? [] : r?.keys || [])).catch(() => []),
    ]);
    this.data = { account, creations: failed ? [] : answer.creations || [], storeError: failed ? { message: answer?.error || "" } : answer.storeError || null, loadFailed: failed, reviews, keys };
    return this.data;
  }

  render(grid) {
    this.grid = grid;
    const { account, creations, reviews, storeError, loadFailed, keys = [] } = this.data;
    const groups = GROUPS.map((g) => ({ ...g, items: creations.filter((c) => g.states.includes(c.store?.state || "draft")) }))
      .map((g) => ({ ...g, items: g.items.sort((a, b) => (ORDER.indexOf(a.store?.state) - ORDER.indexOf(b.store?.state)) || String(b.store?.at || b.changedAt || "").localeCompare(String(a.store?.at || a.changedAt || "")) || this.nameOf(a).localeCompare(this.nameOf(b))) }))
      .filter((g) => g.items.length);
    grid.innerHTML = `<div class="ac-creations" data-store-view="creations">
      ${this.accountCard(account)}
      ${storeError ? `<div class="ac-creations-banner" role="alert"><i class="bi bi-cloud-slash" aria-hidden="true"></i><span>${loadFailed ? this.t("Your creations could not be read.") : this.t("The store's records could not be read, so store states may be missing.")} ${this.esc(storeError.message || "")}</span><button type="button" class="ac-action" data-account="refresh">${this.t("Try again")}</button></div>` : ""}
      ${creations.length ? groups.map((g) => `<section class="ac-creations-section" aria-labelledby="ac-cg-${this.esc(g.states[0])}">
          <div class="ac-section-heading"><div><h2 id="ac-cg-${this.esc(g.states[0])}">${escapeHtml(this.t(g.title))}</h2><span>${this.esc(String(g.items.length))}</span></div></div>
          <div class="ac-creations-grid" role="list">${g.items.map((c) => this.card(c, account)).join("")}</div>
        </section>`).join("") : loadFailed ? "" : this.emptyState()}
      ${account.signedIn ? this.reviewsSection(reviews, creations) : ""}
      ${this.keysSection(keys)}
      ${this.unsignedSection()}
    </div>`;
    this.wire(grid);
  }

  /** The one place to install something nobody signed: the person picks it and passes a warning each time. */
  unsignedSection() {
    return `<section class="ac-creations-section ac-unsigned" aria-labelledby="ac-unsigned-title">
      <div class="ac-section-heading"><div><h2 id="ac-unsigned-title">${this.t("Install an unsigned app")}</h2></div></div>
      <p class="ac-publish-muted">${this.t("For developers. Nobody can tell who made an unsigned app or whether it was changed, so the Assistant and other apps can't install one.")}</p>
      <div class="ac-creation-actions">
        <button type="button" class="ac-action" data-unsigned="folder" data-human-only><i class="bi bi-folder" aria-hidden="true"></i> ${this.t("Choose an app folder…")}</button>
        <button type="button" class="ac-action" data-unsigned="file" data-human-only><i class="bi bi-file-earmark" aria-hidden="true"></i> ${this.t("Choose a package file…")}</button>
      </div>
    </section>`;
  }

  async installUnsigned(kind, button) {
    const host = this.host;
    const { openResourcePicker } = await import("@appmage/app-sdk/resource-picker");
    const picked = await openResourcePicker(host, { title: this.t(kind === "folder" ? "Choose an app folder" : "Choose a package file"), kind, ...(kind === "file" ? { fileFilter: [".appmage"] } : {}) })
      .catch((error) => { host.setStatus(storeProblemText({ error: error.message }, host), true); return null; });
    if (!picked?.path) return null;
    const ask = (message, primary) => host.destructiveDialog(message, { title: this.t("Install an unsigned app"), labels: { primary, secondary: this.t("Cancel") } });
    if (!await ask(this.t("{path} is not signed. Nobody can tell who made it or whether it was changed. Install it only if you made it yourself or trust where it came from.", { path: picked.path }), this.t("Install anyway"))) return null;
    const install = (acceptPermissions) => host.runWithProgress(button, "Installing…", () => host.rpc("CreationRpc.installUnsigned", { path: picked.path, acceptPermissions }));
    let outcome = await install([]);
    // The yes is for the list that was shown. A file that was replaced meanwhile and wants more is asked about again.
    while (outcome?.value?.code === "PERMISSIONS_ADDED") {
      const added = outcome.value.added || [];
      if (await ask(this.t("This version asks for more than the installed one: {list}", { list: added.join(", ") }), this.t("Allow and install")) !== true) return null;
      outcome = await install(added);
    }
    const answer = outcome?.value;
    if (!outcome?.ok || answer?.ok === false) host.setStatus(storeProblemText(outcome, host), true);
    else host.setStatus(this.t("Installed {name}.", { name: answer.app?.name || answer.id || "" }));
    return answer || null;
  }

  accountCard(account) {
    if (account.signedIn) {
      const key = account.uploadKeyRegistered ? this.t("This computer can publish.") : this.t("This computer is set up to publish the first time you send something.");
      return `<section class="ac-creations-account" data-signed-in="true" aria-label="${this.t("Store account")}">
        <span class="ac-creations-avatar" aria-hidden="true"><i class="bi bi-person-circle"></i></span>
        <div class="ac-creations-account-copy"><strong ${account.displayName || account.email ? "data-i18n-skip" : ""}>${this.esc(account.displayName || account.email || this.t("AppMage Account"))}</strong>
          <small>${account.email && account.displayName ? `${this.esc(account.email)} · ` : ""}${this.esc(key)}</small></div>
        <div class="ac-creations-account-actions">
          <button type="button" class="ac-action" data-account="settings"><i class="bi bi-person-gear" aria-hidden="true"></i> ${this.t("Manage account")}</button>
          ${account.source === "store" ? `<button type="button" class="ac-action" data-account="signout">${this.t("Sign out")}</button>` : ""}
        </div>
      </section>`;
    }
    return `<section class="ac-creations-account" data-signed-in="false" aria-label="${this.t("Store account")}">
      <span class="ac-creations-avatar" aria-hidden="true"><i class="bi bi-shop"></i></span>
      <div class="ac-creations-account-copy"><strong>${this.t("Publish what you build")}</strong>
        <small>${account.expired ? this.t("Your store sign-in has ended. Sign in again to publish and follow reviews.") : this.t("Sign in with your AppMage Account to send your creations to the AppMageOS store and follow their review.")}</small></div>
      <div class="ac-creations-account-actions">
        <button type="button" class="ac-action primary" data-account="settings"><i class="bi bi-box-arrow-in-right" aria-hidden="true"></i> ${this.t("Sign in")}</button>
        <button type="button" class="ac-action" data-account="email" aria-expanded="${this.showEmailSignIn ? "true" : "false"}">${this.t("Use email and password")}</button>
        <button type="button" class="ac-action-icon" data-account="refresh" aria-label="${this.t("Check again")}" title="${this.t("Check again")}"><i class="bi bi-arrow-clockwise" aria-hidden="true"></i></button>
      </div>
      <form class="ac-store-signin" autocomplete="on" data-human-only ${this.showEmailSignIn ? "" : "hidden"}>
        <input type="email" name="email" required autocomplete="username" placeholder="${this.t("Email")}" aria-label="${this.t("Email")}">
        <input type="password" name="password" required autocomplete="current-password" placeholder="${this.t("Password")}" aria-label="${this.t("Password")}">
        <button class="ac-action primary" type="submit">${this.t("Sign in")}</button>
        <p class="ac-store-note">${this.t("Your password goes only to your AppMage Account.")}</p>
      </form>
    </section>`;
  }

  /**
   * The publisher keys on this computer, one per store account that published from here
   * (2026-12-08): the account, when it was made, its status, and revoke.
   */
  keysSection(keys) {
    if (!keys.length) return "";
    const statusText = { active: "Registered", new: "Not registered yet", revoked: "Revoked", elsewhere: "Registered to another account" };
    const tone = { active: "success", new: "neutral", revoked: "danger", elsewhere: "warning" };
    const lang = globalThis.document?.documentElement?.lang;
    const rows = keys.map((k) => {
      const who = k.account?.displayName || (k.status === "elsewhere" ? this.t("Another store account") : this.t("Not tied to an account yet"));
      const made = k.createdAt ? relativeTime(k.createdAt, lang) : "";
      const meta = [made ? this.t("Made {when}", { when: made }) : "", k.installedApps ? this.t("{count} installed apps use it", { count: k.installedApps }) : "",
        k.usedForLocalBuilds ? this.t("Signs your local builds") : ""].filter(Boolean).join(" · ");
      return `<li class="ac-key-row" data-key-id="${this.esc(k.keyId)}">
        <i class="bi bi-key" aria-hidden="true"></i>
        <div class="ac-key-copy"><strong><span data-i18n-skip>${this.esc(who)}</span>${k.current ? ` <span class="ac-publish-muted">${this.t("(signed in)")}</span>` : ""}</strong>
          ${meta ? `<small>${this.esc(meta)}</small>` : ""}</div>
        <span class="ac-state-chip" data-tone="${tone[k.status] || "neutral"}">${this.t(statusText[k.status] || "Not registered yet")}</span>
        ${k.status === "revoked" ? "" : `<button type="button" class="ac-action" data-key-revoke="${this.esc(k.keyId)}">${this.t("Revoke")}</button>`}
      </li>`;
    }).join("");
    return `<section class="ac-creations-section ac-publisher-keys" aria-labelledby="ac-publisher-keys-title">
      <div class="ac-section-heading"><div><h2 id="ac-publisher-keys-title">${this.t("Publisher keys on this computer")}</h2><span>${this.esc(String(keys.length))}</span></div></div>
      <p class="ac-publish-muted">${this.t("Each store account you publish with gets its own key, kept in your Wallet and made the first time you publish.")}</p>
      <ul class="ac-key-list">${rows}</ul>
    </section>`;
  }

  async revokeKey(keyId, button) {
    const key = (this.data?.keys || []).find((k) => k.keyId === keyId);
    if (!key) return null;
    const who = key.account?.displayName || this.t("this computer");
    const ok = await this.host.confirmDialog(this.t("Revoke the publisher key of {account}? The store stops accepting packages signed with it. Apps installed from it keep working, and publishing as this account makes a new key next time.", { account: who }),
      { title: this.t("Revoke publisher key"), isDestructive: true, labels: { primary: this.t("Revoke"), secondary: this.t("Cancel") } });
    if (!ok) return null;
    const outcome = await this.host.runWithProgress(button, "Revoking…", () => this.host.rpc("AppStoreRpc.revokePublisherKey", { keyId }));
    if (!storeActionDone(outcome)) {
      this.host.setStatus(storeProblemText(outcome, this.host), true);
    } else {
      this.host.setStatus(this.t("Publisher key revoked."));
    }
    return this.refresh();
  }

  emptyState() {
    return `<div class="ac-creations-empty">
      <i class="bi bi-stars" aria-hidden="true"></i>
      <h2>${this.t("Nothing built yet")}</h2>
      <p>${this.t("Ask the Assistant to build you an app, a widget, a theme or an experience. It shows up here, ready to publish.")}</p>
      <button type="button" class="ac-action primary" data-account="assistant"><i class="bi bi-stars" aria-hidden="true"></i> ${this.t("Open the Assistant")}</button>
    </div>`;
  }

  key(creation) { return `${creation.kind}:${creation.id}:${creation.project || ""}`; }

  card(creation, account) {
    const store = creation.store || { state: "draft", secondary: [] };
    const chip = chipFor(store, (s, v) => this.t(s, v), { owner: creation.storeOwner });
    const kind = KINDS[creation.kind] || { label: "Creation", icon: "box" };
    const name = this.nameOf(creation);
    const meta = [this.t(kind.label)];
    if (creation.version) meta.push(this.t("Version {version}", { version: creation.version }));
    const changed = relativeTime(store.at || creation.changedAt, globalThis.document?.documentElement?.lang);
    if (changed) meta.push(this.t("Changed {when}", { when: changed }));
    const key = this.key(creation);
    const notice = this.notices.get(key);
    const button = (id, cls = "ac-action") => {
      const a = CREATION_ACTIONS[id];
      return a ? `<button type="button" class="${cls}" data-action="${escapeHtml(id)}"><i class="bi bi-${escapeHtml(a.icon)}" aria-hidden="true"></i> ${escapeHtml(this.t(a.label))}</button>` : "";
    };
    const menuId = `ac-cm-${Math.abs([...key].reduce((h, ch) => ((h << 5) - h + ch.charCodeAt(0)) | 0, 0)).toString(36)}`;
    const secondary = (store.secondary || []).filter((id) => CREATION_ACTIONS[id]);
    return `<article class="ac-creation-card" role="listitem" data-key="${this.esc(key)}" data-creation="${this.esc(creation.id)}" data-project="${this.esc(creation.project || "")}" data-state="${escapeHtml(chip.state)}" aria-label="${this.esc(name)}">
      <div class="ac-creation-head">
        <span class="ac-creation-icon" data-kind="${this.esc(creation.kind)}" aria-hidden="true"><i class="bi bi-${escapeHtml(kind.icon)}"></i></span>
        <div class="ac-creation-title"><h3 title="${this.esc(name)}">${this.esc(name)}</h3><p class="ac-creation-meta">${meta.map((m) => this.esc(m)).join(" · ")}</p></div>
        ${secondary.length ? `<div class="ac-creation-more-wrap">
          <button type="button" class="ac-action-icon ac-creation-more" aria-haspopup="menu" aria-expanded="false" aria-controls="${menuId}" aria-label="${this.esc(this.t("More actions for {name}", { name }))}" title="${this.t("More actions")}"><i class="bi bi-three-dots" aria-hidden="true"></i></button>
          <div class="ac-creation-menu" role="menu" id="${menuId}" hidden>${secondary.map((id) => `<button type="button" role="menuitem" data-action="${escapeHtml(id)}" ${CREATION_ACTIONS[id].danger ? 'data-danger="true"' : ""}><i class="bi bi-${escapeHtml(CREATION_ACTIONS[id].icon)}" aria-hidden="true"></i> ${escapeHtml(this.t(CREATION_ACTIONS[id].label))}</button>`).join("")}</div>
        </div>` : ""}
      </div>
      <span class="ac-state-chip" data-tone="${escapeHtml(chip.tone)}" data-state="${escapeHtml(chip.state)}"><i class="bi bi-${escapeHtml(chip.icon)}" aria-hidden="true"></i> ${this.esc(chip.text)}</span>
      <p class="ac-creation-note">${this.esc(noteFor(creation, account, (s, v) => this.t(s, v)))}</p>
      <div class="ac-creation-notice" role="status" aria-live="polite" ${notice?.error ? 'data-error="true"' : ""}>${notice ? this.esc(notice.text) : ""}</div>
      ${store.primary ? `<div class="ac-creation-actions">${button(store.primary, "ac-action primary")}</div>` : ""}
    </article>`;
  }

  reviewsSection(reviews, creations) {
    if (!reviews.length) return "";
    const names = new Map(creations.map((c) => [c.id, this.nameOf(c)]));
    return `<section class="ac-creations-section" aria-labelledby="ac-cg-reviews">
      <div class="ac-section-heading"><div><h2 id="ac-cg-reviews">${this.t("Reviews of your apps")}</h2><span>${this.esc(String(reviews.length))}</span></div></div>
      <div class="ac-list-container">${reviews.map((r) => `<div class="ac-store-review" data-review="${this.esc(r.reviewId)}">
        <div class="ac-store-review-head"><span class="ac-stars">${stars(r.rating)}</span><strong>${this.esc(r.authorName || "")}</strong><small>${this.esc(names.get(r.appId) || this.nameOf({ id: r.appId }))}${r.version ? ` · ${this.esc(this.t("Version {version}", { version: r.version }))}` : ""}</small></div>
        ${r.text ? `<p data-i18n-skip>${this.esc(r.text)}</p>` : ""}
        <form class="ac-store-reply"><textarea name="text" rows="2" maxlength="2000" ${r.reply ? "" : "required"} placeholder="${this.t("Reply publicly as the publisher")}" aria-label="${this.t("Reply publicly as the publisher")}">${this.esc(r.reply?.text || "")}</textarea>
        <button class="ac-action" type="submit">${this.t(r.reply ? "Update reply" : "Reply")}</button></form>
      </div>`).join("")}</div>
    </section>`;
  }

  async refresh() {
    await this.load();
    if (this.host.view === "creations" && this.grid) this.render(this.grid);
  }

  /** Feedback on the card the action was pressed on (and the status line, for the record). */
  notify(creation, text, error = false) {
    if (creation) this.notices.set(this.key(creation), { text, error });
    this.host.setStatus?.(text, error);
    const card = creation && this.grid?.querySelector?.(`[data-key="${globalThis.CSS?.escape ? CSS.escape(this.key(creation)) : this.key(creation)}"] .ac-creation-notice`);
    if (card) { card.textContent = text; card.toggleAttribute("data-error", Boolean(error)); }
  }

  creationFor(element) {
    const key = element?.closest?.("[data-key]")?.dataset.key;
    return this.data?.creations?.find((c) => this.key(c) === key) || null;
  }

  async openAccountSettings() {
    await this.host.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "appmage-account" })
      .catch((error) => this.host.setStatus?.(storeProblemText({ error: error.message }, this.host), true));
  }

  /** Run a card action with progress on its button and the answer on the card. */
  async run(button, creation, label, work, done) {
    const outcome = await this.host.runWithProgress(button, label, work, { lock: button?.closest?.(".ac-creation-card") || null });
    if (!storeActionDone(outcome)) { this.notify(creation, storeProblemText(outcome, this.host), true); return null; }
    this.notify(creation, done);
    await this.refresh();
    return outcome.value;
  }

  async act(action, creation, button) {
    if (!creation) return;
    const store = creation.store || {};
    const name = this.nameOf(creation);
    switch (action) {
      case "update-listing":
        return this.openPublish(creation, button, { mode: "listing" });
      case "publish": case "publish-again": case "publish-update":
        return this.openPublish(creation, button);
      case "sign-in":
        return this.openAccountSettings();
      case "view-in-store":
        return this.host.showAppDetails?.({ provider: "store", id: creation.id, name });
      case "view-status":
        return this.openStatus(creation, button);
      case "view-review":
        return this.openReview(creation, button);
      case "fix-issues":
        return this.openIssues(creation, button);
      case "fix-with-assistant":
        return this.run(button, creation, "Starting the Assistant…", () => this.host.rpc("AppStoreRpc.fixWithAssistant", { submissionId: store.submissionId }), this.t("The Assistant is fixing it in a new conversation."));
      case "withdraw": {
        const ok = await this.host.confirmDialog("Withdraw this version from the store? Its review stops; you can publish again later.", { title: this.t("Withdraw {name}", { name }), labels: { primary: this.t("Withdraw"), secondary: this.t("Cancel") } });
        if (!ok) return null;
        return this.run(button, creation, "Withdrawing…", () => this.host.rpc("AppStoreRpc.withdraw", { submissionId: store.submissionId }), this.t("Withdrawn."));
      }
      case "appeal": {
        const message = await this.host.promptDialog("Why should the decision change? A store reviewer reads this. You can appeal once.", { title: this.t("Appeal for {name}", { name }) });
        if (message === null || message === undefined || message === false) return null;
        if (String(message).trim().length < 10) { this.notify(creation, this.t("Write at least a sentence about why the decision should change."), true); return null; }
        return this.run(button, creation, "Sending the appeal…", () => this.host.rpc("AppStoreRpc.appeal", { submissionId: store.submissionId, message: String(message).trim() }), this.t("Appeal sent."));
      }
      case "delete-project": {
        const message = creation.installed
          ? "Move this project to the Trash? The installed copy stays and keeps working, but can't be updated from it any more. What you sent to the store stays there."
          : "Move this project to the Trash? You can restore it from Files. What you sent to the store stays there.";
        const ok = await this.host.destructiveDialog(message, { title: this.t("Delete {name}", { name }), labels: { primary: this.t("Move to Trash"), secondary: this.t("Cancel") } });
        if (!ok) return null;
        return this.run(button, creation, "Moving to the Trash…", () => this.host.rpc("CreationRpc.deleteProject", { project: creation.project, keepInstalled: Boolean(creation.installed) }), this.t("Moved to the Trash."));
      }
      default:
        return null;
    }
  }

  // ── dialogs (App Center's own modal, like the store details) ──
  openSheet(html, { returnFocus } = {}) {
    this.closeSheet();
    const root = this.host.workspaceHost || this.grid?.parentElement;
    if (!root?.appendChild) return null;
    const backdrop = globalThis.document.createElement("div");
    backdrop.className = "ac-modal-backdrop ac-creations-sheet";
    backdrop.innerHTML = html;
    root.appendChild(backdrop);
    this.sheet = { backdrop, returnFocus };
    backdrop.addEventListener("click", (event) => { if (event.target === backdrop && !backdrop.querySelector("[aria-busy=true]")) this.closeSheet(); });
    backdrop.addEventListener("keydown", (event) => { if (event.key === "Escape" && !backdrop.querySelector("[aria-busy=true]")) { event.stopPropagation(); this.closeSheet(); } });
    queueMicrotask(() => (backdrop.querySelector("textarea, select, [data-flow=send]:not([disabled]), [data-flow=close]") || backdrop).focus?.());
    return backdrop;
  }

  closeSheet() {
    const sheet = this.sheet;
    this.sheet = null;
    this.flow = null;
    if (!sheet) return;
    sheet.backdrop.remove();
    if (sheet.returnFocus?.isConnected) sheet.returnFocus.focus?.();
  }

  async openPublish(creation, button, { mode = "publish" } = {}) {
    if (!creation.project) {
      this.notify(creation, this.t("This creation's project is gone, so it can't be published from here."), true);
      return null;
    }
    const flow = new PublishFlow(this, creation, { mode });
    // openSheet closes any open sheet (and its flow) first, so the flow is set after it.
    this.openSheet(flow.html(), { returnFocus: button });
    this.flow = flow;
    await flow.load();
    return flow;
  }

  /** Paint the publish dialog for the flow's phase (keeping what the person typed while sending). */
  paintFlow(flow, { keepForm = false } = {}) {
    if (this.flow !== flow || !this.sheet) return;
    const backdrop = this.sheet.backdrop;
    if (keepForm) {
      backdrop.querySelector(".ac-publish")?.setAttribute("data-phase", flow.phase);
      return;
    }
    backdrop.innerHTML = flow.html();
    this.wireFlow(flow, backdrop);
    if (flow.focusShots) {
      // The answer to a screenshot action is where its pictures are, so the person sees it.
      flow.focusShots = false;
      backdrop.querySelector("[data-flow-shots]")?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    } else if (flow.phase !== "loading") (backdrop.querySelector("[data-publish-failure], .ac-publish-result, textarea") || backdrop.querySelector("[data-flow=close]"))?.focus?.();
  }

  wireFlow(flow, backdrop) {
    const form = backdrop.querySelector("[data-flow-form]");
    backdrop.querySelectorAll("[data-flow]").forEach((el) => el.addEventListener("click", async (event) => {
      event.preventDefault();
      const what = el.dataset.flow;
      if (what === "close") this.closeSheet();
      else if (what === "sign-in") { this.closeSheet(); await this.openAccountSettings(); }
      else if (what === "retry") await flow.load();
      else if (what === "new-key") await flow.newKey({ button: el });
      else if (what === "change-id" || what === "install") {
        const typed = { description: form?.description?.value ?? null, category: form?.category?.value ?? null };
        await flow.fixAction(what, { button: el, lock: backdrop.querySelector(".ac-publish"), id: backdrop.querySelector("[name=newId]")?.value?.trim() || "" });
        const again = this.sheet?.backdrop?.querySelector("[data-flow-form]");
        if (again && typed.description !== null) again.description.value = typed.description;
        if (again && typed.category) again.category.value = typed.category;
      }
      else if (what === "assistant") {
        this.closeSheet();
        await this.host.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Agent" }).catch(() => {});
      } else if (what === "fix") {
        await this.run(el, flow.creation, "Starting the Assistant…", () => this.host.rpc("AppStoreRpc.fixWithAssistant", { submissionId: el.dataset.submission }), this.t("The Assistant is fixing it in a new conversation."));
        this.closeSheet();
      } else if (["take-shots", "add-shot", "remove-shot"].includes(what)) {
        const typed = { description: form?.description?.value ?? null, category: form?.category?.value ?? null };
        let file = null;
        if (what === "add-shot") {
          try {
            const { openResourcePicker } = await import("@appmage/app-sdk/resource-picker");
            const picked = await openResourcePicker(this.host, { title: this.t("Pick a screenshot"), kind: "file", fileFilter: [".png", ".jpg", ".jpeg"], startPath: "~/Pictures" });
            file = picked?.path || null;
          } catch (error) {
            // Shown in the dialog, where the person pressed it.
            flow.shotError = { text: this.t("The picture could not be added."), next: this.t("Try again, or ask the Assistant to add the picture."), action: null, details: [String(error?.message || "")].filter(Boolean) };
            flow.shotNotice = null;
            flow.focusShots = true;
            this.paintFlow(flow);
          }
          if (!file) return;
        }
        await flow.screenshots(what === "take-shots" ? "take" : what === "add-shot" ? "add" : "remove",
          { button: el, lock: backdrop.querySelector(".ac-publish"), file, index: Number(el.dataset.index) || null });
        // What the person typed stays.
        const again = this.sheet?.backdrop?.querySelector("[data-flow-form]");
        if (again && typed.description !== null) again.description.value = typed.description;
        if (again && typed.category) again.category.value = typed.category;
      } else if (what === "send") {
        await flow.send({ description: form?.description?.value?.trim() || "", category: form?.category?.value || "" }, { button: el, lock: backdrop.querySelector(".ac-publish") });
      }
    }));
  }

  async afterPublish(flow) {
    const s = flow.result?.submission;
    if (flow.phase === "done") this.notify(flow.creation, chipFor({ state: s?.status, version: s?.version }, (a, v) => this.t(a, v)).text);
    else this.notify(flow.creation, flow.failure?.text || this.t("Not sent."), true);
    await this.load().catch(() => null);
    if (this.host.view === "creations" && this.grid && this.data) this.render(this.grid);
  }

  sheetHtml({ title, subtitle = "", body, footer }) {
    return `<section class="ac-modal ac-publish" role="dialog" aria-modal="true" aria-labelledby="ac-sheet-title">
      <header><div><h2 id="ac-sheet-title">${this.esc(title)}</h2>${subtitle ? `<p>${this.esc(subtitle)}</p>` : ""}</div>
        <button type="button" class="ac-icon-btn" data-sheet="close" aria-label="${this.t("Close")}"><i class="bi bi-x-lg" aria-hidden="true"></i></button></header>
      <div class="ac-publish-body">${body}</div>
      <footer class="ac-publish-footer">${footer}</footer>
    </section>`;
  }

  wireSheet(backdrop, creation) {
    backdrop?.querySelectorAll("[data-sheet]").forEach((el) => el.addEventListener("click", async () => {
      const what = el.dataset.sheet;
      if (what === "close") return this.closeSheet();
      this.closeSheet();
      const card = this.grid?.querySelector?.(`[data-key="${globalThis.CSS?.escape ? CSS.escape(this.key(creation)) : this.key(creation)}"]`);
      return this.act(what, creation, card?.querySelector(".ac-creation-actions button") || null);
    }));
  }

  historyHtml(store) {
    const items = (store.history || []).slice().reverse().map((h) => {
      const chip = CREATION_CHIPS[h.status === "submitted" ? "checking" : h.status];
      const label = chip ? this.t(chip.label) : h.status === "appealed" ? this.t("Appealed") : this.t("Updated");
      return `<li><span>${this.esc(label)}</span><time datetime="${this.esc(h.at || "")}">${this.esc(relativeTime(h.at, globalThis.document?.documentElement?.lang))}</time></li>`;
    }).join("");
    return items ? `<section class="ac-publish-section"><h3>${this.t("History")}</h3><ol class="ac-creation-history">${items}</ol></section>` : "";
  }

  openStatus(creation, button) {
    const store = creation.store || {};
    const chip = chipFor(store, (s, v) => this.t(s, v), { owner: creation.storeOwner });
    const name = this.nameOf(creation);
    const body = `<span class="ac-state-chip" data-tone="${escapeHtml(chip.tone)}" data-state="${escapeHtml(chip.state)}"><i class="bi bi-${escapeHtml(chip.icon)}" aria-hidden="true"></i> ${this.esc(chip.text)}</span>
      <p>${this.esc(noteFor(creation, this.data.account, (s, v) => this.t(s, v)))}</p>${this.historyHtml(store)}`;
    const actions = (store.secondary || []).filter((id) => ["view-review", "withdraw", "publish-update"].includes(id))
      .map((id) => `<button type="button" class="ac-action" data-sheet="${escapeHtml(id)}">${escapeHtml(this.t(CREATION_ACTIONS[id].label))}</button>`).join("");
    const backdrop = this.openSheet(this.sheetHtml({ title: name, subtitle: this.t("Where it is in the store"), body, footer: `${actions}<button type="button" class="ac-action primary" data-sheet="close">${this.t("Close")}</button>` }), { returnFocus: button });
    this.wireSheet(backdrop, creation);
  }

  /** The store's review report of the newest version: verdict, summary, the five checks, model and time. */
  reviewHtml(review) {
    const chip = (entry, label) => `<span class="ac-state-chip" data-tone="${escapeHtml(entry.tone)}"><i class="bi bi-${escapeHtml(entry.icon)}" aria-hidden="true"></i> ${this.esc(label)}</span>`;
    const verdict = REVIEW_VERDICTS[review.verdict] || REVIEW_VERDICTS.incomplete;
    const checks = (review.checks || []).map((c) => {
      const r = REVIEW_RESULTS[c.result] || REVIEW_RESULTS["not-checked"];
      const severity = REVIEW_SEVERITIES[c.severity] ? `<small>${escapeHtml(this.t(REVIEW_SEVERITIES[c.severity]))}</small>` : "";
      return `<li data-check="${this.esc(c.id)}"><div class="ac-review-check-head"><strong>${escapeHtml(this.t(REVIEW_CHECKS[c.id] || "Review"))}</strong><span>${chip(r, this.t(r.label))}${severity}</span></div>${c.note ? `<p data-i18n-skip>${this.esc(c.note)}</p>` : ""}</li>`;
    }).join("");
    const when = relativeTime(review.reviewedAt, globalThis.document?.documentElement?.lang);
    const by = review.ai?.ran ? this.t("AI model {model}", { model: review.ai.model || "" }) : this.t("The AI review did not run");
    return `${chip(verdict, this.t(verdict.label))}
      ${review.summary ? `<p>${this.esc(review.summary)}</p>` : ""}
      ${review.outcome ? `<p class="ac-publish-muted">${this.esc(review.outcome)}</p>` : ""}
      <section class="ac-publish-section"><h3>${this.t("Checks")}</h3><ul class="ac-review-checks">${checks}</ul></section>
      <p class="ac-publish-muted">${this.esc([when ? this.t("Reviewed {when}", { when }) : "", by].filter(Boolean).join(" · "))}</p>`;
  }

  openReview(creation, button) {
    const store = creation.store || {};
    const name = this.nameOf(creation);
    const review = store.review;
    const body = review ? this.reviewHtml(review) : `<p class="ac-publish-muted">${this.t("The store has no review report for this version.")}</p>`;
    const subtitle = review?.version ? this.t("Store review of version {version}", { version: review.version }) : this.t("Store review");
    const extra = (store.secondary || []).filter((id) => ["fix-with-assistant", "appeal"].includes(id))
      .map((id) => `<button type="button" class="ac-action" data-sheet="${escapeHtml(id)}">${escapeHtml(this.t(CREATION_ACTIONS[id].label))}</button>`).join("");
    const backdrop = this.openSheet(this.sheetHtml({ title: name, subtitle, body, footer: `${extra}<button type="button" class="ac-action primary" data-sheet="close">${this.t("Close")}</button>` }), { returnFocus: button });
    this.wireSheet(backdrop, creation);
    return backdrop;
  }

  openIssues(creation, button) {
    const store = creation.store || {};
    const name = this.nameOf(creation);
    const problems = (store.problems || []).map((p) => `<li><strong>${this.esc(p.message)}</strong>${p.fix ? `<span>${this.esc(p.fix)}</span>` : ""}${p.file ? `<code>${this.esc(p.file)}</code>` : ""}</li>`).join("");
    const reviewer = store.reason ? `<section class="ac-publish-section"><h3>${this.t("From the reviewer")}</h3><p>${this.esc(store.reason)}</p></section>` : "";
    const body = `<p>${this.esc(noteFor(creation, this.data.account, (s, v) => this.t(s, v)))}</p>
      ${problems ? `<section class="ac-publish-section"><h3>${this.t("What to fix")}</h3><ul class="ac-store-problems">${problems}</ul></section>` : ""}
      ${reviewer}
      ${!problems && !reviewer ? `<p class="ac-publish-muted">${this.t("The store gave no details.")}</p>` : ""}
      <p class="ac-publish-muted">${this.t("The Assistant can make these fixes for you. Then publish it again.")}</p>`;
    const extra = (store.secondary || []).filter((id) => ["view-review", "appeal", "publish-again"].includes(id))
      .map((id) => `<button type="button" class="ac-action" data-sheet="${escapeHtml(id)}">${escapeHtml(this.t(CREATION_ACTIONS[id].label))}</button>`).join("");
    const backdrop = this.openSheet(this.sheetHtml({ title: this.t("Fix {name}", { name }), subtitle: chipFor(store, (s, v) => this.t(s, v)).text, body,
      footer: `${extra}<button type="button" class="ac-action primary" data-sheet="fix-with-assistant"><i class="bi bi-stars" aria-hidden="true"></i> ${this.t("Fix with the Assistant")}</button>` }), { returnFocus: button });
    this.wireSheet(backdrop, creation);
  }

  closeMenus(except = null) {
    this.grid?.querySelectorAll(".ac-creation-menu:not([hidden])").forEach((menu) => {
      if (menu === except) return;
      menu.hidden = true;
      menu.closest(".ac-creation-more-wrap")?.querySelector(".ac-creation-more")?.setAttribute("aria-expanded", "false");
    });
  }

  wire(grid) {
    const host = this.host;
    grid.querySelectorAll("[data-account]").forEach((el) => el.addEventListener("click", async () => {
      const what = el.dataset.account;
      if (what === "settings") return this.openAccountSettings();
      if (what === "refresh") return host.runWithProgress(el, "Checking…", () => this.refresh());
      if (what === "assistant") return host.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Agent" }).catch((error) => host.setStatus(storeProblemText({ error: error.message }, host), true));
      if (what === "email") { this.showEmailSignIn = !this.showEmailSignIn; return this.render(grid); }
      if (what === "signout") {
        const outcome = await host.runWithProgress(el, "Signing out…", () => host.rpc("AppStoreRpc.signOut"));
        host.setStatus(outcome.ok ? this.t("Signed out.") : storeProblemText(outcome, host), !outcome.ok);
        return this.refresh();
      }
      return null;
    }));
    grid.querySelectorAll("[data-unsigned]").forEach((el) => el.addEventListener("click", () => this.installUnsigned(el.dataset.unsigned, el)));
    grid.querySelectorAll("[data-key-revoke]").forEach((el) => el.addEventListener("click", () => this.revokeKey(el.dataset.keyRevoke, el)));
    grid.querySelector(".ac-store-signin")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const email = form.email.value.trim();
      const password = form.password.value;
      form.password.value = "";
      const outcome = await host.runWithProgress(form.querySelector("button[type=submit]"), "Signing in…", () => host.rpc("AppStoreRpc.signIn", { email, password }), { lock: form });
      host.setStatus(outcome.ok ? this.t("Signed in.") : storeProblemText(outcome, host), !outcome.ok);
      if (outcome.ok) { this.showEmailSignIn = false; await this.refresh(); }
    });
    grid.querySelectorAll(".ac-creation-card [data-action]").forEach((el) => el.addEventListener("click", (event) => {
      event.stopPropagation();
      this.closeMenus();
      const card = el.closest(".ac-creation-card");
      // A menu item's progress shows on the card's main button, which stays visible.
      const shown = el.getAttribute("role") === "menuitem" ? card.querySelector(".ac-creation-actions button") || card.querySelector(".ac-creation-more") : el;
      this.act(el.dataset.action, this.creationFor(el), shown);
    }));
    grid.querySelectorAll(".ac-creation-more").forEach((toggle) => {
      const menu = toggle.parentElement.querySelector(".ac-creation-menu");
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        const open = menu.hidden;
        this.closeMenus(menu);
        menu.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        if (open) menu.querySelector("[role=menuitem]")?.focus();
      });
      menu.addEventListener("keydown", (event) => {
        const items = [...menu.querySelectorAll("[role=menuitem]")];
        const at = items.indexOf(globalThis.document.activeElement);
        if (event.key === "Escape") { event.stopPropagation(); this.closeMenus(); toggle.focus(); }
        else if (event.key === "ArrowDown") { event.preventDefault(); items[(at + 1) % items.length]?.focus(); }
        else if (event.key === "ArrowUp") { event.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
      });
    });
    if (!this.outsideClose) {
      this.outsideClose = (event) => { if (!event.target?.closest?.(".ac-creation-more-wrap")) this.closeMenus(); };
      globalThis.document?.addEventListener?.("click", this.outsideClose);
    }
    grid.querySelectorAll(".ac-store-reply").forEach((form) => form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const reviewId = form.closest("[data-review]").dataset.review;
      const text = form.text.value.trim();
      const outcome = await host.runWithProgress(form.querySelector("button"), "Posting…", () => host.rpc("AppStoreRpc.reply", { reviewId, text }), { lock: form });
      // An emptied reply is taken back (AppStoreService.reply).
      const done = storeActionDone(outcome);
      host.setStatus(done ? this.t(text ? "Reply posted." : "Reply removed.") : storeProblemText(outcome, host), !done);
    }));
  }

  destroy() {
    if (this.outsideClose) globalThis.document?.removeEventListener?.("click", this.outsideClose);
    this.outsideClose = null;
    this.closeSheet();
  }
}

export class StoreDetailsSection {
  constructor(host) {
    this.host = host;
  }

  t(text, vars) { return this.host.t(text, vars); }
  esc(value) { return this.host.escape(value); }

  html(details) {
    const rating = details.rating || {};
    const reviews = details.reviews || [];
    return `<div class="ac-store-details" data-app="${this.esc(details.id)}">
      <h4 class="ac-detail-heading">${this.t("Permissions")}</h4>
      ${details.asksFor?.length ? this.permissionsHtml(details.asksFor) : `<p class="ac-store-note">${this.t("No special permissions.")}</p>`}
      ${details.updateAvailable ? `<div class="ac-store-update"><button class="ac-action primary ac-store-update-btn">${this.t("Update")} ${this.esc(details.latestVersion || "")}</button><div class="ac-store-update-ask"></div></div>` : ""}
      ${this.complianceHtml(details.compliance)}
      <h4 class="ac-detail-heading">${this.t("Ratings and reviews")}</h4>
      <p class="ac-store-rating"><span class="ac-stars">${stars(rating.average)}</span> ${rating.count ? `${this.esc(rating.average)} · ${this.esc(rating.count)} ${this.t("ratings")}` : this.t("No ratings yet.")}</p>
      ${details.installed ? `<form class="ac-store-review-form">
        <div class="ac-store-star-input" role="radiogroup" aria-label="${this.t("Your rating")}">${[1, 2, 3, 4, 5].map(n => `<label><input type="radio" name="rating" value="${n}" required><i class="bi bi-star-fill" aria-hidden="true"></i><span class="visually-hidden">${n}</span></label>`).join("")}</div>
        <textarea name="text" rows="2" maxlength="2000" placeholder="${this.t("Write a review (optional)")}" aria-label="${this.t("Write a review (optional)")}"></textarea>
        <button class="ac-action" type="submit">${this.t("Post review")}</button>
      </form>` : `<p class="ac-store-note">${this.t("Install it to rate it.")}</p>`}
      <div class="ac-store-reviews">${reviews.map(r => `<div class="ac-store-review" data-review="${this.esc(r.reviewId)}">
        <div class="ac-store-review-head"><span class="ac-stars">${stars(r.rating)}</span><strong>${this.esc(r.authorName || "")}</strong><small>${this.esc(r.version || "")}</small>
          <button class="ac-action-icon ac-store-report" data-kind="review" data-target="${this.esc(r.reviewId)}" title="${this.t("Report this review")}" aria-label="${this.t("Report this review")}"><i class="bi bi-flag"></i></button></div>
        ${r.text ? `<p data-i18n-skip>${this.esc(r.text)}</p>` : ""}
        ${r.reply?.text ? `<blockquote class="ac-store-publisher-reply"><strong>${this.t("Publisher's reply")}</strong> <span data-i18n-skip>${this.esc(r.reply.text)}</span></blockquote>` : ""}
      </div>`).join("")}</div>
      <button class="ac-action ac-store-report" data-kind="app" data-target="${this.esc(details.id)}"><i class="bi bi-flag"></i> ${this.t("Report this app")}</button>
      <div class="ac-store-report-host"></div>
    </div>`;
  }

  /**
   * What the app may do, in the person's words (server: describePermissions): first what stays off
   * until they allow it, then what it can do from the start. A scope names the only sites,
   * folders or settings it covers.
   */
  permissionsHtml(items = []) {
    const list = (rows) => `<ul class="ac-publish-perms">${rows.map(p => `<li data-permission="${this.esc(p.value)}"><i class="bi bi-shield-check" aria-hidden="true"></i>${this.esc(this.t(p.label))}${p.scope ? ` <span>(${this.esc(p.scope)})</span>` : ""}</li>`).join("")}</ul>`;
    const asks = items.filter(p => p.asks), open = items.filter(p => !p.asks);
    return `${asks.length ? `<p class="ac-store-note">${this.t("It asks you before it can:")}</p>${list(asks)}` : ""}${open.length ? `<p class="ac-store-note">${this.t("Without asking, it can:")}</p>${list(open)}` : ""}`;
  }

  /**
   * The listing's compliance score (creations/AppCompliance.js on the publisher's device): how much
   * of what the built-in apps support this app supports, per category. The categories come with
   * the data; nothing here lists them.
   */
  complianceHtml(compliance) {
    if (!compliance || !Array.isArray(compliance.categories) || !compliance.total) return "";
    const percent = Math.max(0, Math.min(100, Math.round(Number(compliance.percent) || 0)));
    const pending = compliance.categories.flatMap(c => c.pending || []);
    return `<h4 class="ac-detail-heading">${this.t("Works like a built-in app")}</h4>
      <div class="ac-compliance" role="group" aria-label="${this.t("Compliance score")}">
        <p class="ac-compliance-total"><strong>${this.esc(percent)}%</strong> · ${this.esc(this.t("{score} of {total} checks pass", { score: Number(compliance.score) || 0, total: Number(compliance.total) || 0 }))}</p>
        <div class="ac-compliance-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="${this.t("Compliance score")}"><span style="inline-size:${percent}%"></span></div>
        <ul class="ac-compliance-list">${compliance.categories.filter(c => c.total).map(c => `<li data-ok="${c.passed === c.total}"><span>${this.esc(c.label)}</span><span>${this.esc(c.passed)}/${this.esc(c.total)}</span></li>`).join("")}</ul>
        ${pending.length ? `<p class="ac-store-note">${this.esc(this.t("Not yet open to installed apps: {list}", { list: pending.join(", ") }))}</p>` : ""}
      </div>`;
  }

  wire(root, details, { onChanged } = {}) {
    const host = this.host;
    const section = root.querySelector(".ac-store-details");
    if (!section) return;
    const update = async (acceptPermissions) => {
      const ask = section.querySelector(".ac-store-update-ask");
      host.tell(this.t("Updating…"));
      const result = await host.rpc("AppStoreRpc.update", { appId: details.id, acceptPermissions }).catch(error => ({ ok: false, code: error.code, error: error.message }));
      if (result?.code === "PERMISSIONS_ADDED") {
        ask.innerHTML = `<p>${this.t("This update also asks for:")}</p>${this.permissionsHtml(result.asksFor || [])}
          <button class="ac-action primary ac-store-accept" data-human-only>${this.t("Allow and update")}</button>`;
        ask.querySelector(".ac-store-accept").addEventListener("click", () => update(result.added || []));   // for what is shown here, nothing more
        host.tell("");
        return;
      }
      if (result?.ok === false) { host.tell(storeProblemText(result, host), true); return; }
      await onChanged?.();   // closes the dialog, so the result goes to the status line
      host.tell(this.t("Updated."));
    };
    section.querySelector(".ac-store-update-btn")?.addEventListener("click", () => update([]));
    section.querySelector(".ac-store-review-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const rating = Number(new FormData(form).get("rating"));
      const text = form.text.value.trim();
      const result = await host.rpc("AppStoreRpc.review", { appId: details.id, rating, ...(text ? { text } : {}) }).catch(error => ({ ok: false, error: error.message }));
      const done = storeActionDone(result);
      host.tell(done ? this.t("Review posted.") : storeProblemText(result, host), !done);
    });
    section.querySelectorAll(".ac-store-report").forEach(button => button.addEventListener("click", () => {
      const holder = section.querySelector(".ac-store-report-host");
      holder.innerHTML = `<form class="ac-store-report-form"><label>${this.t("What is wrong?")}<textarea name="reason" rows="2" minlength="5" maxlength="1000" required></textarea></label>
        <button class="ac-action primary" type="submit">${this.t("Send report")}</button></form>`;
      holder.querySelector("form").addEventListener("submit", async (event) => {
        event.preventDefault();
        const result = await host.rpc("AppStoreRpc.report", { kind: button.dataset.kind, targetId: button.dataset.target, reason: event.currentTarget.reason.value.trim() }).catch(error => ({ ok: false, error: error.message }));
        const done = storeActionDone(result);
        host.tell(done ? this.t("Report sent. Thank you.") : storeProblemText(result, host), !done);
        if (done) holder.innerHTML = "";
      });
    }));
  }
}
