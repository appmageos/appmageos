import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { contractError, controlOwnsKey, fieldOwnsKey } from "@appmage/app-sdk/component";
import { command, state } from "@appmage/app-sdk/component";
import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { tellOpenFailed } from "../../OpenFailure.js";
import { leftOutOf, reportedResults } from "../../ReportedResults.js";
import { relativeTime } from "../../RelativeTime.js";
import { EMPTY_TEXT, ListPointer, SearchRun, withLateResults } from "../../SearchRun.js";

export class OsAppLauncher extends DesktopComponentBase {
  static RECENT_KEY = "appmage.launcher.recent";
  launcherState = state({
    id: "desktop.launcher.state", description: "Bounded live launcher query/category and result identities; excludes provider action payloads. Results of private kinds, such as what the person copied, are not listed or counted (leftOut)."
  }, function () {
    const results = reportedResults(this.omniResults), left = this.searchQuery ? leftOutOf(this.omniPrivateKinds) : {};
    return {
      active: this.isLauncherReady(), query: this.searchQuery, category: this.activeCategory,
      revision: this._resultRevision || 0, loading: Boolean(this.isSearching), error: this.searchError || null, actionError: this.actionError || null,
      // A choice that is not told would say that a result of a left-out kind is chosen, so none is told.
      selectedItemId: left.leftOut ? null : this.selectedItemId, categories: this.buildCategoryTabs(this.apps).slice(0, 32),
      apps: (this.filteredApps || []).slice(0, 128).map(app => ({ id: app.id, name: String(app.name || "").slice(0, 256) })),
      totalResults: results.length, truncated: results.length > 128, ...left,
      results: results.slice(0, 128).map(item => ({ id: item.id, providerId: item.providerId,
        title: String(item.title || "").slice(0, 256), actions: (item.actions || []).slice(0, 16).map(action => ({ id: action.id, elevated: Boolean(action.elevated) })) }))
    };
  });

  activateApp = command({
    id: "desktop.launcher.app.activate", risk: "local-write", description: "Launch one exact app from the current grid revision; verify its tracked window when available.",
    inputSchema: { type: "object", additionalProperties: false, required: ["appId", "revision"], properties: {
      appId: { type: "string", maxLength: 256 }, revision: { type: "integer", minimum: 0 }, windowInstanceId: { type: "string", maxLength: 128 }
    } },
    enabled() { return this.isLauncherReady(); },
    async verify({ appId }, result, { signal } = {}) {
      if (result.taskId) {
        const tasks = await this.rpc("TaskRunnerRpc.listTasks", {});
        const admitted = tasks.find(task => task.id === result.taskId && task.metadata?.launchTargetId === appId);
        return { passed: Boolean(admitted && ["pending", "running", "completed"].includes(admitted.status)),
          scope: "task-admitted", taskId: result.taskId };
      }
      if (result.windowObserved) return { passed: true, scope: "provider-window" };
      if (!result.windowInstanceId) return { passed: false, scope: "tracked-window", reason: "launch-has-no-window-identity" };
      const deadline = Date.now() + 3000;
      do {
        if (signal?.aborted) throw contractError("CANCELLED", "Launch verification cancelled");
        const windows = await this.rpc("DesktopWindowRpc.listWindows");
        if (signal?.aborted) throw contractError("CANCELLED", "Launch verification cancelled");
        const matches = windows.filter(item => item.appId === appId && item.windowInstanceId === result.windowInstanceId);
        if (matches.length) return { passed: matches.length === 1, scope: "tracked-window", matchCount: matches.length };
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      return { passed: false, scope: "tracked-window", reason: "window-not-observed-before-deadline" };
    }
  }, async function ({ appId, revision, windowInstanceId }, { signal }) {
    if (signal.aborted) throw contractError("CANCELLED", "Launcher operation cancelled");
    if (revision !== this._resultRevision) throw contractError("STALE_TARGET", "Launcher results changed");
    if (this.searchQuery || this.isSearching) throw contractError("CONTROL_NOT_ACTIONABLE", "Use application grid activation only outside search mode");
    const matches = (this.filteredApps || []).filter(app => app.id === appId);
    if (!matches.length) throw contractError("TARGET_NOT_FOUND", "Application is not in the current launcher grid");
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Duplicate launcher application identity");
    if (windowInstanceId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(windowInstanceId)) throw contractError("INVALID_COMMAND_INPUT", "Invalid explicit window identity");
    const launched = await this.handleLaunch(matches[0], { strict: true,
      ...(windowInstanceId ? { windowInstanceId, startupIntent: "new" } : {}) });
    return { appId, windowInstanceId: launched.windowInstanceId || null, mode: launched.mode || null,
      ...(launched.taskId && launched.id === appId ? { taskId: launched.taskId } : {}),
      ...(launched.windowObserved === true && launched.appId === appId ? { windowObserved: true } : {}) };
  });

  setSearch = command({
    id: "desktop.launcher.search.set", risk: "local-write", description: "Search visible launcher with a bounded query; verify the settled query, not action execution.",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", maxLength: 256 } } },
    enabled() { return this.isLauncherReady(); },
    verify({ query }) { return { passed: this.isLauncherReady() && this.searchQuery === query.trim().toLowerCase() && !this.isSearching && !this.searchError, scope: "ui-search" }; }
  }, async function ({ query }, { signal }) {
    await this.onSearchInput(query, { strict: true, signal });
    return { query: this.searchQuery, revision: this._resultRevision, count: reportedResults(this.omniResults).length, ...(this.searchQuery ? leftOutOf(this.omniPrivateKinds) : {}) };
  });

  chooseCategory = command({
    id: "desktop.launcher.category.select", risk: "local-write", description: "Select a discovered launcher category, preserving real category identities rather than translated labels.",
    inputSchema: { type: "object", additionalProperties: false, required: ["category"], properties: { category: { type: "string", maxLength: 64 } } },
    enabled() { return this.isLauncherReady(); },
    verify({ category }) { return { passed: this.isLauncherReady() && this.activeCategory === category, scope: "ui" }; }
  }, function ({ category }) { return this.selectCategory(category); });

  isLauncherReady() { return Boolean(this.active && this.root?.isConnected); }

  constructor(config = {}) {
    super(config);
    this.apps = [];
    this.filteredApps = [];
    this.omniResults = [];
    this.omniCategories = [];
    this.selectedIndex = -1;
    this.selectedItemId = null;
    this.searchQuery = "";
    this.activeCategory = "All";
    this.active = false;
    this.activeActionMenuIndex = -1;
    this.spinnerTimer = null;
    this.isSearching = false;
    this._searchGeneration = 0;
    this._resultRevision = 0;
    this.actionError = null;
  }

  resetState() {
    this.closeAppMenu();
    const list = this.root?.querySelector(".os-launcher-grid-wrapper");
    if (list) list.scrollTop = 0;
    this._searchGeneration++;
    this._resultRevision++;
    this._run?.cancel();
    this._run = null;
    this.sayStatus("");
    this.searchError = null;
    this.isSearching = false;
    const wasFiltered = this.activeCategory !== "All" || Boolean(this.searchQuery);
    this.activeCategory = "All";
    this.searchQuery = "";
    this.omniResults = [];
    this.omniCategories = [];
    this.selectedIndex = -1;
    this.selectedItemId = null;
    this.activeActionMenuIndex = -1;
    this.hideSpinner();

    const catContainer = this.root?.querySelector(".os-launcher-categories");
    if (catContainer) {
      catContainer.querySelectorAll(".cat-btn").forEach(b => {
        const isAll = (b.dataset.category === "All");
        b.classList.toggle("active", isAll);
        b.setAttribute("aria-selected", isAll ? "true" : "false");
        b.tabIndex = isAll ? 0 : -1;
      });
      catContainer.scrollLeft = 0;
      requestAnimationFrame(() => {
        this.updateCategoryScrollButtons?.();
      });
    }

    const searchInput = this.root?.querySelector(".os-launcher-search");
    if (searchInput && searchInput.value) {
      searchInput.value = "";
    }

    if (this.root && wasFiltered) {
      this.filterAndRenderApps(this.root);
    }
    this.setLauncherActionError(null);
  }

  onLanguageChanged(language, dir) {
    if (!this.root) return;
    const searchInput = this.root.querySelector(".os-launcher-search");
    if (searchInput) {
      searchInput.placeholder = this.t("Search apps, settings, contacts, files, math...");
      searchInput.setAttribute("aria-label", this.t("Search"));
    }
    const spinner = this.root.querySelector(".os-launcher-spinner");
    if (spinner) spinner.title = this.t("Searching...");
    const prevBtn = this.root.querySelector("#cat-scroll-left");
    if (prevBtn) {
      prevBtn.setAttribute("aria-label", this.t("Scroll left"));
      prevBtn.title = this.t("Scroll left");
    }
    const nextBtn = this.root.querySelector("#cat-scroll-right");
    if (nextBtn) {
      nextBtn.setAttribute("aria-label", this.t("Scroll right"));
      nextBtn.title = this.t("Scroll right");
    }
    this.rebuildCategoryTabs(this.root);
    this.filterAndRenderApps(this.root);
  }

  /** Built while the desktop is idle (the apps list and grid), so the first open is fast. */
  async prepare() {
    if (!this.root || this.active) return;
    if (!this.apps || this.apps.length === 0) await this.loadApps(this.root);
    else {
      this.filterAndRenderApps(this.root);
      await this.renderSections(this.root).catch((err) => this.log.warn("Launcher sections failed", err));
    }
  }

  activate() {
    this.active = true;
    this.registerActiveListeners();
    this.resetState();
    if (!this.apps || this.apps.length === 0) {
      this.loadApps(this.root);
    } else if (this.root) {
      // App and language changes rebuild the grid in place. Keyboard navigation
      // changes tab stops and selection, so discard that state on the next open.
      const grid = this.root.querySelector(".os-launcher-grid");
      if (!grid?.querySelector(".os-launcher-app") || grid.querySelector("[aria-selected], .selected")) {
        this.rebuildCategoryTabs(this.root);
        this.filterAndRenderApps(this.root);
      }
      // Recently opened files change between opens.
      if (document.documentElement.dataset.launcherRecommended === "true") this.renderSections(this.root).catch((err) => this.log.warn("Launcher sections failed", err));
    }
    this.focusInput();
    // The workspace overview hands its search text over (Enter with no single window matching).
    const query = String(this.config?.readTransientProps?.()?.query || "").slice(0, 256);
    const searchInput = query ? this.root?.querySelector(".os-launcher-search") : null;
    if (searchInput) {
      searchInput.value = query;
      this.onSearchInput(query).catch((err) => this.log.warn("Launcher hand-off search failed", err));
    }
    requestAnimationFrame(() => {
      this.updateCategoryScrollButtons?.();
    });
  }

  deactivate() {
    this.active = false;
    this.suspended = false;
    this.resetState();
    this.unregisterActiveListeners();
  }

  /** A surface is stacked above (Quick Look): keys and focus are its until resume(). */
  suspend() {
    this.suspended = true;
  }

  resume() {
    this.suspended = false;
  }

  /** The search results Quick Look can show: files and folders, with their place in the list. */
  quickLookItems() {
    return this.omniResults.filter(item => typeof item?.payload?.filePath === "string")
      .map(item => ({ id: item.id, path: item.payload.filePath, name: item.title, isDir: Boolean(item.payload.isDir) }));
  }

  /**
   * Space on a file result: Quick Look above the launcher, which stays as it was underneath.
   * files: the list it steps through (search results, or the Recommended files).
   */
  async quickLook(item, files = this.quickLookItems()) {
    const index = files.findIndex(file => file.id === item?.id);
    if (index < 0) return null;
    return this.rpc("DesktopWindowRpc.openTransientSurface", {
      component: "quick_look", lane: "stacked", placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true },
      props: { items: files.map(({ path, name, isDir }) => ({ path, name, isDir })), index }
    });
  }

