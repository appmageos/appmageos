// Browser-level Settings page: homepage, default search engine, downloads
// location, default zoom, restore-tabs-on-startup -- previously each of
// these was either hardcoded in a different file or not configurable at
// all. Deliberately excludes anything about the *current page*
// (permissions, zoom-for-this-page) -- that lives behind the lock icon or
// the page's own right-click menu instead.
export class SettingsPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;
    const settings = props.settings || {};
    const engines = props.searchEngines || {};

    const header = host.el("div", "obtp-title");
    header.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg> <span>${host.t("Browser Settings")}</span>`;
    host.container.append(header);

    const form = host.el("div");
    form.style.display = "flex";
    form.style.flexDirection = "column";
    form.style.gap = "10px";

    // General Section
    const generalCard = host.el("div");
    generalCard.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
    generalCard.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08))";
    generalCard.style.borderRadius = "var(--os-radius-sm, 8px)";
    generalCard.style.padding = "10px 12px";

    const homeLabel = host.el("div", "obtp-row-main", host.t("Homepage"));
    homeLabel.style.marginBlockEnd = "6px";
    const homeInput = host.el("input", "obtp-input");
    homeInput.value = settings.homepage || "about:newtab";
    homeInput.style.inlineSize = "100%";
    generalCard.append(homeLabel, homeInput);
    form.append(generalCard);

    // Search Section
    const searchCard = host.el("div");
    searchCard.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
    searchCard.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08))";
    searchCard.style.borderRadius = "var(--os-radius-sm, 8px)";
    searchCard.style.padding = "10px 12px";

    const engineRow = host.el("div");
    engineRow.style.display = "flex";
    engineRow.style.alignItems = "center";
    engineRow.style.justifyContent = "space-between";
    engineRow.style.gap = "8px";

    const engineLabel = host.el("span", "obtp-row-main", host.t("Default search engine"));
    const engineSelect = host.el("select", "obtp-select");
    for (const [value, engine] of Object.entries(engines)) {
      const opt = host.el("option", "", engine.label);
      opt.value = value;
      if (value === settings.searchEngine) opt.selected = true;
      engineSelect.append(opt);
    }
    engineRow.append(engineLabel, engineSelect);

    const customUrlInput = host.el("input", "obtp-input");
    customUrlInput.value = settings.searchEngineCustomUrl || "";
    customUrlInput.placeholder = "https://example.com/search?q=";
    customUrlInput.style.inlineSize = "100%";
    customUrlInput.style.marginBlockStart = "8px";
    customUrlInput.hidden = settings.searchEngine !== "custom";

    searchCard.append(engineRow, customUrlInput);
    engineSelect.addEventListener("change", () => {
      customUrlInput.hidden = engineSelect.value !== "custom";
    });
    form.append(searchCard);

    // Downloads Section
    const dlCard = host.el("div");
    dlCard.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
    dlCard.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08))";
    dlCard.style.borderRadius = "var(--os-radius-sm, 8px)";
    dlCard.style.padding = "10px 12px";

    const dlLabel = host.el("div", "obtp-row-main", host.t("Downloads location"));
    dlLabel.style.marginBlockEnd = "6px";
    const downloadsInputRow = host.el("div", "obtp-toolbar");
    const downloadsInput = host.el("input", "obtp-input");
    downloadsInput.value = settings.downloadsDir || "";
    downloadsInput.placeholder = host.t("Default (Downloads folder)");
    downloadsInput.style.flex = "1 1 auto";
    const browseBtn = host.button("obtp-btn", host.t("Browse…"), () => host.interact("browse-downloads-dir", chosen()));
    downloadsInputRow.append(downloadsInput, browseBtn);
    dlCard.append(dlLabel, downloadsInputRow);
    form.append(dlCard);

    // Zoom & Options Section
    const zoomCard = host.el("div");
    zoomCard.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
    zoomCard.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08))";
    zoomCard.style.borderRadius = "var(--os-radius-sm, 8px)";
    zoomCard.style.padding = "10px 12px";

    const zoomRow = host.el("div");
    zoomRow.style.display = "flex";
    zoomRow.style.alignItems = "center";
    zoomRow.style.justifyContent = "space-between";
    zoomRow.style.gap = "8px";
    zoomRow.style.marginBlockEnd = "8px";

    const zoomLabel = host.el("span", "obtp-row-main", host.t("Default zoom level"));
    const zoomSelect = host.el("select", "obtp-select");
    const levels = [0.5, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 2], zoomNow = Number(settings.defaultZoom) || 1;
    for (const level of levels.includes(zoomNow) ? levels : [...levels, zoomNow].sort((a, b) => a - b)) {
      const opt = host.el("option", "", `${Math.round(level * 100)}%`);
      opt.value = String(level);
      if (Number(settings.defaultZoom) === level) opt.selected = true;
      zoomSelect.append(opt);
    }
    zoomRow.append(zoomLabel, zoomSelect);

    const restoreRow = host.el("label", "obtp-check-row");
    restoreRow.style.margin = "0";
    restoreRow.style.padding = "6px 0";
    const restoreInput = host.el("input", "obtp-checkbox");
    restoreInput.type = "checkbox";
    restoreInput.checked = settings.restoreTabsOnStartup !== false;
    restoreRow.append(restoreInput, host.el("span", "obtp-row-main", host.t("Restore tabs on startup")));

    const trackingRow = host.el("label", "obtp-check-row");
    trackingRow.style.margin = "0";
    trackingRow.style.padding = "6px 0";
    const trackingInput = host.el("input", "obtp-checkbox");
    trackingInput.type = "checkbox";
    trackingInput.checked = settings.trackingPreventionEnabled !== false;
    trackingRow.append(trackingInput, host.el("span", "obtp-row-main", host.t("Enable tracking prevention")));

    const spellingRow = host.el("label", "obtp-check-row");
    spellingRow.style.margin = "0";
    spellingRow.style.padding = "6px 0";
    const spellingInput = host.el("input", "obtp-checkbox");
    spellingInput.type = "checkbox";
    spellingInput.checked = settings.spellCheck !== false;
    spellingRow.append(spellingInput, host.el("span", "obtp-row-main", host.t("Check spelling in text fields (English and Spanish)")));

    // Hidden tabs idle this long are discarded to free memory and reloaded when selected.
    const saverRow = host.el("label", "obtp-check-row");
    const saver = host.el("input", "obtp-checkbox");
    saver.type = "checkbox";
    saver.checked = settings.memorySaver === true;
    saverRow.append(saver, host.el("span", "obtp-row-main", host.t("Memory saver")));
    const discardRow = host.el("label");
    discardRow.style.display = "flex";
    discardRow.style.alignItems = "center";
    discardRow.style.justifyContent = "space-between";
    discardRow.style.gap = "8px";
    discardRow.style.paddingBlockStart = "6px";
    const discardLabel = host.el("span", "obtp-row-main", host.t("Free memory from background tabs after"));
    const discardSelect = host.el("select", "obtp-select");
    discardSelect.disabled = !saver.checked;
    saver.onchange = () => { discardSelect.disabled = !saver.checked; };
    const discardMinutes = Number(settings.discardIdleMinutes) || 10;
    const idleTimes = [[5, "5 minutes"], [10, "10 minutes"], [30, "30 minutes"], [60, "1 hour"]];
    if (!idleTimes.some(([minutes]) => minutes === discardMinutes)) idleTimes.unshift([discardMinutes, "{count} minutes"]);
    for (const [minutes, label] of idleTimes) {
      const opt = host.el("option", "", host.t(label, { count: minutes }));
      opt.value = String(minutes);
      if (discardMinutes === minutes) opt.selected = true;
      discardSelect.append(opt);
    }
    discardRow.append(discardLabel, discardSelect);

    zoomCard.append(zoomRow, restoreRow, trackingRow, spellingRow, saverRow, discardRow);
    form.append(zoomCard);
    host.container.append(form);

    // What the page shows now: also sent with Browse, so that no change is lost when the folder comes back.
    const chosen = () => ({
      homepage: homeInput.value.trim() || "about:newtab",
      searchEngine: engineSelect.value,
      searchEngineCustomUrl: customUrlInput.value.trim(),
      downloadsDir: downloadsInput.value.trim(),
      defaultZoom: Number(zoomSelect.value),
      restoreTabsOnStartup: restoreInput.checked,
      trackingPreventionEnabled: trackingInput.checked,
      spellCheck: spellingInput.checked,
      memorySaver: saver.checked,
      discardIdleMinutes: Number(discardSelect.value)
    });
    if (props.problem) {
      const problem = host.el("div", "obtp-failed", host.t(props.problem));
      problem.setAttribute("role", "alert");
      host.container.append(problem);
    }
    const actions = host.el("div", "obtp-actions");
    actions.append(
      host.button("obtp-btn", host.t("Cancel"), () => host.finish("cancel")),
      // Asked, not finished: the page stays until the Browser has taken the settings, and shows why when it did not.
      host.button("obtp-btn obtp-btn-primary", host.t("Save"), () => host.interact("save", chosen()))
    );
    host.container.append(actions);
  }
}
