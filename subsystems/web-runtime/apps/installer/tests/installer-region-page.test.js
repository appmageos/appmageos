// One page holds every setting of this computer, "Language, region and time":
// language, keyboard, time zone and formats (the shared pickers) and a one-line network status. It
// is the live boot's first screen and the first page when the installer is opened from its icon,
// shown once a live session. The install steps' header is the logo and the steps (no settings
// strip), and Review lists the settings with Change, which opens the page and returns to Review.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { OsInstallerApp } from "../src/client/components/OsInstallerApp.js";
import { rememberRegionConfirmed, regionConfirmed, REGION_CONFIRMED_KEY } from "../src/client/components/BeforeYouStart.js";
import { suggestInstallerTimezone, placeRegionList } from "../src/client/components/TimezonePicker.js";
import { renderNetworkLine } from "../src/client/components/BeforeYouStart.js";
import { resetTimezoneTable } from "@appmage/app-sdk/timezone-picker";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const ROWS = [{ zone: "Asia/Kolkata", countryCodes: ["IN"], city: "Kolkata" }, { zone: "Europe/Madrid", countryCodes: ["ES"], city: "Madrid" },
  { zone: "America/New_York", countryCodes: ["US"], city: "New York" }];
const DISK = { stableId: "d1", model: "Test SSD", size: 256e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], children: [], detectedOperatingSystems: [], estimatedFreeBytes: 256e9 };

/** This live session's localStorage, shared by the windows opened in one test. */
function liveStorage(t) {
  const old = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const kept = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, String(value)) } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "localStorage", old); else delete globalThis.localStorage; });
  return kept;
}

function open(t, search = "") {
  const old = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
  const style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  globalThis.window = new EventTarget(); globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: { search } });
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsInstallerApp({ appClient: null });
  t.after(() => {
    try { app.destroy(); } finally {
      if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
      globalThis.window = old.window; globalThis.document = old.document;
      Object.defineProperty(globalThis, "location", { configurable: true, writable: true, value: old.location });
    }
  });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1, register() {},
    runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  app.workspaceHost = { html: "", set innerHTML(value) { this.html = value; }, get innerHTML() { return this.html; },
    querySelector() { return null; }, querySelectorAll() { return []; }, contains() { return false; }, classList: { add() {} } };
  app.t = (key, params) => (params ? String(key).replace(/\{(\w+)\}/g, (_m, name) => String(params[name])) : key);
  app.status = { available: true, portableSetupAvailable: true };
  app.network = { phase: "connected", online: true, dispose() {}, refreshWifi() {}, error: "" };
  return app;
}

test("the live boot's first screen is Language, region and time: language, keyboard, time zone, formats and the network", t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  app.profile.timezone = "Asia/Kolkata"; app.timezoneSuggested = true; app.profile.formats = "en_IN.UTF-8";
  assert.equal(app.view, "language");
  const page = app.renderAvailable();
  assert.match(page, /data-testid="installer-region-page"/);
  assert.match(page, /installer-welcome-hero[\s\S]*<h2>Language, region and time<\/h2>/);
  // The network status row first (spanning the card), then Language, Keyboard, Time zone, Formats.
  const order = ['data-testid="installer-network-line"', 'id="installer-language-select"', 'name="keyboard"', 'data-installer-region="timezone"', 'data-installer-region="formats"'];
  const at = order.map(mark => page.indexOf(mark));
  assert.ok(at.every(i => i > 0), "every row is on the page");
  assert.deepEqual([...at].sort((a, b) => a - b), at, "rows in this order");
  assert.match(page, /class="installer-profile-form installer-card installer-region-form"/);
  // The time zone and formats fields look like the selects: one button with a short value (the
  // city, the country), a muted detail (the local time, a short date) and a chevron. The full text
  // is the tooltip and, after the field's label, the name. No separate Change, no leading "·".
  // Today in the Indian short format, whatever today is (the page was drawn a moment ago).
  const today = /^(?:0?[1-9]|[12]\d|3[01])\/(?:0?[1-9]|1[0-2])\/\d{2}$/u;
  for (const [name, short, detail, full] of [
    ["timezone", "Kolkata", /^\d{1,2}:\d{2}\s?[AP]M$/u, /^India — Kolkata · \d{1,2}:\d{2}\s?[AP]M · UTC\+5:30$/u],
    ["formats", "India", today, new RegExp(`^India · ${today.source.slice(1, -1)} · 1,23,456\\.78$`, "u")]]) {
    const start = page.indexOf(`data-installer-region="${name}"`);
    const row = page.slice(start, name === "timezone" ? page.indexOf('data-installer-region="formats"') : page.indexOf("</form>"));
    assert.match(row, new RegExp(`<span id="installer-region-${name}-label">[^]*?<span class="os-tz-badge installer-suggested"[^>]*>Suggested</span></span>`), `${name}: Suggested beside the label`);
    const button = row.match(/<button type="button" class="os-tz-change os-tz-select" id="installer-([a-z]+)-change" aria-expanded="false" aria-haspopup="listbox" title="([^"]*)" aria-label="([^"]*)" aria-labelledby="([^"]*)">([^]*?)<\/button>/u);
    assert.ok(button, `${name}: the select-like button`);
    assert.equal(button[1], name);
    assert.match(button[2], full, `${name}: the full text is the tooltip`); assert.equal(button[3], button[2], `${name}: and the name`);
    assert.equal(button[4], `installer-region-${name}-label installer-${name}-change`);
    const shown = button[5].match(/<strong class="os-tz-place">([^<]*)<\/strong><span class="os-tz-meta">([^<]*)<\/span>/u);
    assert.equal(shown[1], short, `${name}: the short value`);
    assert.match(shown[2], detail, `${name}: the muted detail`);
    assert.match(button[5], /<svg class="os-tz-select-chevron"[^>]*aria-hidden="true"/u, `${name}: the chevron`);
    assert.doesNotMatch(row, /class="os-tz-meta">·|>Change</, `${name}: no stray dot, no Change button`);
    assert.doesNotMatch(button[5], /os-tz-badge/, `${name}: the badge is not in the value box`);
  }
  assert.match(page, /Connected to the internet/);
  assert.match(app.renderNavigation(), /form="installer-language-form"/);
});