  focusInput() {
    const searchInput = this.root?.querySelector(".os-launcher-search");
    if (searchInput) {
      searchInput.focus();
    }
  }

  registerActiveListeners() {
    this.requestClose = () => {
      window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
    };

    this.focusInputHandler = () => { if (!this.suspended) this.focusInput(); };
    window.addEventListener("focus", this.focusInputHandler);

    this.visibilityHandler = () => {
      if (!document.hidden && !this.suspended) this.focusInput();
    };
    document.addEventListener("visibilitychange", this.visibilityHandler);

    this.windowKeyHandler = (e) => {
      if (this.active && this.root && !this.suspended) {
        this.onKeyDown?.(e);
      }
    };
    window.addEventListener("keydown", this.windowKeyHandler);
  }

  unregisterActiveListeners() {
    this.requestClose = null;
    if (this.focusInputHandler) {
      window.removeEventListener("focus", this.focusInputHandler);
      this.focusInputHandler = null;
    }
    if (this.visibilityHandler) {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.windowKeyHandler) {
      window.removeEventListener("keydown", this.windowKeyHandler);
      this.windowKeyHandler = null;
    }
  }

  showSpinner() {
    if (this.spinnerTimer) clearTimeout(this.spinnerTimer);
    this.spinnerTimer = setTimeout(() => {
      const spinner = this.root?.querySelector(".os-launcher-spinner");
      if (spinner) spinner.classList.add("visible");
    }, 120);
  }

  hideSpinner() {
    if (this.spinnerTimer) {
      clearTimeout(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    const spinner = this.root?.querySelector(".os-launcher-spinner");
    if (spinner) spinner.classList.remove("visible");
  }

  async render() {
    this.applyStyles();

    const root = this.el("section", "os-launcher");
    this.root = root;

    root.addEventListener("click", (e) => {
      if (e.target === root || e.target.classList.contains("os-launcher-grid-wrapper")) {
        if (this.activeActionMenuIndex >= 0) {
          this.closeActionMenu();
          return;
        }
        if (this.requestClose) this.requestClose();
      }
    });

    root.innerHTML = `
      <div class="os-launcher-search-container">
        <i class="bi bi-search os-launcher-search-icon"></i>
        <input class="os-launcher-search" data-i18n="Search apps, settings, contacts, files, math..." data-i18n-placeholder="Search apps, settings, contacts, files, math..." data-i18n-aria-label="Search" placeholder="${this.t("Search apps, settings, contacts, files, math...")}" aria-label="${this.t("Search")}" autofocus>
        <div class="os-launcher-status" role="status"></div>
        <div class="os-launcher-spinner" title="${this.t("Searching...")}">
          <div class="spinner-dot"></div>
        </div>
      </div>

      <div class="os-launcher-action-error" role="alert" hidden></div>
      <div class="os-launcher-categories-bar">
        <button class="cat-nav-btn cat-nav-prev" id="cat-scroll-left" type="button" aria-label="${this.t("Scroll left")}" title="${this.t("Scroll left")}">
          <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>
        </button>
        <div class="os-launcher-categories" role="tablist">
          <!-- Category tabs are built dynamically -->
        </div>
        <button class="cat-nav-btn cat-nav-next" id="cat-scroll-right" type="button" aria-label="${this.t("Scroll right")}" title="${this.t("Scroll right")}">
          <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>
        </button>
      </div>

      <div class="os-launcher-grid-wrapper">
        <div class="os-launcher-sections" hidden></div>
        <h3 class="os-launcher-section-title os-launcher-all-title" data-i18n="All apps" hidden>${this.t("All apps")}</h3>
        <div class="os-launcher-grid"></div>
      </div>
    `;

    this._pointer?.stop();
    this._pointer = new ListPointer(root.querySelector(".os-launcher-grid"), root.querySelector(".os-launcher-grid-wrapper"), ".os-omnisearch-item");
    const searchInput = root.querySelector(".os-launcher-search");
    searchInput.addEventListener("input", (e) => {
      this.onSearchInput(e.target.value);
    });

    const getGridColumns = (grid, items) => {
      if (!items || items.length < 2) return 1;
      const firstTop = items[0].offsetTop;
      for (let i = 1; i < items.length; i++) {
        if (items[i].offsetTop > firstTop + 6) {
          return i;
        }
      }
      return items.length;
    };

    const getCategoryButtons = () => {
      const catContainer = root.querySelector(".os-launcher-categories");
      return catContainer ? Array.from(catContainer.querySelectorAll(".cat-btn")) : [];
    };

    const selectCategoryByIndex = (index) => {
      const catBtns = getCategoryButtons();
      if (catBtns.length === 0) return;
      const targetIdx = Math.max(0, Math.min(index, catBtns.length - 1));
      catBtns.forEach((b, i) => {
        if (i === targetIdx) {
          b.classList.add("active");
          b.setAttribute("aria-selected", "true");
          b.tabIndex = 0;
          b.focus();
          b.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        } else {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
          b.tabIndex = -1;
        }
      });
      const selectedBtn = catBtns[targetIdx];
      this.selectCategory(selectedBtn.dataset.category, { rebuild: false });
    };

    const selectCategoryByOffset = (offset) => {
      const catBtns = getCategoryButtons();
      if (catBtns.length === 0) return;
      const currentIdx = catBtns.findIndex(b => b.classList.contains("active") || b === document.activeElement);
      const nextIdx = currentIdx === -1 ? (offset > 0 ? 0 : catBtns.length - 1) : (currentIdx + offset + catBtns.length) % catBtns.length;
      selectCategoryByIndex(nextIdx);
    };

    this.onKeyDown = (e) => {
      if (!this.active || !this.root) return;
      if (e._handledByLauncher) return;
      e._handledByLauncher = true;

      const isOmniMode = Boolean(this.searchQuery);
      const grid = root.querySelector(".os-launcher-grid");
      const items = grid ? Array.from(grid.querySelectorAll(isOmniMode ? ".os-omnisearch-item" : ".os-launcher-app")) : [];
      const catBtns = getCategoryButtons();
      const isSearchFocused = document.activeElement === searchInput;
      const isCatFocused = catBtns.includes(document.activeElement);
      const isSelectionActive = this.selectedIndex >= 0;

      if (isOmniMode && (e.key === "ArrowDown" || e.key === "ArrowUp") && this._run) {
        if (this._run.tooSoon) { e.preventDefault(); return; }
        if (!this._run.answered) this._run.choseOld = true;
      }

      // Escape key handling
      if (e.key === "Escape") {
        e.preventDefault();
        if (this.activeActionMenuIndex >= 0) {
          this.closeActionMenu();
          return;
        }
        if (searchInput.value) {
          searchInput.value = "";
          this.onSearchInput("");
          this.selectedIndex = -1;
          this.selectedItemId = null;
          this.updateSelectionHighlight(items);
          searchInput.focus();
        } else {
          if (window.webkit?.messageHandlers?.overlay) {
            window.webkit.messageHandlers.overlay.postMessage(JSON.stringify({ action: "close" }));
          } else {
            this.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", reason: "escape-pressed" }).catch(() => {});
          }
        }
        return;
      }

      // Tab navigation / Action Submenu toggle
      if (e.key === "Tab") {
        e.preventDefault();

        // From the search box, Tab reaches the Recommended files first.
        const firstFile = !isOmniMode && isSearchFocused && !e.shiftKey ? root.querySelector('.os-launcher-sections:not([hidden]) [data-section="recommended"] .os-launcher-file') : null;
        if (firstFile) {
          firstFile.focus();
          return;
        }

        // In OmniSearch mode with an active item selection, Tab opens/cycles actions popover
        if (isOmniMode && isSelectionActive && items.length > 0) {
          const currentItem = this.omniResults[this.selectedIndex];
          if (currentItem?.actions?.length > 1) {
            this.toggleActionMenu(this.selectedIndex);
            return;
          }
        }

        if (e.shiftKey) {
          // Backward navigation
          if (isSelectionActive) {
            this.selectedIndex = -1;
            this.selectedItemId = null;
            this.updateSelectionHighlight(items);
            if (!this.searchQuery && catBtns.length > 0) {
              const activeCat = catBtns.find(b => b.classList.contains("active")) || catBtns[0];
              activeCat?.focus();
            } else {
              searchInput.focus();
            }
          } else if (isCatFocused) {
            searchInput.focus();
          } else if (items.length > 0) {
            this.selectedIndex = items.length - 1;
            this.selectedItemId = isOmniMode ? this.omniResults[this.selectedIndex]?.id : null;
            this.updateSelectionHighlight(items);
          }
        } else {
          // Forward navigation
          if (isSearchFocused) {
            if (!this.searchQuery && catBtns.length > 0) {
              const activeCat = catBtns.find(b => b.classList.contains("active")) || catBtns[0];
              activeCat?.focus();
            } else if (items.length > 0) {
              this.selectedIndex = 0;
              this.selectedItemId = isOmniMode ? this.omniResults[0]?.id : null;
              this.updateSelectionHighlight(items);
            }
          } else if (isCatFocused) {
            if (items.length > 0) {
              this.selectedIndex = 0;
              this.selectedItemId = isOmniMode ? this.omniResults[0]?.id : null;
              this.updateSelectionHighlight(items);
            } else {
              searchInput.focus();
            }
          } else if (isSelectionActive) {
            this.selectedIndex = -1;
            this.selectedItemId = null;
            this.updateSelectionHighlight(items);
            searchInput.focus();
          }
        }
        return;
      }

      // With nothing chosen in the list, Enter and Space press the button that has the focus.
      if (!isSelectionActive && !isCatFocused && controlOwnsKey(e)) return;

      // Enter key handling (Primary action or elevated action with Ctrl+Enter)
      if (e.key === "Enter") {
        e.preventDefault();
        if (isCatFocused && !isOmniMode) {
          if (items.length > 0) {
            this.selectedIndex = 0;
            this.updateSelectionHighlight(items);
          }
          return;
        }

        const actionId = e.ctrlKey ? "elevated" : "default";
        // A key that is held down is one Enter, not many.
        if (isOmniMode && (e.repeat || this._run?.tooSoon || this.openFirstWhenFound(e.ctrlKey))) return;
        const targetIndex = this.selectedIndex >= 0 ? this.selectedIndex : (items.length > 0 ? 0 : -1);
        if (targetIndex >= 0) {
          if (isOmniMode && targetIndex < this.omniResults.length) {
            const item = this.omniResults[targetIndex];
            this.handleOmniAction(item, actionId);
          } else if (!isOmniMode && targetIndex < this.filteredApps.length) {
            this.handleLaunch(this.filteredApps[targetIndex], { elevated: e.ctrlKey });
          }
        }
        return;
      }

      // Space on a selected file or folder result previews it (Quick Look)
      if (e.key === " " && isOmniMode && isSelectionActive && !isSearchFocused && typeof this.omniResults[this.selectedIndex]?.payload?.filePath === "string") {
        e.preventDefault();
        void this.quickLook(this.omniResults[this.selectedIndex]).catch(error => this.log.warn("Quick Look did not open", error?.message));
        return;
      }

      // Redirect standard typed characters to search input
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && !isSearchFocused) {
        this.selectedIndex = -1;
        this.selectedItemId = null;
        this.updateSelectionHighlight(items);
        searchInput.focus();
        searchInput.value += e.key;
        this.onSearchInput(searchInput.value);
        return;
      }

      // ZONE 1: Search Input
      if (isSearchFocused) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          if (isOmniMode || catBtns.length === 0) {
            if (items.length > 0) {
              // The first result is chosen while typing (Enter opens it), so Down goes to the next one.
              this.selectedIndex = Math.min(this.selectedIndex + 1, items.length - 1);
              this.selectedItemId = isOmniMode ? this.omniResults[this.selectedIndex]?.id : null;
              this.updateSelectionHighlight(items);
            }
          } else {
            const activeCat = catBtns.find(b => b.classList.contains("active")) || catBtns[0];
            if (activeCat) {
              activeCat.focus();
              activeCat.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
            } else if (items.length > 0) {
              this.selectedIndex = 0;
              this.updateSelectionHighlight(items);
            }
          }
          return;
        }
        const choosesCategory = !fieldOwnsKey(e) || (!searchInput.value && !e.ctrlKey && !e.shiftKey);
        if (choosesCategory && OsAppLauncher.sideStep(e.key) === 1 && (!searchInput.value || searchInput.selectionStart === searchInput.value.length)) {
          if (!this.searchQuery && catBtns.length > 0) {
            e.preventDefault();
            selectCategoryByOffset(1);
            return;
          }
        }
        if (choosesCategory && OsAppLauncher.sideStep(e.key) === -1 && (!searchInput.value || searchInput.selectionStart === 0)) {
          if (!this.searchQuery && catBtns.length > 0) {
            e.preventDefault();
            selectCategoryByOffset(-1);
            return;
          }
        }
        return;
      }

      // ZONE 2: Category Pills Bar (Grid Mode)
      if (isCatFocused && !isOmniMode) {
        if (OsAppLauncher.sideStep(e.key) === 1) {
          e.preventDefault();
          selectCategoryByOffset(1);
          return;
        }
        if (OsAppLauncher.sideStep(e.key) === -1) {
          e.preventDefault();
          selectCategoryByOffset(-1);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          searchInput.focus();
          return;
        }
        if (e.key === "ArrowDown" || e.key === " ") {
          e.preventDefault();
          if (items.length > 0) {
            this.selectedIndex = 0;
            this.updateSelectionHighlight(items);
          }
          return;
        }
        if (e.key === "Home") {
          e.preventDefault();
          selectCategoryByIndex(0);
          return;
        }
        if (e.key === "End") {
          e.preventDefault();
          selectCategoryByIndex(catBtns.length - 1);
          return;
        }
        return;
      }

      // ZONE 3: List / Grid Navigation
      if (isSelectionActive || items.length > 0) {
        const N = items.length;
        if (N === 0) return;
        const cols = isOmniMode ? 1 : getGridColumns(grid, items);
        const currentIndex = this.selectedIndex >= 0 ? this.selectedIndex : 0;

        if (e.key === "ArrowDown") {
          e.preventDefault();
          const next = currentIndex + cols;
          this.selectedIndex = next < N ? next : (isOmniMode ? N - 1 : currentIndex);
          this.selectedItemId = isOmniMode ? this.omniResults[this.selectedIndex]?.id : null;
          this.updateSelectionHighlight(items);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          const prev = currentIndex - cols;
          if (prev >= 0) {
            this.selectedIndex = prev;
            this.selectedItemId = isOmniMode ? this.omniResults[this.selectedIndex]?.id : null;
            this.updateSelectionHighlight(items);
          } else {
            this.selectedIndex = -1;
            this.selectedItemId = null;
            this.updateSelectionHighlight(items);
            if (!this.searchQuery && catBtns.length > 0) {
              const activeCat = catBtns.find(b => b.classList.contains("active")) || catBtns[0];
              activeCat ? activeCat.focus() : searchInput.focus();
            } else {
              searchInput.focus();
            }
          }
          return;
        }
        if (!isOmniMode && OsAppLauncher.sideStep(e.key) === 1) {
          e.preventDefault();
          this.selectedIndex = (currentIndex + 1) % N;
          this.updateSelectionHighlight(items);
          return;
        }
        if (!isOmniMode && OsAppLauncher.sideStep(e.key) === -1) {
          e.preventDefault();
          this.selectedIndex = (currentIndex - 1 + N) % N;
          this.updateSelectionHighlight(items);
          return;
        }
      }
    };