test("Suggested is gone once the person picks: at once in the label, and in every redraw", t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  app.profile.timezone = "Asia/Kolkata"; app.timezoneSuggested = true; app.profile.formats = "en_IN.UTF-8";
  assert.match(app.regionFieldHtml("timezone"), /installer-suggested/);
  assert.match(app.regionFieldHtml("formats"), /installer-suggested/);
  app.timezoneChosen = true; app.timezoneSuggested = false; app.formatsChosen = true;
  assert.doesNotMatch(app.regionFieldHtml("timezone"), /Suggested/);
  assert.doesNotMatch(app.regionFieldHtml("formats"), /Suggested/);
  const source = fs.readFileSync(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  const handlers = source.slice(source.indexOf("  attachRegionPicker(name) {"), source.indexOf("  /** Review's Change"));
  assert.equal((handlers.match(/row\.querySelector\("\.installer-suggested"\)\?\.remove\(\);/g) || []).length, 2, "both pickers drop the badge in the same event as the choice");
});

test("opened from the icon it starts with the same page, and Continue goes to step 1", t => {
  liveStorage(t);
  const app = open(t, "?windowInstanceId=x");
  assert.equal(app.firstRun, false);
  assert.equal(app.view, "language");
  assert.match(app.renderAvailable(), /data-testid="installer-region-page"/);
  assert.match(app.renderNavigation(), /form="installer-language-form"[^>]*>Continue /);
  assert.doesNotMatch(app.renderNavigation(), /installer-back/, "nothing before it");
  assert.match(app.renderLanguageForm(), /data-next-view="back"/);
});