    root.addEventListener("keydown", (e) => this.onKeyDown(e));

    const catContainer = root.querySelector(".os-launcher-categories");
    const prevBtn = root.querySelector("#cat-scroll-left");
    const nextBtn = root.querySelector("#cat-scroll-right");

    const updateCategoryScrollButtons = () => {
      const container = root.querySelector(".os-launcher-categories");
      const prev = root.querySelector("#cat-scroll-left");
      const next = root.querySelector("#cat-scroll-right");
      if (!container || !prev || !next) return;

      const scrollLeft = Math.round(container.scrollLeft);
      const scrollWidth = container.scrollWidth;
      const clientWidth = container.clientWidth;
      const maxScroll = Math.max(0, scrollWidth - clientWidth);

      if (maxScroll <= 4) {
        prev.disabled = true;
        next.disabled = true;
        prev.classList.add("disabled");
        next.classList.add("disabled");
        prev.style.opacity = "0.2";
        next.style.opacity = "0.2";
        prev.style.pointerEvents = "none";
        next.style.pointerEvents = "none";
        return;
      }

      const atStart = scrollLeft <= 4;
      prev.disabled = atStart;
      prev.classList.toggle("disabled", atStart);
      prev.style.opacity = atStart ? "0.3" : "1";
      prev.style.pointerEvents = atStart ? "none" : "auto";

      const atEnd = scrollLeft >= maxScroll - 4;
      next.disabled = atEnd;
      next.classList.toggle("disabled", atEnd);
      next.style.opacity = atEnd ? "0.3" : "1";
      next.style.pointerEvents = atEnd ? "none" : "auto";
    };

    this.updateCategoryScrollButtons = updateCategoryScrollButtons;

    if (prevBtn && catContainer) {
      prevBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        catContainer.scrollBy({ left: -180, behavior: "smooth" });
      });
    }

    if (nextBtn && catContainer) {
      nextBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        catContainer.scrollBy({ left: 180, behavior: "smooth" });
      });
    }

    if (catContainer) {
      catContainer.addEventListener("scroll", () => updateCategoryScrollButtons(), { passive: true });
      catContainer.addEventListener("wheel", (e) => {
        if (e.deltaY !== 0 && catContainer.scrollWidth > catContainer.clientWidth) {
          e.preventDefault();
          catContainer.scrollLeft += e.deltaY;
          updateCategoryScrollButtons();
        }
      }, { passive: false });

      if (typeof ResizeObserver !== "undefined") {
        const ro = new ResizeObserver(() => updateCategoryScrollButtons());
        ro.observe(catContainer);
      }
    }

    await this.loadApps(root);

    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      socket.on("launcher-pins-updated", (ids) => {
        if (Array.isArray(ids)) this.launcherPins = ids;
        this.renderSections(root).catch((err) => this.log.warn("Launcher sections failed", err));
      });
      socket.on("launcher-recent-files-updated", () => {
        this.renderSections(root).catch((err) => this.log.warn("Launcher sections failed", err));
      });
      socket.on("desktopAppsChanged", async () => {
        this.log.info("WebSocket event: desktopAppsChanged received. Refreshing AppLauncher...");
        await this.loadApps(root);
      });
      socket.on("omnisearch:stream", (streamData) => this.handleStreamUpdate(streamData));
    }

    return root;
  }

  async loadApps(root) {
    try {
      const rawApps = await this.rpc("DesktopAppRegistryRpc.listApps");
      this.apps = (rawApps || []).slice().sort((a, b) => {
        const nameA = appName(a, (name) => this.t(name)).toLowerCase();
        const nameB = appName(b, (name) => this.t(name)).toLowerCase();
        return nameA.localeCompare(nameB);
      });
      this.appsFailed = false;
    } catch (err) {
      this.log.error("Failed to load apps list in AppLauncher:", err);
      this.apps = [];
      this.appsFailed = true;
    }
    this.rebuildCategoryTabs(root || this.root);
    this.filterAndRenderApps(root || this.root);
    this.renderSections(root || this.root).catch((err) => this.log.warn("Launcher sections failed", err));
  }

  /**
   * Pinned and recent apps above the full list, when the theme's launcher asks for them
   * (data-launcher-pinned / data-launcher-recent, set from the theme's `ux.launcher`).
   * Pinned are the dock's pins; recent are the apps last opened from here.
   */
  async renderSections(root) {
    const host = root?.querySelector(".os-launcher-sections");
    if (!host) return;
    const flags = document.documentElement.dataset;
    const byId = new Map((this.apps || []).map((app) => [app.id, app]));
    const groups = [];
    if (flags.launcherPinned === "true") {
      // The launcher's own pins, apart from the dock's.
      const ids = await this.loadLauncherPins();
      groups.push(["Pinned", ids.map((id) => byId.get(id)).filter(Boolean)]);
    }
    // Recently opened files: a Windows-like Start menu's Recommended, after Pinned.
    const files = flags.launcherRecommended === "true" ? await this.loadRecommendedFiles() : [];
    if (flags.launcherRecent === "true") groups.push(["Recent", OsAppLauncher.recentIds().map((id) => byId.get(id)).filter(Boolean)]);
    host.replaceChildren();
    for (const [title, apps] of groups) {
      if (title === "Recent" && files.length) host.append(this.renderRecommended(files));
      if (!apps.length) continue;
      const section = this.el("section", "os-launcher-section");
      section.dataset.section = title.toLowerCase();
      const heading = this.el("h3", "os-launcher-section-title");
      heading.textContent = this.t(title);
      heading.dataset.i18n = title;
      const row = this.el("div", "os-launcher-section-apps");
      for (const app of apps.slice(0, 18)) {
        const item = this.button("os-launcher-app", `
          <div class="app-icon-container">${this.renderAppIcon(app, 32)}</div>
          <span class="app-name-label" ${appNameMark(app)} title="${this.escapeHtml(appName(app, (name) => this.t(name)))}">${this.escapeHtml(appName(app, (name) => this.t(name)))}</span>
        `, () => this.handleLaunch(app));
        this.attachAppMenu(item, app);
        if (title === "Pinned") this.attachPinReorder(item, app);
        row.append(item);
      }
      section.append(heading, row);
      host.append(section);
    }
    if (files.length && !host.querySelector('[data-section="recommended"]')) host.append(this.renderRecommended(files));
    host.hidden = Boolean(this.searchQuery) || !host.childElementCount;
    this.syncAllAppsTitle(root);
  }

  /** The recently opened files (LauncherRpc.getRecentFiles); none when Recent files is off. */
  async loadRecommendedFiles() {
    const result = await this.rpc("LauncherRpc.getRecentFiles", { limit: OsAppLauncher.RECOMMENDED_LIMIT }).catch((err) => {
      this.log.warn("Recent files unavailable", { error: err?.message });
      return null;
    });
    this.recommendedFiles = Array.isArray(result?.files) ? result.files.filter((f) => typeof f?.path === "string") : [];
    return this.recommendedFiles;
  }

  /** The Quick Look list for the Recommended files, in their order. */
  recommendedQuickLookItems() {
    return (this.recommendedFiles || []).map((f) => ({ id: `path:${f.path}`, path: f.path, name: f.name, isDir: false }));
  }

  /** A file or folder opened the way a search result is (OmniSearch's file provider), then the launcher closes. */
  openPath(filePath, isDir = false) {
    return this.handleOmniAction({ providerId: "file-index", id: `path:${filePath}`, rawId: `path:${filePath}`, title: filePath.split("/").pop(), payload: { filePath, isDir } });
  }

  /**
   * Recommended -- the files opened most recently, two columns like Windows 11 Start.
   * Enter or a click opens one; Space shows it in Quick Look (and steps through the others);
   * the menu (right-click, Menu key) opens its folder or removes it from the list.
   */
  renderRecommended(files) {
    const section = this.el("section", "os-launcher-section");
    section.dataset.section = "recommended";
    const heading = this.el("h3", "os-launcher-section-title");
    heading.dataset.i18n = "Recommended";
    heading.textContent = this.t("Recommended");
    const list = this.el("div", "os-launcher-recommended");
    list.setAttribute("role", "list");
    for (const file of files) {
      const when = OsAppLauncher.relativeTime(file.usedAt, document.documentElement.lang || navigator.language, Date.now(), this.t("Just now"));
      const item = this.button("os-launcher-file", `
        <i class="${OsAppLauncher.fileIcon(file.name)}" aria-hidden="true"></i>
        <span class="os-launcher-file-text">
          <span class="os-launcher-file-name" data-i18n-skip>${this.escapeHtml(file.name)}</span>
          <span class="os-launcher-file-meta">${this.escapeHtml(when || file.folder || "")}</span>
        </span>
      `, () => this.openPath(file.path));
      item.setAttribute("role", "listitem");
      item.dataset.filePath = file.path;
      item.title = `${file.name}\n${file.folder || ""}`;
      // not-a-text-field: a file row
      item.addEventListener("keydown", (event) => {
        const items = [...list.querySelectorAll(".os-launcher-file")];
        const at = items.indexOf(item);
        const move = OsAppLauncher.sideStep(event.key) || { ArrowDown: 2, ArrowUp: -2 }[event.key];
        if (move !== undefined || event.key === "Tab") {
          // Within the list: arrows move between files (two columns); Tab is the browser's own.
          event.stopPropagation();
          if (move !== undefined) {
            event.preventDefault();
            items[at + move]?.focus();
          }
        } else if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          void this.openPath(file.path);
        } else if (event.key === " " && !event.ctrlKey && !event.altKey && !event.metaKey) {
          event.preventDefault();
          event.stopPropagation();
          void this.quickLook({ id: `path:${file.path}` }, this.recommendedQuickLookItems()).catch((error) => this.log.warn("Quick Look did not open", error?.message));
        } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
          event.preventDefault();
          event.stopPropagation();
          this.openFileMenu(file, item);
        }
      });
      item.addEventListener("contextmenu", (event) => { event.preventDefault(); event.stopPropagation(); this.openFileMenu(file, item); });
      list.append(item);
    }
    section.append(heading, list);
    return section;
  }

  openFileMenu(file, anchor) {
    const folder = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
    this.showLauncherMenu([
      { label: "Open", icon: "bi bi-box-arrow-up-right", run: () => this.openPath(file.path) },
      { label: "Quick Look", icon: "bi bi-eye", run: () => this.quickLook({ id: `path:${file.path}` }, this.recommendedQuickLookItems()) },
      { label: "Open file location", icon: "bi bi-folder2-open", run: () => this.openPath(folder, true) },
      { label: "Remove from list", icon: "bi bi-x-circle", run: () => this.rpc("LauncherRpc.removeRecentFile", { path: file.path }).then(() => this.renderSections(this.root)) },
    ], anchor, file.name);
  }

  static RECOMMENDED_LIMIT = 6;

  static relativeTime(...args) { return relativeTime(...args); }

  /** 1 for the arrow that points to the next item, -1 for the previous one, 0 for other keys. In Arabic the next item is on the left. */
  static sideStep(key, dir = document.documentElement.dir) {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[key] || 0;
    return dir === "rtl" && step ? -step : step;
  }

  /** A Bootstrap icon for a file by its extension. */
  static fileIcon(name) {
    const ext = String(name || "").split(".").pop().toLowerCase();
    const byExt = {
      pdf: "bi-file-earmark-pdf-fill", doc: "bi-file-earmark-word-fill", docx: "bi-file-earmark-word-fill", odt: "bi-file-earmark-word-fill",
      xls: "bi-file-earmark-excel-fill", xlsx: "bi-file-earmark-excel-fill", ods: "bi-file-earmark-excel-fill", csv: "bi-file-earmark-spreadsheet-fill",
      ppt: "bi-file-earmark-ppt-fill", pptx: "bi-file-earmark-ppt-fill", odp: "bi-file-earmark-ppt-fill",
      png: "bi-file-earmark-image-fill", jpg: "bi-file-earmark-image-fill", jpeg: "bi-file-earmark-image-fill", gif: "bi-file-earmark-image-fill", webp: "bi-file-earmark-image-fill", svg: "bi-file-earmark-image-fill",
      mp4: "bi-file-earmark-play-fill", webm: "bi-file-earmark-play-fill", mkv: "bi-file-earmark-play-fill", mov: "bi-file-earmark-play-fill",
      mp3: "bi-file-earmark-music-fill", ogg: "bi-file-earmark-music-fill", flac: "bi-file-earmark-music-fill", wav: "bi-file-earmark-music-fill",
      zip: "bi-file-earmark-zip-fill", tar: "bi-file-earmark-zip-fill", gz: "bi-file-earmark-zip-fill", xz: "bi-file-earmark-zip-fill", "7z": "bi-file-earmark-zip-fill",
      js: "bi-file-earmark-code-fill", mjs: "bi-file-earmark-code-fill", ts: "bi-file-earmark-code-fill", py: "bi-file-earmark-code-fill", rs: "bi-file-earmark-code-fill", html: "bi-file-earmark-code-fill", css: "bi-file-earmark-code-fill", json: "bi-file-earmark-code-fill", sh: "bi-file-earmark-code-fill",
      md: "bi-file-earmark-richtext-fill", txt: "bi-file-earmark-text-fill",
    };
    return `bi ${byExt[ext] || "bi-file-earmark-fill"} os-launcher-file-icon`;
  }

  /** Pinned/Recent, the "All apps" heading and the grid scroll as one list. */
  syncAllAppsTitle(root) {
    const title = root?.querySelector(".os-launcher-all-title");
    const sections = root?.querySelector(".os-launcher-sections");
    if (title) title.hidden = Boolean(this.searchQuery) || !sections || sections.hidden;
  }

  async loadLauncherPins() {
    const result = await this.rpc("LauncherRpc.getPinnedApps").catch(() => null);
    this.launcherPins = Array.isArray(result?.pinnedAppIds) ? result.pinnedAppIds : (this.launcherPins || []);
    return this.launcherPins;
  }

  /**
   * One menu per app: right-click, a long press, or the Menu key / Shift+F10 on a
   * focused app. Launcher pins and dock pins are separate lists; a style with no Pinned area
   * (data-launcher-pinned not "true") keeps only the dock entries.
   */
  attachAppMenu(item, app) {
    item.addEventListener("contextmenu", (event) => { event.preventDefault(); event.stopPropagation(); this.openAppMenu(app, item); });
    item.addEventListener("keydown", (event) => {
      if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) { event.preventDefault(); event.stopPropagation(); this.openAppMenu(app, item); }
    });
    let timer = null;
    const cancel = () => { clearTimeout(timer); timer = null; };
    item.addEventListener("pointerdown", (event) => {
      if (event.pointerType === "mouse") return;
      cancel();
      timer = setTimeout(() => { timer = null; item.dataset.longPressed = "1"; this.openAppMenu(app, item); }, 550);
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave"]) item.addEventListener(type, cancel);
    // A long press opened the menu: the click that follows must not also launch the app.
    item.addEventListener("click", (event) => {
      if (item.dataset.longPressed) { delete item.dataset.longPressed; event.preventDefault(); event.stopImmediatePropagation(); }
    }, true);
  }

  closeAppMenu() {
    this._menuRequest = null;
    this._appMenu?.remove();
    this._appMenu = null;
    document.removeEventListener("pointerdown", this._appMenuOutside, true);
  }

  async openAppMenu(app, anchor) {
    this.closeAppMenu();
    if (!this.active) return;
    const request = this._menuRequest = {};
    const launcherPinsShown = document.documentElement.dataset.launcherPinned === "true";
    const [launcherPins, dockPins] = await Promise.all([
      launcherPinsShown ? this.loadLauncherPins() : Promise.resolve([]),
      this.rpc("DesktopWindowRpc.getPinnedAppIds").catch(() => []),
    ]);
    if (request !== this._menuRequest || !this.active || !anchor.isConnected) return;
    const inLauncher = launcherPins.includes(app.id);
    const inDock = Array.isArray(dockPins) && dockPins.includes(app.id);
    const entries = [
      { label: "Open", icon: "bi bi-box-arrow-up-right", run: () => this.handleLaunch(app) },
      ...(app.allowElevatedLaunch ? [{ label: "Open as administrator", icon: "bi bi-shield-lock", run: () => this.handleLaunch(app, { elevated: true }) }] : []),
      ...(launcherPinsShown ? [{ label: inLauncher ? "Unpin from launcher" : "Pin to launcher", icon: inLauncher ? "bi bi-pin-angle" : "bi bi-pin-angle-fill",
        run: () => this.rpc("LauncherRpc.setAppPinnedInLauncher", { appId: app.id, pinned: !inLauncher }).then((r) => { if (r?.pinnedAppIds) this.launcherPins = r.pinnedAppIds; return this.renderSections(this.root); }) }] : []),
      { label: inDock ? "Remove from dock" : "Add to dock", icon: inDock ? "bi bi-dash-square" : "bi bi-plus-square",
        run: () => this.rpc("DesktopWindowRpc.setAppPinned", { appId: app.id, pinned: !inDock }) },
      { label: "App info", icon: "bi bi-info-circle", run: () => this.rpc("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Settings", tab: "launcher-apps" }) },
    ];
    this.showLauncherMenu(entries, anchor, appName(app, (name) => this.t(name)));
  }

  /** The launcher's own small menu at an item (apps and Recommended files). */
  showLauncherMenu(entries, anchor, label) {
    this.closeAppMenu();
    const menu = this.el("div", "os-launcher-app-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", label);
    for (const entry of entries) {
      const button = this.el("button", "os-launcher-app-menu-item");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.dataset.i18n = entry.label;
      button.innerHTML = `<i class="${escapeHtml(entry.icon)}" aria-hidden="true"></i><span>${this.escapeHtml(this.t(entry.label))}</span>`;
      button.addEventListener("click", async (event) => {
        event.stopPropagation();
        this.closeAppMenu();
        try { await entry.run(); } catch (err) { this.log.warn("Launcher app menu action failed", { action: entry.label, error: err?.message }); }
      });
      menu.append(button);
    }
    menu.addEventListener("keydown", (event) => {
      const items = [...menu.querySelectorAll("[role=menuitem]")];
      const at = items.indexOf(document.activeElement);
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.closeAppMenu(); anchor.focus(); }
      else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault(); event.stopPropagation();
        items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
      }
    });
    const host = this.root || anchor.closest(".os-launcher");
    host.append(menu);
    const box = host.getBoundingClientRect(), at = anchor.getBoundingClientRect();
    const left = Math.min(at.left - box.left + at.width / 2, box.width - menu.offsetWidth - 8);
    const top = at.bottom - box.top + menu.offsetHeight + 8 > box.height ? at.top - box.top - menu.offsetHeight - 4 : at.bottom - box.top + 4;
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.insetBlockStart = `${Math.max(8, top)}px`;
    this._appMenu = menu;
    this._appMenuOutside = (event) => { if (!menu.contains(event.target)) this.closeAppMenu(); };
    document.addEventListener("pointerdown", this._appMenuOutside, true);
    menu.querySelector("[role=menuitem]")?.focus();
  }

  /** Drag one pinned app onto another to move it there. */
  attachPinReorder(item, app) {
    item.draggable = true;
    item.dataset.appId = app.id;
    item.addEventListener("dragstart", (event) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-appmage-launcher-pin", app.id);
    });
    item.addEventListener("dragover", (event) => {
      if (event.dataTransfer.types.includes("application/x-appmage-launcher-pin")) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; }
    });
    item.addEventListener("drop", (event) => {
      const moved = event.dataTransfer.getData("application/x-appmage-launcher-pin");
      if (!moved || moved === app.id) return;
      event.preventDefault();
      this.rpc("LauncherRpc.setAppPinnedInLauncher", { appId: moved, pinned: true, beforeAppId: app.id })
        .then((r) => { if (r?.pinnedAppIds) this.launcherPins = r.pinnedAppIds; return this.renderSections(this.root); })
        .catch((err) => this.log.warn("Launcher pin reorder failed", { error: err?.message }));
    });
  }

  /** The apps last opened from the launcher, newest first. */
  static recentIds() {
    try {
      const ids = JSON.parse(localStorage.getItem(OsAppLauncher.RECENT_KEY) || "[]");
      return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
    } catch { return []; }
  }

  static rememberLaunch(appId) {
    if (!appId) return;
    const ids = [appId, ...OsAppLauncher.recentIds().filter((id) => id !== appId)].slice(0, 12);
    try { localStorage.setItem(OsAppLauncher.RECENT_KEY, JSON.stringify(ids)); } catch { /* storage full or off */ }
  }

  async onSearchInput(query, { strict = false, signal } = {}) {
    const generation = ++this._searchGeneration;
    this._resultRevision++;
    this.searchError = null;
    this._run?.cancel();
    const current = () => generation === this._searchGeneration && this.active && !signal?.aborted;
    const replaced = () => { if (strict) throw contractError("STALE_TARGET", "Launcher search was replaced or cancelled"); };
    const trimmed = query.trim();
    const prevQuery = this.searchQuery;
    this.searchQuery = trimmed.toLowerCase();
    const input = this.root?.querySelector(".os-launcher-search");
    if (input && input.value !== query) input.value = query;

    if (prevQuery !== this.searchQuery) {
      if (this.activeActionMenuIndex >= 0) this.closeActionMenu(); // it belonged to a row of the search before
      this.selectedItemId = null;
      this.selectedIndex = 0;
      this._pointer?.reset();
    }

    if (!trimmed) {
      this._run = null;
      this.hideSpinner();
      this.omniResults = [];
      this.omniCategories = [];
      this.selectedIndex = -1;
      this.selectedItemId = null;
      this.filterAndRenderApps(this.root);
      this.isSearching = false;
      this.sayStatus("");
      this.applicationContract?.notify("desktop.launcher.state");
      return;
    }

    this.showSpinner();
    this.isSearching = true;
    const run = this._run = new SearchRun(trimmed, { onLate: (late) => this.whenListFree(run, () => this.addLateResults(late)), onEnd: () => this.whenListFree(run, () => this.onSearchEnded(run)) });

    try {
      const response = await this.rpc("OmniSearchRpc.query", { ...run.request, category: "All" });

      // Ignore stale responses
      if (!current()) return replaced();

      if (this.activeActionMenuIndex >= 0) this.closeActionMenu(); // opened on a row of the list before
      this.omniResults = response.results || [];
      this.omniCategories = response.categories || [];
      this.omniPrivateKinds = response.privateKinds || [];

      // Preserve selection by stable item ID if present
      if (this.selectedItemId) {
        const foundIdx = this.omniResults.findIndex(r => r.id === this.selectedItemId);
        this.selectedIndex = foundIdx >= 0 ? foundIdx : 0;
      } else {
        this.selectedIndex = this.omniResults.length > 0 ? 0 : -1;
      }

      if (this.selectedIndex >= 0 && this.omniResults[this.selectedIndex]) {
        this.selectedItemId = this.omniResults[this.selectedIndex].id;
      }
      run.answer(response);
      if (!run.ended || this.omniResults.length) this.showResults(); // the end of a search without a result has drawn that
    } catch (err) {
      if (!current()) return replaced();
      this.log.error("OmniSearchRpc.query error:", err);
      this.omniResults = [];
      this.searchError = "QUERY_FAILED";
      run.end();
      if (strict) throw err;
    }
    // Who asks for the result, not for the sight of it, gets all of it.
    if (strict) {
      await run.settled;
      if (!current()) replaced();
    }
  }

  /** The list on screen as it is now; an Enter that waited for its first row may open it. `told`: the state changed too. */
  showResults({ told = true } = {}) {
    // The rows are drawn anew: the chosen one keeps the keyboard focus if a row had it.
    const focused = globalThis.document?.activeElement?.closest?.(".os-omnisearch-item");
    this.filterAndRenderApps(this.root);
    if (focused) this.root.querySelectorAll(".os-omnisearch-item")[this.selectedIndex]?.focus({ preventScroll: true });
    const run = this._run, first = this.omniResults[Math.max(0, this.selectedIndex)];
    if (run && !run.ended && !first) this.sayStatus(this.t(EMPTY_TEXT.searching));
    if (told) this.applicationContract?.notify("desktop.launcher.state");
    if (run?.opensNow(first)) void this.handleOmniAction(first, "default");
  }

  /** Every source has answered, or its time is up. */
  onSearchEnded(run) {
    if (run !== this._run) return;
    this.hideSpinner();
    this.isSearching = false;
    const found = this.omniResults.length;
    // The failure of a whole search has its own alert.
    this.sayStatus(this.searchError ? "" : found ? this.t("Results: {count}", { count: found }) : run.failed.length ? "" : this.t(EMPTY_TEXT.none, { query: this.searchQuery }));
    if (!found) this.filterAndRenderApps(this.root);
    this.applicationContract?.notify("desktop.launcher.state");
  }

  /**
   * Enter was pressed while the list on screen is not yet the one of the words typed, or while nothing was found so far:
   * the first result opens when it comes, if it only opens something (SearchRun.enterEarly). False when the list is there to
   * choose from.
   */
  openFirstWhenFound(elevated = false) {
    const run = this._run;
    if (!run || run.ended || (run.answered && this.omniResults.length)) return false;
    run.enterEarly({ elevated });
    return true;
  }

  /** For screen readers: what a sighted person sees in the list. */
  sayStatus(text) {
    const status = this.root?.querySelector?.(".os-launcher-status");
    if (status && status.textContent !== text) status.textContent = text;
  }

  handleStreamUpdate(late) {
    if (this.active) this._run?.take(late);
  }

  /** While a button or a finger is down on the list it stays as it is. */
  whenListFree(run, change) {
    const mine = () => { if (run === this._run) change(); };
    if (this._pointer) this._pointer.whenFree(mine);
    else mine();
  }

  addLateResults(late) {
    // Drawing the list again would take an open "More Actions" menu away and put another row under the pointer.
    if (this.activeActionMenuIndex >= 0) { (this._lateWhileMenu ||= []).push([this._run, late]); return; }
    const held = Math.max(this.selectedIndex, this._pointer?.held ?? -1);
    const results = withLateResults(this.omniResults, late, this.omniResults.length ? held : -1);
    if (!results) return;
    if (!this.omniResults.length) this.selectedIndex = 0;
    // The person sees them all; a new revision would tell a program that something of a left-out kind matched.
    const known = new Set(this.omniResults), told = reportedResults(results).some((item) => !known.has(item));
    this.omniResults = results;
    this.selectedItemId = results[this.selectedIndex]?.id ?? null;
    if (told) this._resultRevision++;
    if (this._pointer) this._pointer.redraw(() => this.showResults({ told }));
    else this.showResults({ told });
  }

  // ─── Category Tab System ──────────────────────────────────────────────────

  static get CATEGORY_ORDER() {
    return ["All", "System", "Utilities", "Office", "Graphics", "Audio & Video",
            "Internet", "Development", "Games", "Education",
            "Android", "Windows", "Flatpak"];
  }

  buildCategoryTabs(apps) {
    const allApps = apps || [];
    const categorySet = new Set(["All"]);

    for (const app of allApps) {
      if (app.category) {
        const cat = app.category.trim();
        const CAT_ALIAS = {
          "audioandvideo": "Audio & Video", "audio-video": "Audio & Video",
          "audiovideo": "Audio & Video", "network": "Internet",
          "system": "System", "utility": "Utilities", "utilities": "Utilities",
          "development": "Development", "game": "Games", "games": "Games",
          "graphics": "Graphics", "office": "Office", "education": "Education"
        };
        const normalised = CAT_ALIAS[cat.toLowerCase().replace(/[\s-]/g, "")] || cat;
        categorySet.add(normalised);
      }
      if (app.provider) {
        const providerLabel = { android: "Android", windows: "Windows", flatpak: "Flatpak" }[app.provider] || null;
        if (providerLabel) categorySet.add(providerLabel);
      }
    }

    const order = OsAppLauncher.CATEGORY_ORDER;
    return [...categorySet].sort((a, b) => {
      const ia = order.indexOf(a), ib = order.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }

  selectCategory(category, { rebuild = true } = {}) {
    if (!this.buildCategoryTabs(this.apps).includes(category)) throw contractError("TARGET_NOT_FOUND", "Launcher category is not available");
    this.activeCategory = category;
    this._resultRevision++;
    this.selectedIndex = -1;
    this.selectedItemId = null;
    if (rebuild) this.rebuildCategoryTabs(this.root);
    this.filterAndRenderApps(this.root);
    this.applicationContract?.notify("desktop.launcher.state");
    return { category };
  }

  rebuildCategoryTabs(root) {
    const container = root.querySelector(".os-launcher-categories");
    if (!container) return;

    const tabs = this.buildCategoryTabs(this.apps);
    if (!tabs.includes(this.activeCategory)) {
      this.activeCategory = "All";
    }

    container.innerHTML = "";
    for (const cat of tabs) {
      const btn = document.createElement("button");
      btn.className = "cat-btn" + (cat === this.activeCategory ? " active" : "");
      btn.dataset.category = cat;
      btn.setAttribute("data-i18n", cat);
      btn.textContent = this.t(cat);
      btn.addEventListener("click", (e) => {
        container.querySelectorAll(".cat-btn").forEach(b => b.classList.remove("active"));
        e.target.classList.add("active");
        this.selectCategory(e.target.dataset.category, { rebuild: false });
        e.target.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
        setTimeout(() => this.updateCategoryScrollButtons?.(), 250);
      });
      container.appendChild(btn);
    }
    requestAnimationFrame(() => {
      this.updateCategoryScrollButtons?.();
    });
  }

  filterAndRenderApps(root) {
    const grid = root.querySelector(".os-launcher-grid");
    if (!grid) return;
    this.releaseCommandBindings(grid);
    grid.innerHTML = "";

    const isOmniMode = Boolean(this.searchQuery);
    const catBar = root.querySelector(".os-launcher-categories-bar");
    const sections = root.querySelector(".os-launcher-sections");
    if (sections) sections.hidden = isOmniMode || !sections.childElementCount;
    this.syncAllAppsTitle(root);

    if (isOmniMode) {
      // OmniSearch Mode: Grouped high-density results list
      if (catBar) catBar.style.display = "none";
      grid.classList.add("omni-mode");
      this.renderOmniResults(grid);
    } else {
      // Grid Mode: Categorized application icons grid
      if (catBar) catBar.style.display = "flex";
      grid.classList.remove("omni-mode");
      this.renderGridApps(grid);
    }
  }

  renderGridApps(grid) {
    const PROVIDER_FOR_TAB = { "Android": "android", "Windows": "windows", "Flatpak": "flatpak" };
    const activeProviderFilter = PROVIDER_FOR_TAB[this.activeCategory] || null;

    const CAT_ALIAS = {
      "audioandvideo": "Audio & Video", "audio-video": "Audio & Video",
      "audiovideo": "Audio & Video", "network": "Internet",
      "system": "System", "utility": "Utilities", "utilities": "Utilities",
      "development": "Development", "game": "Games", "games": "Games",
      "graphics": "Graphics", "office": "Office", "education": "Education"
    };
    const normCat = c => {
      if (!c) return "";
      const t = c.trim().toLowerCase().replace(/[\s-]/g, "");
      return CAT_ALIAS[t] || (c.trim().charAt(0).toUpperCase() + c.trim().slice(1));
    };

    const matchingApps = (this.apps || []).filter(app => {
      if (app.visible === false) return false;
      if (this.activeCategory === "All") return true;
      if (activeProviderFilter) return app.provider === activeProviderFilter;
      return normCat(app.category).toLowerCase() === this.activeCategory.toLowerCase();
    }).sort((a, b) => {
      const nameA = appName(a, (name) => this.t(name)).toLowerCase();
      const nameB = appName(b, (name) => this.t(name)).toLowerCase();
      return nameA.localeCompare(nameB);
    });

    this.filteredApps = matchingApps;

    if (matchingApps.length === 0) {
      this.selectedIndex = -1;
      if (this.appsFailed) this.renderFailure(grid, "Your apps couldn't be loaded.", () => this.loadApps(this.root));
      else grid.innerHTML = `<div class="os-launcher-empty">${this.t("No applications found in this category.")}</div>`;
      return;
    }

    matchingApps.forEach((app, index) => {
      const iconHtml = this.renderAppIcon(app, 36);
      const item = this.button("os-launcher-app", `
        <div class="app-icon-container">
          ${iconHtml}
        </div>
        <span class="app-name-label" ${appNameMark(app)} title="${this.escapeHtml(appName(app, (name) => this.t(name)))}">${this.escapeHtml(appName(app, (name) => this.t(name)))}</span>
      `, this.applicationContract ? undefined : () => this.handleLaunch(app));
      // The app menu first: its long-press guard on click is a capture listener.
      this.attachAppMenu(item, app);
      if (this.applicationContract) this.bindCommand(item, {
        commandId: "desktop.launcher.app.activate",
        input: () => ({ appId: app.id, revision: this._resultRevision })
      });

      item.draggable = true;
      item.addEventListener("dragstart", event => {
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData("application/x-appmage-app", JSON.stringify({ id: app.id, name: app.name, icon: app.icon }));
      });

      if (index === this.selectedIndex) {
        item.classList.add("selected");
      }

      grid.appendChild(item);
    });
  }

  /** What could not be read is never shown as "nothing here": say so, and offer to try again. */
  renderFailure(grid, message, retry) {
    const box = this.el("div", "os-launcher-empty");
    box.setAttribute("role", "alert");
    box.append(this.el("p", "", this.t(message)), this.button("os-secondary-btn", this.escapeHtml(this.t("Try again")), () => { retry(); }));
    grid.replaceChildren(box);
  }

  renderOmniResults(grid) {
    if (this.omniResults.length === 0) {
      this.selectedIndex = -1;
      if (this.searchError) {
        this.renderFailure(grid, "Search isn't working right now.", () => this.onSearchInput(this.root?.querySelector(".os-launcher-search")?.value || this.searchQuery));
        return;
      }
      const empty = this._run?.empty || "none";
      if (empty === "unsure") {
        this.renderFailure(grid, EMPTY_TEXT.unsure, () => this.onSearchInput(this.root?.querySelector(".os-launcher-search")?.value || this.searchQuery));
        return;
      }
      grid.innerHTML = `<div class="os-launcher-empty">${this.escapeHtml(this.t(EMPTY_TEXT[empty], { query: this.searchQuery }))}</div>`;
      return;
    }

    this.omniResults.forEach((item, index) => {
      const row = document.createElement("div");
      row.className = "os-omnisearch-item" + (index === this.selectedIndex ? " selected" : "");
      row.dataset.id = item.id;
      row.tabIndex = index === this.selectedIndex ? 0 : -1;

      const highlightedTitle = this.highlightMatch(item.title, this.searchQuery);
      const iconHtml = this.renderResultIcon(item);
      const badgeHtml = item.badge ? `<span class="omni-badge">${this.escapeHtml(item.badge)}</span>` : "";

      const actions = Array.isArray(item.actions) ? item.actions : [];
      let actionsHtml = "";

      if (actions.length > 4) {
        const inlineSlice = actions.slice(0, 2);
        actionsHtml = `
          <div class="omni-inline-actions">
            ${inlineSlice.map(act => `
              <button type="button" class="omni-inline-btn ${act.elevated ? "omni-btn-elevated" : ""}" data-action-id="${this.escapeHtml(act.id)}" title="${this.escapeHtml(this.t(act.label))}" aria-label="${this.escapeHtml(this.t(act.label))}">
                <i class="${this.escapeHtml(act.icon || "bi bi-arrow-right")}"></i>
              </button>
            `).join("")}
            <button type="button" class="omni-action-btn omni-menu-btn" title="${this.t("More Actions (Tab)")}" aria-label="${this.t("More Actions")}"><i class="bi bi-three-dots"></i></button>
          </div>
        `;
      } else if (actions.length > 0) {
        actionsHtml = `
          <div class="omni-inline-actions">
            ${actions.map(act => `
              <button type="button" class="omni-inline-btn ${act.elevated ? "omni-btn-elevated" : ""}" data-action-id="${this.escapeHtml(act.id)}" title="${this.escapeHtml(this.t(act.label))}" aria-label="${this.escapeHtml(this.t(act.label))}">
                <i class="${this.escapeHtml(act.icon || "bi bi-arrow-right")}"></i>
              </button>
            `).join("")}
          </div>
        `;
      }

      row.innerHTML = `
        <div class="omni-icon-box">
          ${iconHtml}
        </div>
        <div class="omni-details">
          <div class="omni-title-row">
            <span class="omni-title">${highlightedTitle}</span>
            ${badgeHtml}
          </div>
          ${item.subtitle ? `<div class="omni-subtitle">${this.escapeHtml(item.subtitle)}</div>` : ""}
        </div>
        <div class="omni-actions-hint">
          ${actionsHtml}
        </div>
      `;

      row.addEventListener("click", () => {
        this.selectedIndex = index;
        this.selectedItemId = item.id;
        this.handleOmniAction(item, "default");
      });

      row.querySelectorAll(".omni-inline-btn").forEach(btn => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const actionId = btn.dataset.actionId;
          this.selectedIndex = index;
          this.selectedItemId = item.id;
          this.handleOmniAction(item, actionId);
        });
      });

      const moreBtn = row.querySelector(".omni-menu-btn");
      if (moreBtn) {
        moreBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.toggleActionMenu(index);
        });
      }

      grid.appendChild(row);
    });
  }

  highlightMatch(text, query) {
    if (!text || !query) return this.escapeHtml(text || "");
    const safeText = this.escapeHtml(String(text));
    try {
      const escaped = String(query).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (!escaped) return safeText;
      const regex = new RegExp(`(${escaped})`, "gi");
      return safeText.replace(regex, `<mark class="omni-highlight">$1</mark>`);
    } catch {
      return safeText;
    }
  }

  renderResultIcon(item) {
    if (item.iconType === "url") {
      return `<img src="${this.escapeHtml(item.icon)}" alt="" class="omni-icon-img" data-img-fallback="icon">`;
    }
    const iconClass = item.icon?.startsWith("bi ") ? item.icon : `bi ${item.icon || "bi-search"}`;
    return `<i class="${this.escapeHtml(iconClass)} omni-icon-glyph"></i>`;
  }

  toggleActionMenu(index) {
    if (this.activeActionMenuIndex === index) {
      this.closeActionMenu();
      return;
    }

    this.closeActionMenu();
    this.activeActionMenuIndex = index;
    const item = this.omniResults[index];
    if (!item || !item.actions) return;

    const row = this.root.querySelector(`.os-omnisearch-item[data-id="${CSS.escape(item.id)}"]`);
    if (!row) return;

    const popover = document.createElement("div");
    popover.className = "omni-action-popover";

    item.actions.forEach(action => {
      const btn = document.createElement("button");
      btn.className = "omni-popover-item";
      btn.innerHTML = `
        ${action.icon ? `<i class="${this.escapeHtml(action.icon)}"></i>` : ""}
        <span>${this.escapeHtml(this.t(action.label))}</span>
      `;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeActionMenu();
        this.handleOmniAction(item, action.id);
      });
      popover.appendChild(btn);
    });

    row.appendChild(popover);
  }

  closeActionMenu() {
    this.activeActionMenuIndex = -1;
    // What came late meanwhile, once it is clear that no other menu opens instead.
    if (this._lateWhileMenu?.length) queueMicrotask(() => {
      if (this.activeActionMenuIndex < 0) for (const [run, late] of this._lateWhileMenu.splice(0)) if (run === this._run) this.addLateResults(late);
    });
    const popovers = this.root?.querySelectorAll(".omni-action-popover");
    popovers?.forEach(p => p.remove());
  }

  updateSelectionHighlight(items) {
    if (!items || items.length === 0) return;
    items.forEach((item, index) => {
      if (index === this.selectedIndex) {
        item.classList.add("selected");
        item.setAttribute("aria-selected", "true");
        item.tabIndex = 0;
        item.focus();
        item.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
      } else {
        item.classList.remove("selected");
        item.setAttribute("aria-selected", "false");
        item.tabIndex = -1;
      }
    });
  }

  async handleOmniAction(item, actionId = "default", options = {}) {
    const popup = this.config?.readTransientTarget?.();
    try {
      this.setLauncherActionError(null, popup);

      const result = await this.rpc("OmniSearchRpc.executeAction", {
        providerId: item.providerId,
        itemId: item.rawId || item.id,
        actionId,
        payload: item.payload
      });
      if (!result || typeof result !== "object" || Array.isArray(result)) throw contractError("ACTION_RESULT_INVALID", "Launcher provider returned no structured receipt");
      if (result === false || result?.success === false || result?.ok === false) throw contractError("ACTION_FAILED", "Launcher provider rejected the action");

      // If clipboard copy action
      if (result?.action === "clipboard-copy") await this.writeLauncherClipboard(result.text);

      // If component or native launch
      if (result?.success && result?.mode === "component") {
        window.dispatchEvent(new CustomEvent("desktop-launch-app", {
          detail: {
            id: result.id || item.rawId,
            component: result.component,
            name: result.name || item.title,
            icon: result.icon || item.icon,
            windowInstanceId: result.windowInstanceId,
            url: result.url,
            width: result.width,
            height: result.height
          }
        }));
      } else if (result?.success && result?.mode === "native") {
        window.dispatchEvent(new CustomEvent("desktop-native-app-launched", {
          detail: { app: { id: result.id || item.rawId, name: item.title } }
        }));
      }
      // Failure stays visible. Successful actions may dismiss only their own
      // transient request, never a newer popup admitted during an awaited RPC.
      if (popup) {
        await this.rpc("DesktopWindowRpc.closeTransientSurface", { ...popup, reason: "omnisearch-action" });
      } else if (window.webkit?.messageHandlers?.overlay) {
        window.webkit.messageHandlers.overlay.postMessage(JSON.stringify({ action: "close" }));
      } else {
        await this.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", reason: "omnisearch-action" });
      }
      return result;
    } catch (err) {
      this.setLauncherActionError(err, popup);
      this.log.error("Failed to execute OmniSearch action", { code: this.actionError || "ACTION_FAILED" });
      if (options.strict) throw err;
      return { success: false, code: err.code || "ACTION_FAILED" };
    }
  }

  async writeLauncherClipboard(text) {
    if (typeof text !== "string" || text.length > 16384) throw contractError("ACTION_RESULT_INVALID", "Bounded clipboard text required");
    if (!navigator.clipboard?.writeText) throw contractError("CLIPBOARD_UNAVAILABLE", "Clipboard capability unavailable");
    try { await navigator.clipboard.writeText(text); }
    catch { throw contractError("CLIPBOARD_DENIED", "Clipboard write was not approved or failed"); }
  }

  setLauncherActionError(error, target) {
    const current = this.config?.readTransientTarget?.();
    if (target && (current?.requestId !== target.requestId || current?.generation !== target.generation)) return;
    this.actionError = error ? (/^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code || "") ? error.code : "ACTION_FAILED") : null;
    const alert = this.root?.querySelector?.(".os-launcher-action-error");
    if (alert) { alert.hidden = !this.actionError; alert.textContent = this.actionError ? this.t("Operation failed") : ""; }
    this.applicationContract?.notify("desktop.launcher.state");
  }

  async handleLaunch(app, options = {}) {
    try {
      this.log.info("Launching app:", app);
      OsAppLauncher.rememberLaunch(app?.id);

      if (window.webkit?.messageHandlers?.overlay) {
        window.webkit.messageHandlers.overlay.postMessage(JSON.stringify({ action: "close" }));
      } else {
        this.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", reason: "application-launched" }).catch(() => {});
      }

      const launchOptions = {
        elevated: Boolean(options.elevated),
        elevationToken: options.elevationToken || null,
        startupIntent: options.startupIntent || "default"
      };
      if (options.windowInstanceId) launchOptions.windowInstanceId = options.windowInstanceId;

      const result = await this.rpc("DesktopAppRegistryRpc.launchApp", {
        id: app.id,
        ...launchOptions
      });
      if (!result?.success) throw contractError("LAUNCH_FAILED", "Application launch was rejected");

      if (result.success && result.mode === "component") {
        window.dispatchEvent(new CustomEvent("desktop-launch-app", {
          detail: {
            id: app.id,
            component: result.component,
            name: result.name,
            icon: result.icon,
            windowInstanceId: result.windowInstanceId,
            url: result.url
          }
        }));
      } else if (result.success && result.mode === "native") {
        window.dispatchEvent(new CustomEvent("desktop-native-app-launched", {
          detail: { app }
        }));
      }
      return result;
    } catch (err) {
      this.log.error("Failed to launch application from Launcher:", err);
      if (options.strict) throw err;
      await tellOpenFailed(this, appName(app, (text) => this.t(text)), err);
      return { success: false, code: err.code || "LAUNCH_FAILED" };
    }
  }

  renderAppIcon(app, size = 36) {
    const icon = app.icon || "app";
    const src = `/assets/icons?name=${encodeURIComponent(icon)}`;
    const safeSrc = String(src).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    return `<img class="app-icon-image" src="${safeSrc}" alt="" style="width:${size}px;height:${size}px;object-fit:contain" data-img-fallback="icon">`;
  }

  destroy() {
    this.deactivate();
    super.destroy();
  }
}