test("confirmed in the first run, the icon opens step 1 and the page is one Back away; not shown twice", t => {
  liveStorage(t);
  assert.equal(regionConfirmed(), false);
  rememberRegionConfirmed();
  assert.equal(globalThis.localStorage.getItem(REGION_CONFIRMED_KEY), "1");
  const app = open(t, "?windowInstanceId=x");
  assert.equal(app.view, "how");
  assert.match(app.renderNavigation(), /data-installer-view="language"/);
  // Continue on the page marks it confirmed (the submit handler).
  const source = fs.readFileSync(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.match(source, /suggestInstallerTimezone\(this\);\n\s*rememberRegionConfirmed\(\);\n\s*if \(this\.firstRun && !this\.returnView\) return this\.afterFirstLanguage\(\);/);
});

test("the live boot's first screen starts with the page even when it was confirmed before", t => {
  liveStorage(t); rememberRegionConfirmed();
  assert.equal(open(t, "?tab=first-run").view, "language");
});

test("the install steps' header is the logo and the steps: no settings strip, no network chip", t => {
  liveStorage(t);
  const app = open(t, "?windowInstanceId=x");
  app.disks = [DISK]; app.ensureChoice();
  for (const view of ["how", "who"]) {
    app.view = view; app.render();
    const html = app.workspaceHost.html;
    assert.match(html, /<header class="installer-topbar">[\s\S]*class="installer-logo"[\s\S]*class="installer-steps"/, view);
    assert.doesNotMatch(html, /installer-before|data-installer-region|installer-network-line|data-installer-change="(?:timezone|formats|network)"/, view);
    assert.doesNotMatch(html, /installer-offline-pill/, view);
  }
  app.network.phase = "offline"; app.network.online = false; app.online = false;
  app.view = "how"; app.render();
  assert.doesNotMatch(app.workspaceHost.html, /installer-before|installer-network-line|No internet\./);
});

test("offline, the page's network line says so and offers Connect, which opens the network step and comes back", t => {
  liveStorage(t);
  const app = open(t, "?windowInstanceId=x");
  app.network = { phase: "offline", online: false, dispose() {}, refreshWifi() {}, error: "", view: () => ({ phase: "offline", networks: [] }) };
  app.online = false;
  const page = app.renderAvailable();
  // One line: icon, sentence, then Connect as an inline link at the end.
  assert.match(page, /<p class="installer-field wide installer-network-line installer-status-bar warning"[^>]*>\s*<i class="bi bi-wifi-off" aria-hidden="true"><\/i><span role="status">No internet\. Connect to set your time zone and formats automatically — or continue without it\.<\/span><button type="button" class="installer-link-button" id="installer-region-connect">Connect<\/button><\/p>/);
  assert.match(page, /installer-status-bar warning[^>]*data-phase="offline"[\s\S]*No internet\. Connect to set your time zone and formats automatically — or continue without it\.[\s\S]*id="installer-region-connect"[^>]*>Connect</);
  assert.equal(app.onlineBadgeHtml(), "", "the page says it once, not again in the header");
  app.goToNetworkStep("language");
  assert.equal(app.view, "network");
  assert.match(app.renderNavigation(), /data-installer-view="language"/);
  assert.match(app.renderNavigation(), /id="installer-network-continue"[^>]*>Done /);
  app.leaveNetworkStep();
  assert.equal(app.view, "language");
});

test("Review lists the settings with Change: the page, then back to Review with a new plan only when they changed", async t => {
  liveStorage(t);
  const app = open(t, "?windowInstanceId=x");
  app.disks = [DISK]; app.ensureChoice();
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "Asia/Kolkata", formats: "en_IN.UTF-8" });
  const calls = [];
  let n = 0;
  app.rpc = async (method, params) => { calls.push({ method, params }); n += 1; return { id: `plan-${n}`, target: { size: 256e9 }, carry: {}, recoveryKey: null }; };
  app.view = "review";
  await app.createPlan();
  assert.equal(app.view, "review");
  app.carryOpen = true; // the settings are in "Comes with you", behind its Change
  const review = app.renderReviewStep();
  for (const id of ["language", "timezone", "formats"]) {
    assert.match(review, new RegExp(`<dt id="installer-review-${id}">[^<]*</dt><dd><span>[^<]+</span><button type="button" class="installer-link-button installer-summary-change" data-installer-change="language" aria-describedby="installer-review-${id}"`));
  }
  assert.match(review, /India — Kolkata/);

  app.openRegionPage();
  assert.equal(app.view, "language"); assert.equal(app.returnView, "review");
  assert.equal(app.windowTitleKey(), "Install AppMageOS");
  assert.doesNotMatch(app.renderAvailable(), /installer-welcome-hero/);
  assert.match(app.renderNavigation(), /data-installer-view="review"/);
  assert.match(app.renderNavigation(), /form="installer-language-form"[^>]*>Done /);

  // Nothing changed: the same plan, no new recovery key.
  await app.backToReview();
  assert.equal(app.view, "review"); assert.equal(app.plan.id, "plan-1"); assert.equal(calls.length, 1);

  // A zone picked on the page reaches the plan's profile; the person's choice is kept.
  app.openRegionPage();
  app.profile.timezone = "Europe/Madrid"; app.timezoneChosen = true;
  suggestInstallerTimezone(app);
  assert.equal(app.profile.timezone, "Europe/Madrid", "a guess never replaces a picked zone");
  await app.backToReview();
  assert.equal(app.view, "review"); assert.equal(app.plan.id, "plan-2");
  assert.equal(calls.at(-1).method, "InstallerRpc.createErasePlan");
  assert.equal(calls.at(-1).params.profile.timezone, "Europe/Madrid");
  assert.equal(calls.at(-1).params.profile.formats, app.profile.formats);
  assert.equal(calls.at(-1).params.profile.language, app.profile.language);
});

test("translated: the page's words are in all five dictionaries", () => {
  const source = fs.readFileSync(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  const page = source.slice(source.indexOf("  renderLanguageForm() {"), source.indexOf("  /** A Review row for a setting"));
  const keys = [...page.matchAll(/this\.t\("([^"]+)"\)/g)].map(m => m[1]);
  assert.ok(keys.includes("Language, region and time") && keys.includes("Suggested"));
  keys.push("Time zone", "Formats");
  for (const lang of ["en", "es", "ar", "ta", "hi"]) {
    const dict = JSON.parse(fs.readFileSync(new URL(`../../system-ui-server/src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const key of [...keys, "Connect", "No internet. Connect to set your time zone and formats automatically — or continue without it.", "Finding your time zone…", "Connected to the internet", "This network needs you to sign in", "Checking the internet connection…", "Change"]) {
      assert.ok(typeof dict[key] === "string" && dict[key], `${lang}: ${key}`);
    }
  }
});

test("RTL: the page and Review rows use logical properties only", () => {
  const source = fs.readFileSync(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  const css = source.slice(source.indexOf("/* Language, region and time: one card"), source.indexOf("/* The scrolling column."));
  // The four fields on the account form's two-column grid (one column under 620 px), equal heights.
  assert.doesNotMatch(css, /\.installer-region-form \{[^}]*grid-template-columns/);
  assert.match(source, /\.installer-profile-form \{ display: grid; grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(source, /@media \(max-width: 620px\) \{ \.installer-profile-form \{ grid-template-columns: 1fr; \}/);
  assert.match(css, /\.os-tz-change\.os-tz-select \{ min-block-size: var\(--os-field-height, 44px\); padding-block: var\(--os-space-1, 4px\); padding-inline: var\(--os-space-3, 12px\) 14px; border: 1px solid var\(--os-border-color[^;]*; border-radius: var\(--os-field-radius[^;]*; background: var\(--os-field-bg/, "the same box as the theme's selects");
  assert.match(css, /\.installer-region-picker \.os-tz-input \{ padding-inline: 40px 14px; \}/, "room for the search icon");
  assert.match(css, /\.installer-region-picker \.os-tz-option \{ display: grid; grid-template-columns: minmax\(0, 1fr\) auto;/, "a choice's name has the row; the check is at the end");
  assert.match(css, /\.os-tz-option-city, \.installer-region-picker \.os-tz-option-country \{ overflow-wrap: break-word; word-break: normal; \}/, "names wrap between words");
  assert.match(css, /\.installer-region-picker \.os-tz-option-side \{ grid-column: 1; grid-row: 2;/, "the detail under the name");
  assert.match(css, /\.installer-region-form\.installer-card \{ backdrop-filter: none; \}/, "nothing between the floating list and the window");
  assert.match(css, /\.installer-region-form \.installer-network-line \{ grid-column: 1 \/ -1; margin: 0; display: flex;/, "the network row is one line across the grid");
  assert.match(css, /\.installer-status-bar \{ padding-block-end: 12px; border-block-end: 1px solid/, "a divider under the status row");
  assert.match(css, /\.installer-status-bar \.installer-link-button \{ flex: 0 0 auto; margin-inline-start: auto; \}/, "Connect at the end of the row");
  assert.match(css, /margin-inline-end: -6px/);
  assert.doesNotMatch(css, /(?:^|[\s;{])(?:margin|padding|border)-(?:left|right)\b|(?:^|[\s;{])(?:left|right)\s*:|text-align:\s*(?:left|right)|float:/);
  assert.doesNotMatch(source, /\.installer-before/, "the strip's styles are gone");
});

test("the network row's words: offline asks to connect, finding while the guess is out, then connected", () => {
  assert.match(renderNetworkLine("offline"), /bi-wifi-off[\s\S]*No internet\. Connect to set your time zone and formats automatically — or continue without it\.<\/span><button[^>]*id="installer-region-connect">Connect</);
  assert.match(renderNetworkLine("sign-in"), /This network needs you to sign in[\s\S]*installer-region-connect/);
  assert.match(renderNetworkLine("connected", { finding: true }), /data-finding="true"[\s\S]*Finding your time zone…/);
  assert.doesNotMatch(renderNetworkLine("connected", { finding: true }), /installer-region-connect/);
  assert.match(renderNetworkLine("connected"), /bi-wifi[\s\S]*Connected to the internet/);
  assert.doesNotMatch(renderNetworkLine("offline", { finding: true }), /Finding/, "only once connected");
});

test("back online, the page finds the time zone and the unchosen time zone and formats follow it, marked Suggested", async t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  Object.assign(app.profile, { language: "en_US.UTF-8", timezone: "America/New_York", formats: "en_US.UTF-8" });
  app.timezoneSuggested = true; app.systemTimezone = ""; app.formatLocales = ["en_US.UTF-8", "en_IN.UTF-8"];
  app.network = { phase: "offline", online: false, dispose() {} }; app.online = false;
  assert.match(app.renderNetworkLine(), /No internet\. Connect/);
  let answer;
  const calls = [];
  app.rpc = (method) => { calls.push(method); return new Promise(resolve => { answer = resolve; }); };
  app.network = { phase: "connected", online: true, dispose() {} };
  app.onNetworkChanged();
  assert.deepEqual(calls, ["SystemRpc.guessLocation"], "asked when the network came back");
  assert.match(app.renderNetworkLine(), /Finding your time zone…/);
  answer({ timezone: "Asia/Kolkata", countryCode: "IN" });
  await new Promise(resolve => setTimeout(resolve, 0)); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(app.profile.timezone, "Asia/Kolkata", JSON.stringify({ geo: app.geo, chosen: app.formatsChosen, locales: app.formatLocales, fallback: app.formatsFallback }));
  assert.equal(app.profile.formats, "en_IN.UTF-8", JSON.stringify({ geo: app.geo, chosen: app.formatsChosen, locales: app.formatLocales, fallback: app.formatsFallback }));
  assert.equal(app.timezoneSuggested, true);
  assert.match(app.regionFieldHtml("timezone"), /installer-suggested[^>]*>Suggested</);
  assert.match(app.renderNetworkLine(), /Connected to the internet/);
  clearTimeout(app._geoFindingTimer);
});

test("the guess never replaces a picked zone, says nothing about finding, and the finding line has a deadline", async t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  Object.assign(app.profile, { timezone: "Europe/Madrid", formats: "es_ES.UTF-8" }); app.timezoneChosen = true; app.formatsChosen = true; app.systemTimezone = "";
  let answer;
  app.rpc = () => new Promise(resolve => { answer = resolve; });
  app.network = { phase: "connected", online: true, dispose() {} };
  app.onNetworkChanged();
  assert.doesNotMatch(app.renderNetworkLine(), /Finding/, "a picked zone is not being found");
  answer({ timezone: "Asia/Kolkata", countryCode: "IN" });
  await new Promise(resolve => setTimeout(resolve, 0)); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(app.profile.timezone, "Europe/Madrid"); assert.equal(app.profile.formats, "es_ES.UTF-8");
  clearTimeout(app._geoFindingTimer);
  // Deadline: past GEO_FINDING_MS the ordinary line, even if the answer never came.
  app.timezoneChosen = false; app._geoAsking = true; app._geoFindingUntil = Date.now() + 1000;
  assert.match(app.renderNetworkLine(), /Finding your time zone…/);
  app._geoFindingUntil = Date.now() - 1;
  assert.match(app.renderNetworkLine(), /Connected to the internet/);
  app._geoAsking = false;
});

test("an open list floats: fixed to the window, at least the field's width (320 px), inside the window, above when there is no room below, mirrored right to left", () => {
  const make = ({ field, view, dir = "ltr" }) => {
    const style = {};
    const list = { hidden: false, style, dataset: {}, getBoundingClientRect() {
      const left = parseFloat(style.left), width = parseFloat(style.inlineSize), maxH = parseFloat(style.maxBlockSize);
      const top = style.top !== "auto" ? parseFloat(style.top) : view.h - parseFloat(style.bottom) - maxH;
      return { left, right: left + width, top, bottom: top + maxH, width, height: maxH };
    } };
    const fieldEl = { getBoundingClientRect: () => field };
    const search = { querySelector: sel => (sel === ".os-tz-list" ? list : sel === ".os-tz-field" ? fieldEl : null) };
    const host = { querySelector: sel => (sel.includes(".os-tz-search:not([hidden])") ? search : null) };
    const win = { innerWidth: view.w, innerHeight: view.h, getComputedStyle: () => ({ direction: dir }) };
    return { host, win, list };
  };
  let m = make({ field: { left: 548, right: 926, top: 366, bottom: 410, width: 378 }, view: { w: 1078, h: 800 } });
  assert.deepEqual(placeRegionList(m.host, m.win), { up: false, left: 548, width: 378 });
  assert.equal(m.list.style.position, "fixed"); assert.equal(m.list.style.top, "414px"); assert.equal(m.list.style.maxBlockSize, "340px");
  m = make({ field: { left: 600, right: 860, top: 640, bottom: 684, width: 260 }, view: { w: 900, h: 760 } });
  const placed = placeRegionList(m.host, m.win);
  assert.equal(placed.up, true, "no room below: opens upward"); assert.equal(m.list.style.bottom, "124px");
  assert.equal(placed.width, 320, "at least 320 px"); assert.ok(placed.left + placed.width <= 900 - 8, "kept inside the window");
  m = make({ field: { left: 100, right: 360, top: 300, bottom: 344, width: 260 }, view: { w: 900, h: 760 }, dir: "rtl" });
  assert.equal(placeRegionList(m.host, m.win).left, 40, "right to left: lined up with the field's right edge");
  assert.equal(placeRegionList({ querySelector: () => null }, m.win), null, "nothing open, nothing placed");
});

test("account step: one card, no repeated heading, benefits as a plain list, the button the card's width", t => {
  liveStorage(t);
  const app = open(t, "?tab=first-run");
  app.account = { signedIn: false, pending: false };
  const html = app.renderAccountStep();
  assert.match(html, /<p class="installer-eyebrow">Optional<\/p><h2>Your AppMage Account<\/h2>/);
  assert.doesNotMatch(html, /APPMAGE ACCOUNT/, "the eyebrow does not repeat the title");
  assert.match(html, /<div class="installer-account-hero installer-card">\s*<ul class="installer-account-benefits"[\s\S]*Free includes[\s\S]*id="installer-account-signin"[\s\S]*installer-account-signin-note[\s\S]*<\/div>/, "benefits, plan line, button and note in one card");
  const css = OsInstallerApp.styles;
  assert.match(css, /\.installer-account-hero \{ display: grid; gap: 14px; justify-items: stretch; inline-size: 100%; box-sizing: border-box; text-align: start; \}/, "everything on the card's start edge");
  assert.match(css, /\.installer-account-benefits li \{ display: flex; align-items: center; gap: 12px; font-weight: 550; \}/, "no pill per row");
  assert.match(css, /\.installer-button\.primary\.installer-account-signin \{ inline-size: 100%;/, "the button fills the card");
});

test("first-run pages share one column, one top line and footer edges; step footers keep the page's gutter", t => {
  liveStorage(t);
  const app = open(t, "?tab=first-run");
  for (const view of ["language", "account", "try-or-install"]) {
    app.view = view; app.account = { signedIn: false };
    app.render();
    assert.match(app.workspaceHost.html, /class="installer-page [^"]*installer-page--first-run/, view);
  }
  app.view = "try-or-install"; app.render();
  assert.match(app.workspaceHost.html, /<p class="installer-eyebrow">Ready<\/p><h2>Try or Install<\/h2>/, "an eyebrow so the title sits where the others do");
  const css = OsInstallerApp.styles;
  assert.match(css, /\.installer-page\.installer-page--region, \.installer-page\.installer-page--first-run \{ --installer-column: clamp\(560px, 78vw, 820px\); \}/);
  assert.match(css, /\.installer-page--region \.installer-main, \.installer-page--first-run \.installer-main \{ align-content: start;/);
  assert.match(css, /\.installer-page--first-run \.installer-eyebrow \{ margin: 0; \}/);
  assert.match(css, /\.installer-navigation \.installer-quiet-forward \{ margin-inline-end: -10px; \}/, "Not now's words end on the column edge, as Back's start");
  assert.match(css, /\.installer-page:not\(\.installer-page--first-run\) \.installer-navigation \{ overflow: hidden; scrollbar-gutter: stable both-edges; \}/);
});

test("network page: the same centred heading and one card as the other first-run pages, behaviour unchanged", async t => {
  const { renderNetworkStep } = await import("../src/client/components/NetworkSelector.js");
  for (const phase of ["connected", "offline", "sign-in"]) {
    const html = renderNetworkStep({ phase, wifi: { available: true }, networks: [{ ssid: "Home", signal: 80, secured: true }] });
    assert.match(html, /<div class="installer-heading installer-heading--center"><p class="installer-eyebrow">NETWORK<\/p><h2>/, phase);
    assert.match(html, /<div class="installer-card installer-network-card">[\s\S]*data-network-hidden[\s\S]*data-ssid="Home"[\s\S]*<\/div>\s*<\/section>/, `${phase}: list, hidden network and rescan inside the card`);
  }
  liveStorage(t);
  const app = open(t, "?tab=first-run");
  app.view = "network"; app.network = { phase: "connected", online: true, dispose() {}, view: () => ({ phase: "connected", wifi: { available: false } }) };
  app.render();
  assert.match(app.workspaceHost.html, /class="installer-page [^"]*installer-page--first-run/, "the shared first-run column and top line");
  assert.match(OsInstallerApp.styles, /\.installer-network-card \.installer-network-list \{ border-radius: var\(--os-radius-md\); background: transparent; box-shadow: none; \}/, "no card inside the card");
});

test("offline with only language and keyboard to go on: no time zone preselected, formats the language's own, nothing Suggested", t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  Object.assign(app.profile, { language: "en_US.UTF-8", keyboard: "in", timezone: "", formats: "en_US.UTF-8" });
  app.network = { phase: "offline", online: false, dispose() {} }; app.online = false;
  suggestInstallerTimezone(app, "UTC");
  assert.equal(app.profile.timezone, "", "no zone from the keyboard");
  assert.equal(app.profile.formats, "en_US.UTF-8", "English (United States) formats");
  app.view = "language"; app.render();
  const page = app.workspaceHost.html;
  assert.match(page, /<button type="button" class="os-tz-change os-tz-select os-tz-select--empty" id="installer-timezone-change"[^>]*title="Choose your time zone"[^>]*>[\s\S]*?<strong class="os-tz-place">Choose your time zone<\/strong>/, "placeholder-style field that still opens the search");
  assert.match(page, /data-unset="true"/);
  assert.match(page, /<input type="hidden" name="timezone" value="">/);
  assert.doesNotMatch(page, /installer-suggested/, "neither field is Suggested");
  assert.match(page, /No internet\. Connect to set your time zone and formats automatically/);
  assert.match(OsInstallerApp.styles + fs.readFileSync(new URL("../../system-ui-server/src/client/components/OsTimezonePicker.js", import.meta.url), "utf8"), /\.os-tz-select--empty \.os-tz-place \{ color: var\(--bs-secondary-color\); font-weight: 400; \}/);
  assert.equal(app.timezoneHint, "Asia/Kolkata", "the keyboard's country still goes first in the list");
});

test("the location answer arriving later fills the empty time zone and the formats, both Suggested; a picked zone stays", async t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  Object.assign(app.profile, { language: "en_US.UTF-8", keyboard: "us", timezone: "", formats: "en_US.UTF-8" });
  app.formatLocales = ["en_US.UTF-8", "en_IN.UTF-8"];
  suggestInstallerTimezone(app, "UTC");
  let answer;
  app.rpc = () => new Promise(resolve => { answer = resolve; });
  app.network = { phase: "connected", online: true, dispose() {} };
  app.onNetworkChanged();
  answer({ timezone: "Asia/Kolkata", countryCode: "IN" });
  await new Promise(resolve => setTimeout(resolve, 0)); await new Promise(resolve => setTimeout(resolve, 0));
  clearTimeout(app._geoFindingTimer);
  assert.equal(app.profile.timezone, "Asia/Kolkata");
  assert.equal(app.profile.formats, "en_IN.UTF-8");
  assert.match(app.regionFieldHtml("timezone"), /installer-suggested[^>]*>Suggested</);
  assert.match(app.regionFieldHtml("formats"), /installer-suggested[^>]*>Suggested</);
  assert.doesNotMatch(app.regionFieldHtml("timezone"), /os-tz-select--empty/);
});

test("Review without a time zone: Not set with Change, a plain reason, Install off and no plan asked for; choosing one makes the plan", async t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?windowInstanceId=x");
  app.disks = [DISK]; app.ensureChoice();
  Object.assign(app.profile, { fullName: "Meera", username: "meera", computerName: "meera-pc", password: "a-long-password", timezone: "", formats: "en_US.UTF-8" });
  const calls = [];
  app.rpc = async (method, params) => { calls.push({ method, params }); return { id: "plan-1", target: { size: 256e9 }, carry: {}, recoveryKey: null }; };
  app.view = "review";
  await app.createPlan();
  assert.equal(app.view, "review");
  assert.deepEqual(calls, [], "no plan without a time zone (the daemon would refuse it)");
  const review = app.renderReviewStep();
  assert.match(review, /<dt id="installer-review-timezone">Time zone<\/dt><dd><span>Not set<\/span><button[^>]*data-installer-change="language"/);
  assert.match(review, /data-testid="installer-review-no-timezone"[^>]*>[\s\S]*Choose a time zone first\./);
  assert.match(app.renderNavigation(), /id="installer-install-now"[^>]*disabled/);
  app.openRegionPage();
  app.profile.timezone = "Asia/Kolkata"; app.timezoneChosen = true;
  await app.backToReview();
  assert.equal(calls.length, 1, "the plan is made once a zone is chosen");
  assert.equal(calls[0].params.profile.timezone, "Asia/Kolkata");
  assert.doesNotMatch(app.renderReviewStep(), /Not set|installer-review-no-timezone/);
});

test("on the live session a time zone is applied to the system at once, through Settings' own save, and read back", async t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  const calls = [];
  let systemZone = "UTC";
  app.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "OSConfigurationRpc.getSettings") return params.withRevision ? { settings: { timezone: systemZone, ntp: true, use24h: false }, revision: "r1" } : { timezone: systemZone };
    if (method === "OSConfigurationRpc.saveSettings") { systemZone = params.settings.timezone; return true; }
    return { ok: true };
  };
  app.profile.timezone = "Asia/Kolkata";
  await app.applyTimezone();
  const save = calls.find(c => c.method === "OSConfigurationRpc.saveSettings");
  assert.deepEqual(save.params, { name: "locale", settings: { timezone: "Asia/Kolkata", ntp: true, use24h: false }, expectedRevision: "r1", base: { timezone: "UTC", ntp: true, use24h: false } }, "the locale save Settings › Date & Time makes (timedated), keeping the other keys");
  assert.equal(calls.at(-1).method, "OSConfigurationRpc.getSettings", "read back");
  calls.length = 0;
  await app.applyTimezone();
  assert.equal(calls.filter(c => c.method === "OSConfigurationRpc.saveSettings").length, 0, "already the system's: nothing written");
  app.profile.timezone = ""; calls.length = 0;
  await app.applyTimezone();
  assert.deepEqual(calls, [], "no zone chosen: the live clock is left alone");
  // Refused by the system: logged, never claimed.
  const warned = [];
  Object.defineProperty(app, "log", { configurable: true, value: { warn: (...a) => warned.push(a), debug() {}, info() {} } });
  app.rpc = async (method, params) => (method === "OSConfigurationRpc.getSettings" ? (params.withRevision ? { settings: { timezone: "UTC" }, revision: "r2" } : { timezone: "UTC" }) : true);
  app.profile.timezone = "Europe/Madrid";
  await app.applyTimezone();
  assert.deepEqual(warned[0], ["installer.timezone", { code: "NOT_APPLIED" }]);
});

test("the location answer filling the zone applies it and the formats that follow it; picks, language and keyboard apply when made", async t => {
  liveStorage(t); resetTimezoneTable(ROWS);
  const app = open(t, "?tab=first-run");
  Object.assign(app.profile, { language: "en_US.UTF-8", keyboard: "us", timezone: "", formats: "en_US.UTF-8" });
  app.formatLocales = ["en_US.UTF-8", "en_IN.UTF-8"];
  suggestInstallerTimezone(app, "UTC");
  const calls = [];
  app.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "SystemRpc.guessLocation") return { timezone: "Asia/Kolkata", countryCode: "IN" };
    if (method === "OSConfigurationRpc.getSettings") return params.withRevision ? { settings: { timezone: "UTC" }, revision: "r1" } : { timezone: "Asia/Kolkata" };
    return true;
  };
  app.network = { phase: "connected", online: true, dispose() {} };
  app.onNetworkChanged();
  for (let i = 0; i < 8; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
  clearTimeout(app._geoFindingTimer);
  assert.equal(calls.find(c => c.method === "OSConfigurationRpc.saveSettings")?.params.settings.timezone, "Asia/Kolkata");
  assert.deepEqual(calls.find(c => c.method === "OSConfigurationRpc.setSetting" && c.params.key === "formats")?.params, { group: "locale", key: "formats", value: "en_IN.UTF-8" });
  const source = fs.readFileSync(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.match(source, /suggestInstallerFormats\(this\);\s*this\.refreshRegionPickers\(\{ only: "formats" \}\);\s*this\.applyTimezone\(\);\s*if \(!this\.formatsChosen\) this\.applyFormats\(\);/, "a picked zone applies at once");
  assert.match(source, /querySelector\("#installer-keyboard-select"\)\?\.addEventListener\("change", event => \{\s*this\.profile\.keyboard = [^;]+;\s*this\.profile\.keyboardVariant = "";\s*this\.applyLanguageAndKeyboard\(\);/, "a keyboard applies when picked");
  assert.match(source, /this\.profile\.language = String\(event\.currentTarget\.value \|\| this\.profile\.language\);\s*this\.applyLanguageAndKeyboard\(\);/, "a language applies when picked");
});

test("the region page's keyboard select has the id its live-apply handler is bound to", t => {
  liveStorage(t);
  const app = open(t, "?tab=first-run");
  app.view = "language"; app.render();
  assert.match(app.workspaceHost.html, /<select name="keyboard" id="installer-keyboard-select">/);
  assert.match(app.workspaceHost.html, /<select name="language" id="installer-language-select">/);
});

test("step 2 keeps what is typed: a redraw while typing puts the names and passwords back", t => {
  liveStorage(t);
  const app = open(t, "?windowInstanceId=x");
  const make = () => {
    const listeners = {};
    const field = name => ({ name, value: "", listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); } });
    const fields = { fullName: field("fullName"), username: field("username"), computerName: field("computerName"), password: field("password"), passwordConfirmation: field("passwordConfirmation") };
    const form = { querySelector: sel => fields[(sel.match(/name='([^']+)'/) || [])[1]] || null, addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } };
    const type = (name, value) => { fields[name].value = value; (fields[name].listeners.input || []).forEach(fn => fn()); (listeners.input || []).forEach(fn => fn({ target: fields[name] })); };
    return { form, fields, type };
  };
  let page = make();
  app.workspaceHost = { ...app.workspaceHost, querySelector: sel => (sel === "#installer-profile-form" ? page.form : null) };
  app.attachProfileEvents();
  page.type("fullName", "Meera Iyer");
  page.type("password", "a-long-password"); page.type("passwordConfirmation", "a-long-pass");
  assert.equal(app.profile.fullName, "Meera Iyer");
  assert.equal(app.profile.username, "meera", "the suggestion is kept too");
  assert.equal(app.profile.computerName, "meera-pc");
  // Redraw: new fields; names come from the profile in the markup, passwords are put back by script.
  page = make();
  app.attachProfileEvents();
  assert.equal(page.fields.password.value, "a-long-password");
  assert.equal(page.fields.passwordConfirmation.value, "a-long-pass");
  page.fields.username.value = app.profile.username; page.fields.computerName.value = app.profile.computerName;
  page.type("fullName", "Jordan Lee");
  assert.equal(app.profile.fullName, "Jordan Lee");
  assert.equal(app.profile.username, "jordan", "an untyped username still follows the name after a redraw");
  page.type("username", "jl");
  page = make(); app.attachProfileEvents();
  page.fields.username.value = app.profile.username; page.fields.computerName.value = app.profile.computerName;
  page.type("fullName", "Jordan Lee Smith");
  assert.equal(app.profile.username, "jl", "a typed username is never replaced, even after a redraw");
  const source = fs.readFileSync(new URL("../src/client/components/OsInstallerApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /name="password"[^>]*value=/, "passwords never go into the markup");
});

test("opening the installer again: the zone chosen before stays, also when the network answers first", async t => {
  liveStorage(t); resetTimezoneTable(ROWS); rememberRegionConfirmed();
  const app = open(t), asked = [], saved = [];
  app.profile.timezone = ""; app.render = () => {};
  let zoneIsRead; const zone = new Promise(done => { zoneIsRead = done; });
  app.rpc = async (method, params) => {
    asked.push(method);
    if (method === "SystemRpc.getTimezone") { await zone; return { timezone: "Europe/Madrid" }; }
    if (method === "SystemRpc.guessLocation") return { timezone: "Asia/Kolkata", countryCode: "IN" };
    if (method === "OSConfigurationRpc.saveSettings") saved.push(params.settings.timezone);
    return method === "OSConfigurationRpc.getSettings" ? { timezone: "Europe/Madrid", settings: { timezone: "Europe/Madrid" } } : null;
  };
  const live = app.loadLiveState();
  app.askWhereThisIs();                       // the network model says "online"
  await new Promise(done => setTimeout(done, 20));
  zoneIsRead(); await live;
  await new Promise(done => setTimeout(done, 20));
  assert.equal(app.profile.timezone, "Europe/Madrid");
  assert.deepEqual(saved.filter(one => one && one !== "Europe/Madrid"), []);
  assert.ok(asked.includes("SystemRpc.guessLocation"), "the location is still asked for once the zone is known");
});