OsAppLauncher.styles = `
  .os-launcher {
    position: relative;
    width: 100%;
    height: 100%;
    border-radius: var(--os-radius-lg);
    /* One set of measures for the pinned, recent and all-apps grids, so their columns line up,
       and an inline padding the scroll area can reach past, so its scrollbar sits at the
       launcher's edge. Layouts (theme-ux.css) change these, not the grids. */
    --os-launcher-pad-inline: 16px;
    --os-launcher-col: 88px;
    --os-launcher-col-gap: 10px;
    --os-launcher-row-gap: 16px;
    --os-launcher-max: 100%;
    padding: 16px var(--os-launcher-pad-inline) 20px;
    /* The overlay tone over the mode's solid surface: never see-through (theme-ux.css). */
    background: linear-gradient(var(--os-surface-overlay), var(--os-surface-overlay)), var(--os-surface-0) !important;
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent) !important;
    color: var(--os-text-primary);
    font-family: var(--os-font-ui, inherit); /* UI kit: controls use the UI font */
    display: flex;
    flex-direction: column;
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 65%, transparent);
    box-sizing: border-box;
    overflow: hidden;
    animation: fadeIn var(--os-motion-duration-open) cubic-bezier(0.16, 1, 0.3, 1);
  }

  [data-bs-theme="light"] .os-launcher {
    background: linear-gradient(var(--os-surface-overlay), var(--os-surface-overlay)), var(--os-surface-0) !important;
    border-color: color-mix(in srgb, var(--os-scrim-color) 14%, transparent) !important;
    color: var(--os-text-primary);
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 18%, transparent);
  }

  @keyframes fadeIn {
    from { opacity: 0; transform: scale(0.98); }
    to { opacity: 1; transform: scale(1); }
  }

  .os-launcher-search-container {
    position: relative;
    width: 100%;
    flex: 0 0 auto;
    margin-bottom: 12px;
    padding: 0;
    box-sizing: border-box;
    display: flex;
    align-items: center;
  }

  .os-launcher-status {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .os-launcher-search-icon {
    position: absolute;
    left: 14px;
    font-size: var(--os-text-md);
    color: color-mix(in srgb, var(--os-text-primary) 50%, transparent);
    pointer-events: none;
  }

  [data-bs-theme="light"] .os-launcher-search-icon {
    color: var(--os-text-secondary);
  }

  .os-launcher-search {
    width: 100%;
    box-sizing: border-box;
    height: 46px;
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 14%, transparent);
    border-radius: var(--os-radius-md);
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    color: var(--os-text-primary);
    padding: 0 42px 0 40px;
    font-size: calc(var(--os-text-base) * 1.071);
    outline: none;
    transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  [data-bs-theme="light"] .os-launcher-search {
    background: color-mix(in srgb, var(--os-scrim-color) 5%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 14%, transparent);
    color: var(--os-text-primary);
  }

  .os-launcher-search:focus,
  .os-launcher-search:focus-visible {
    outline: none !important;
    border-color: var(--os-accent, #7c3aed) !important;
    box-shadow: 0 0 0 2px var(--os-accent, #7c3aed), 0 0 16px color-mix(in srgb, var(--os-accent, #7c3aed) 25%, transparent) !important;
  }

  .os-launcher-spinner {
    position: absolute;
    right: 14px;
    width: 16px;
    height: 16px;
    display: none;
    align-items: center;
    justify-content: center;
  }

  .os-launcher-spinner.visible {
    display: flex;
  }

  .spinner-dot {
    width: 12px;
    height: 12px;
    border: 2px solid color-mix(in srgb, var(--os-text-primary) 30%, transparent);
    border-top-color: var(--os-accent, #7c3aed);
    border-radius: 50%;
    animation: spin var(--os-motion-duration-slow) linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .os-launcher-categories-bar {
    display: flex;
    align-items: center;
    position: relative;
    width: 100%;
    margin-bottom: 14px;
    padding: 0;
    gap: 8px;
    box-sizing: border-box;
    flex: 0 0 auto;
    min-width: 0;
    height: 42px;
  }

  .os-launcher-categories {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 8px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    padding: 4px 2px;
    flex: 1 1 auto;
    min-width: 0;
    height: 100%;
    box-sizing: border-box;
  }

  .os-launcher-categories::-webkit-scrollbar {
    display: none;
  }

  .cat-nav-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    min-width: 28px;
    border-radius: var(--os-radius-pill);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 14%, transparent);
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    color: color-mix(in srgb, var(--os-text-primary) 70%, transparent);
    cursor: pointer;
    flex-shrink: 0;
    outline: none;
    padding: 0;
    transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .cat-nav-btn:hover:not(:disabled):not(.disabled) {
    background: color-mix(in srgb, var(--os-text-primary) 18%, transparent);
    border-color: color-mix(in srgb, var(--os-text-primary) 25%, transparent);
    color: var(--os-text-primary);
  }

  .cat-nav-btn:active:not(:disabled):not(.disabled) {
    transform: scale(0.92);
  }

  :root:not([data-input-modality="pointer"]) .cat-nav-btn:focus-visible {
    box-shadow: 0 0 0 2px var(--os-accent, #7c3aed);
  }

  .cat-nav-btn:disabled,
  .cat-nav-btn.disabled {
    cursor: not-allowed;
    opacity: 0.25 !important;
    pointer-events: none;
  }

  [data-bs-theme="light"] .cat-nav-btn {
    background: color-mix(in srgb, var(--os-scrim-color) 6%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-secondary);
  }

  [data-bs-theme="light"] .cat-nav-btn:hover:not(:disabled):not(.disabled) {
    background: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
    color: var(--os-text-primary);
  }

  [data-bs-theme="light"] .cat-nav-btn:disabled,
  [data-bs-theme="light"] .cat-nav-btn.disabled {
    opacity: 0.25 !important;
    cursor: not-allowed;
    pointer-events: none;
  }

  .cat-btn {
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    background: transparent;
    color: color-mix(in srgb, var(--os-text-primary) 75%, transparent);
    padding: 6px 14px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--os-radius-pill);
    font-size: var(--os-text-sm);
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    outline: none;
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .cat-btn:hover:not(.active) {
    background: color-mix(in srgb, var(--os-accent, #7c3aed) 15%, transparent);
    color: var(--os-text-primary, #ffffff);
    border-color: color-mix(in srgb, var(--os-accent, #7c3aed) 30%, transparent);
  }

  .cat-btn.active {
    background: var(--os-accent, #7c3aed) !important;
    color: var(--os-on-color) !important;
    border-color: var(--os-accent, #7c3aed) !important;
    font-weight: 600;
    box-shadow: 0 2px 10px color-mix(in srgb, var(--os-accent, #7c3aed) 40%, transparent);
  }

  [data-bs-theme="light"] .cat-btn {
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent);
    color: var(--os-text-secondary);
  }

  [data-bs-theme="light"] .cat-btn:hover:not(.active) {
    background: color-mix(in srgb, var(--os-accent, #7c3aed) 12%, transparent);
    color: var(--os-accent, #7c3aed);
    border-color: color-mix(in srgb, var(--os-accent, #7c3aed) 35%, transparent);
  }

  [data-bs-theme="light"] .cat-btn.active {
    background: var(--os-accent, #7c3aed) !important;
    color: var(--os-on-color) !important;
    border-color: var(--os-accent, #7c3aed) !important;
    box-shadow: 0 2px 10px color-mix(in srgb, var(--os-accent, #7c3aed) 35%, transparent);
  }

  .os-launcher-grid-wrapper {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    margin-inline: calc(-1 * var(--os-launcher-pad-inline));
    padding: 10px var(--os-launcher-pad-inline) 24px;
    scrollbar-width: thin;
    box-sizing: border-box;
  }

  .os-launcher-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(var(--os-launcher-col), 1fr));
    gap: var(--os-launcher-row-gap) var(--os-launcher-col-gap);
    max-width: var(--os-launcher-max);
    margin: 0 auto;
  }

  .os-launcher-grid.omni-mode {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .os-launcher-app {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 7px;
    padding: 8px 6px;
    border: none;
    background: transparent;
    color: var(--os-text-primary, #ffffff);
    border-radius: var(--os-radius-md, 12px);
    cursor: pointer;
    transition: background var(--os-motion-duration-base) var(--os-motion-easing-standard), transform var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1), box-shadow var(--os-motion-duration-base) var(--os-motion-easing-standard);
    outline: none;
  }

  .os-launcher-app:hover {
    background: color-mix(in srgb, var(--os-accent, #7c3aed) 16%, transparent);
    transform: translateY(-2px);
    box-shadow: 0 4px 12px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);
  }

  .os-launcher-app:hover .app-icon-container {
    border-color: color-mix(in srgb, var(--os-accent, #7c3aed) 40%, transparent);
    box-shadow: 0 6px 16px color-mix(in srgb, var(--os-accent, #7c3aed) 28%, transparent);
    transform: scale(1.04);
  }

  .os-launcher-app:hover .app-name-label {
    color: var(--os-text-primary, #ffffff);
  }

  [data-bs-theme="light"] .os-launcher-app:hover {
    background: color-mix(in srgb, var(--os-accent, #7c3aed) 12%, transparent) !important;
    box-shadow: 0 4px 12px color-mix(in srgb, var(--os-accent) 12%, transparent) !important;
  }

  [data-bs-theme="light"] .os-launcher-app:hover .app-name-label {
    color: var(--os-text-primary) !important;
  }

  .os-launcher-app.selected {
    background: color-mix(in srgb, var(--os-accent, #7c3aed) 24%, transparent) !important;
    outline: 2px solid var(--os-accent, #7c3aed);
    transform: translateY(-2px);
  }

  .app-icon-container {
    width: 48px;
    height: 48px;
    background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    border-radius: var(--os-radius-md);
    display: grid;
    place-items: center;
    font-size: calc(var(--os-text-base) * 1.714);
    box-shadow: 0 4px 12px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);
    transition: transform var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1), border-color var(--os-motion-duration-base) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }

  .app-name-label {
    font-size: calc(var(--os-text-base) * 0.893);
    text-align: center;
    max-width: 80px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: color-mix(in srgb, var(--os-text-primary) 75%, transparent);
    transition: color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  /* ─── App menu (pin to launcher / dock) ─────────────────────── */
  .os-launcher-app-menu {
    position: absolute;
    z-index: 20;
    min-inline-size: 200px;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    border-radius: var(--os-radius-md);
    background: var(--os-context-menu-bg, var(--os-surface-overlay));
    border: 1px solid var(--os-context-menu-border, color-mix(in srgb, var(--os-text-primary) 14%, transparent));
    box-shadow: var(--os-shadow-lg);
  }
  .os-launcher-app-menu-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 10px;
    border: 0;
    border-radius: var(--os-radius-sm);
    background: transparent;
    color: var(--os-text-primary);
    font: inherit;
    font-size: var(--os-text-sm);
    text-align: start;
    cursor: pointer;
  }
  .os-launcher-app-menu-item:hover, .os-launcher-app-menu-item:focus-visible {
    background: color-mix(in srgb, var(--os-accent) 14%, transparent);
    outline: none;
  }

  /* ─── OmniSearch Row Styles ─────────────────────────────────────────── */
  .os-omnisearch-item {
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 12px;
    border-radius: var(--os-radius-sm);
    background: color-mix(in srgb, var(--os-text-primary) 4%, transparent);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    cursor: pointer;
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    outline: none;
  }

  [data-bs-theme="light"] .os-omnisearch-item {
    background: color-mix(in srgb, var(--os-scrim-color) 3%, transparent);
    border-color: color-mix(in srgb, var(--os-scrim-color) 6%, transparent);
  }

  .os-omnisearch-item:hover, .os-omnisearch-item.selected {
    background: color-mix(in srgb, var(--os-accent, #7c3aed) 18%, transparent) !important;
    border-color: color-mix(in srgb, var(--os-accent, #7c3aed) 45%, transparent) !important;
    transform: translateX(2px);
  }

  .omni-icon-box {
    width: 36px;
    height: 36px;
    border-radius: var(--os-radius-sm);
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    display: grid;
    place-items: center;
    flex-shrink: 0;
    font-size: var(--os-text-lg);
  }

  .omni-icon-img {
    width: 24px;
    height: 24px;
    object-fit: contain;
  }

  .omni-icon-glyph {
    color: var(--os-accent, #7c3aed);
  }

  .omni-details {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .omni-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .omni-title {
    font-size: var(--os-text-base);
    font-weight: 500;
    color: var(--os-text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  [data-bs-theme="light"] .omni-title {
    color: var(--os-text-primary);
  }

  .omni-highlight {
    background: color-mix(in srgb, var(--os-accent) 35%, transparent);
    color: var(--os-text-primary);
    padding: 1px 3px;
    border-radius: 3px;
    font-weight: 600;
  }

  .omni-subtitle {
    font-size: var(--os-text-xs);
    color: color-mix(in srgb, var(--os-text-primary) 55%, transparent);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  [data-bs-theme="light"] .omni-subtitle {
    color: var(--os-text-secondary);
  }

  .omni-badge {
    font-size: calc(var(--os-text-base) * 0.714);
    font-weight: 600;
    text-transform: uppercase;
    padding: 2px 6px;
    border-radius: var(--os-radius-xs);
    background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    color: color-mix(in srgb, var(--os-text-primary) 85%, transparent);
  }

  .omni-actions-hint {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .omni-inline-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .omni-inline-btn {
    display: inline-grid;
    place-items: center;
    width: 28px;
    height: 28px;
    padding: 0;
    font-size: var(--os-text-sm);
    border-radius: var(--os-radius-sm);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    background: color-mix(in srgb, var(--os-text-primary) 7%, transparent);
    color: color-mix(in srgb, var(--os-text-primary) 85%, transparent);
    cursor: pointer;
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .omni-inline-btn:hover {
    background: color-mix(in srgb, var(--os-text-primary) 18%, transparent);
    border-color: color-mix(in srgb, var(--os-text-primary) 30%, transparent);
    color: var(--os-text-primary);
    transform: scale(1.08);
  }

  .omni-inline-btn.omni-btn-elevated {
    border-color: color-mix(in srgb, var(--os-warning) 40%, transparent);
    color: var(--os-warning);
  }

  .omni-inline-btn.omni-btn-elevated:hover {
    background: color-mix(in srgb, var(--os-warning) 20%, transparent);
    border-color: color-mix(in srgb, var(--os-warning) 60%, transparent);
    color: var(--os-warning);
  }

  .omni-action-btn {
    width: 26px;
    height: 26px;
    border-radius: var(--os-radius-sm);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    color: color-mix(in srgb, var(--os-text-primary) 70%, transparent);
    display: grid;
    place-items: center;
    cursor: pointer;
  }

  .omni-enter-hint {
    font-size: var(--os-text-xs);
    padding: 2px 6px;
    border-radius: var(--os-radius-xs);
    background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    color: color-mix(in srgb, var(--os-text-primary) 50%, transparent);
  }

  .omni-action-popover {
    position: absolute;
    right: 12px;
    top: 100%;
    z-index: 1000;
    background: #1e2030;
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    border-radius: var(--os-radius-sm);
    padding: 4px;
    box-shadow: 0 12px 32px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 160px;
  }

  .omni-popover-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border: none;
    background: transparent;
    color: var(--os-text-primary);
    border-radius: var(--os-radius-sm);
    font-size: calc(var(--os-text-base) * 0.893);
    cursor: pointer;
    text-align: start;
  }

  .omni-popover-item:hover {
    background: var(--os-accent);
    color: var(--os-text-primary);
  }

  .os-launcher-empty {
    text-align: center;
    padding-top: 50px;
    color: color-mix(in srgb, var(--os-text-primary) 50%, transparent);
    font-style: italic;
  }
`;
