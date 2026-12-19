---
title: AppMageOS OmniSearch and Universal Launcher Architecture
description: Canonical architecture and implementation specification for the low-latency, pluggable OmniSearch engine, universal launcher UI, provider registry, cross-app deep linking, keyboard navigation, and settings integration.
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# AppMageOS OmniSearch and Universal Launcher Architecture

**Status:** Implementation Specification & Architectural Blueprint  
**Version:** 0.1.0  
**Scope:** Desktop Shell Launcher (`OsAppLauncher`), Transient Overlays (`OsSystemOverlay`), Session Search Engine (`OmniSearchService`), Application Registry (`DesktopAppRegistryService`), Unified Contacts/Settings/Files/Mail/Chat/Calendar Deep-Linking, Configuration (`omnisearch.json`).  
**Default:** Enabled (Standard System Launcher with Pluggable Multi-Provider OmniSearch Engine).

---

## 1. Executive Summary & Core Vision

AppMageOS is evolving its current desktop application launcher (`OsAppLauncher.js`) into **OmniSearch**: a unified, pluggable, sub-10ms universal omnibox and search engine.

The current Launcher provides:
1. An empty-state application grid filtered by categories (*All, System, Utilities, Office, Graphics, Audio & Video, Internet, Development, Games, Android, Windows, Flatpak*);
2. Basic client-side text filtering over registered desktop applications;
3. Path recognition (`/var`, `~`) launching in `org.appmage.Files`;
4. Command/binary recognition (`htop`, `top`) launching in `org.appmage.Terminal`.

While functional, this model is limited to application filenames and disk paths. OmniSearch transforms the launcher into an **extensible system command center**, providing instant in-memory search and action dispatch across:
* **Installed Applications & Actions** (Desktop apps, native freedesktop actions like *New Window*, *New Incognito Window*, Android APKs via Waydroid, Windows applications via Wine, and Flatpaks);
* **Settings Deep Links** (Direct navigation to 30+ Settings panels: *Online Accounts, Avatar, AI Agent, Network, Bluetooth, Workspaces, Greeter, etc.*);
* **Unified Contacts** (Zero-network in-memory instant search across Google, Microsoft, Local, and WhatsApp contacts with 1-click Call, Chat, Email, and View actions);
* **System Commands & Power Controls** (Lock, Restart, Power Off, Sleep, Mute, Volume, Screenshot, System Monitor, Workspace Switch);
* **Filesystem & Recent Documents** (Async non-blocking path navigation, recent files, and MIME-type default handler resolution);
* **Calculator & Unit Conversions** (Instant client-side math expressions, hexadecimal/binary conversions, and currency calculations with clipboard copy);
* **Browser History, Bookmarks & Web Search** (Default browser navigation, bookmarks, and search suggestions);
* **Cross-App Entities** (Calendar events, Chat conversations, Mail threads, Media tracks);
* **AI Quick Query** (Inline prompt submission to Assistant / Avatar overlay).

---

## 2. Architectural Principles & Non-Negotiable Invariants

1. **Sub-10ms Hot-Path Query Latency**: Keystroke evaluation for local in-memory providers (Apps, Settings, Contacts, System Actions, Calculator) must complete in under **5 milliseconds**. Heavy I/O providers (deep file search) run asynchronously with strict query abort signals.
2. **Zero Blocking Synchronous I/O**: Adheres strictly to the AppMageOS async runtime invariant. No `fs.readdirSync`, `fs.statSync`, or `spawnSync` on request/query loops. All filesystem operations use `node:fs/promises` and streams.
3. **Dual-Mode UI Continuity**:
   * **Grid Mode (Query Empty)**: Displays the familiar categorized application grid with category pill tabs, drag-and-drop dock pinning, and context menu elevation.
   * **OmniSearch Mode (Query Non-Empty)**: Seamlessly transitions into a high-density, categorized result list with rich preview metadata, badges, and secondary action menus.
4. **Pluggable Provider Architecture**: Adding a new search provider requires zero modifications to core launcher UI logic. Providers implement a standard `OmniSearchProvider` interface and register with `OmniSearchRegistry`.
5. **Universal Deep-Linking Contract**: Cross-app entity navigation leverages the standardized `DesktopAppRegistryService` window-reuse and `app:open-tab` socket protocol (`contextKey`), preventing duplicate native windows.
6. **User Configuration & Governance**: Every provider can be enabled, disabled, reordered, or tuned by the user via `Settings > Apps > OmniSearch` (`~/.config/desktop-config/omnisearch.json`).
7. **Strict Security & RBAC Boundaries**: Privileged actions (administrative terminal, installer, root settings) require explicit elevation tokens verified by `OSElevationService` and Polkit; background search queries execute with unprivileged user credentials only.

---

## 3. System Architecture & Component Interaction

```mermaid
flowchart TB
    subgraph ClientHost["Shell Client (OsSystemOverlay.js / OsAppLauncher.js)"]
        UI_Input["OmniSearch Input Bar\n(Autofocus, Debounce, History)"] --> UI_Router{"Query State"}
        UI_Router -->|Empty Query| UI_Grid["Category Grid View\n(Apps, Categories, Drag-to-Dock)"]
        UI_Router -->|Active Query| UI_OmniList["OmniSearch Ranked List\n(Keyboard Nav, Action Badges, Previews)"]
        
        UI_OmniList -->|Instant Local Providers| ClientProviders["Client In-Memory Matchers\n(Math/Calculator, Local Shortcuts)"]
        UI_OmniList -->|RPC Query with AbortSignal| RPC_Client["DesktopAppRegistryRpc / OmniSearchRpc"]
    end

    subgraph BackendSession["Session Runtime (system-ui-server / Bun)"]
        RPC_Client --> OmniSearchService["OmniSearchService (Coordinator)"]
        
        OmniSearchService --> ProviderRegistry["OmniSearchRegistry"]
        
        ProviderRegistry --> P_Apps["AppsProvider\n(DesktopAppRegistryService)"]
        ProviderRegistry --> P_Settings["SettingsProvider\n(OSConfigurationService)"]
        ProviderRegistry --> P_Contacts["ContactsProvider\n(UnifiedContactsService)"]
        ProviderRegistry --> P_System["SystemActionsProvider\n(DesktopShortcutService)"]
        ProviderRegistry --> P_Files["FilesystemProvider\n(Async FileManagerService)"]
        ProviderRegistry --> P_Calc["CalculatorProvider\n(Math/Conversion Engine)"]
        ProviderRegistry --> P_Web["WebSearchProvider\n(Browser Bookmarks & History)"]
        ProviderRegistry --> P_Ext["Dynamic Third-Party Providers\n(~/.local/share/appmage/search-providers/)"]
        
        OmniSearchService --> Aggregator["Result Aggregator & Relevance Scorer"]
        Aggregator --> OmniSearchService
    end

    subgraph ActionDispatch["Action & Deep-Link Dispatch"]
        UI_OmniList -->|Select Item / Action| LaunchRouter["DesktopAppRegistryService.launchApp()"]
        LaunchRouter -->|Component App| LaunchComponent["socket.emit('desktop-launch-app')\nsocket.emit('app:open-tab', context)"]
        LaunchRouter -->|Native Binary| LaunchNative["OSProcessService.launchUserCommand()"]
        LaunchRouter -->|File Association| LaunchFile["DesktopAppRegistryService.openFile()"]
        LaunchRouter -->|System Action| LaunchShortcut["DesktopShortcutService.execute()"]
    end
```

---

## 4. Pluggable Search Provider Specification

### 4.1 The Provider Interface (`OmniSearchProvider`)

All providers (built-in and third-party) must extend the `OmniSearchProvider` base class:

```javascript
export class OmniSearchProvider {
  /** Unique provider identifier (e.g. "apps", "settings", "contacts") */
  static id = "base-provider";
  
  /** Display label for results grouping */
  static label = "General";
  
  /** Default category icon */
  static icon = "bi bi-search";
  
  /** Default execution priority (1 = highest, 100 = lowest) */
  static priority = 50;

  /** Whether the provider is enabled by default in new user profiles */
  static defaultEnabled = true;

  constructor(appServer, config = {}) {
    this.appServer = appServer;
    this.config = config;
  }

  /**
   * Initializes resources, database indices, or warm caches.
   */
  async initialize() {}

  /**
   * Fast query execution method.
   * @param {string} query - Normalized query string.
   * @param {Object} context - Execution context (sessionUser, locale, activeWindow).
   * @param {AbortSignal} signal - AbortSignal to cancel obsolete queries immediately.
   * @returns {Promise<Array<OmniSearchResult>>}
   */
  async search(query, context = {}, signal = null) {
    return [];
  }

  /**
   * Executes the default or secondary action on a selected result item.
   * @param {OmniSearchResult} item - The item being activated.
   * @param {string} actionId - "default" or secondary action ID.
   * @param {Object} context - Execution options (e.g. elevated: true).
   * @returns {Promise<ActionResult>}
   */
  async execute(item, actionId = "default", context = {}) {
    throw new Error("Execute method must be implemented");
  }

  /**
   * Teardown listeners and watchers.
   */
  async destroy() {}
}
```

### 4.2 Standard Result Data Model (`OmniSearchResult`)

```typescript
interface OmniSearchResult {
  id: string;                      // Unique ID (e.g. "app:org.appmage.Settings", "contact:raw_123")
  providerId: string;              // "apps" | "settings" | "contacts" | "system" | "files" | "calc"
  title: string;                   // Primary title to display
  subtitle?: string;               // Secondary description / metadata / path
  icon: string;                    // Icon name or SVG URL
  iconType?: "theme" | "path" | "url" | "bi";
  category: string;                // Group header (e.g. "Applications", "Settings", "Contacts")
  score: number;                   // Relevance score (0 - 1000) for global ranking
  badge?: string;                  // Optional pill text (e.g. "Setting", "Contact", "Folder", "Action")
  preview?: {                      // Rich preview metadata shown in sidebar/tooltip
    type: "contact" | "file" | "app" | "calc" | "generic";
    data: Record<string, any>;
  };
  actions: Array<{                 // Secondary action list
    id: string;
    label: string;
    icon?: string;
    shortcut?: string;             // e.g. "Ctrl+Enter", "Tab"
    elevated?: boolean;            // Requires admin authorization
  }>;
  payload: Record<string, any>;    // Provider-specific launch/execution payload
}
```

---

## 5. Built-in Core Search Providers

### 5.1 Applications Provider (`AppsProvider`)
* **Data Source**: In-memory `DesktopAppRegistryService.getApps()` registry.
* **Indexed Fields**: `name`, `id`, `category`, `mimeTypes`, `keywords`, and `actions` (Freedesktop desktop actions like *New Tab*, *Incognito Window*).
* **Scoring Algorithm**:
  * Exact name match: `+500`
  * Name prefix match: `+300`
  * Substring match in name: `+150`
  * Match in desktop actions / categories: `+100`
  * Pinned application bonus: `+50`
* **Default Action**: Launch app via `DesktopAppRegistryService.launchApp(id)`.
* **Secondary Actions**:
  * *Open New Window* (`startupIntent: "new"`)
  * *Run as Administrator* (`elevated: true`)
  * *Pin to Dock / Unpin from Dock*
  * Declared freedesktop actions (`[Desktop Action ...]`).

### 5.2 Settings Deep Links Provider (`SettingsProvider`)
* **Data Source**: `OSConfigurationRpc.getSettingsPanels()` combined with static keyword dictionary.
* **Indexed Panels**:
  * Personalization: `appearance`, `background`, `display`, `mouse-touchpad`, `dock`, `workspaces`
  * Input & Language: `audio`, `locale`, `language`, `keyboard`
  * Connectivity: `wifi`, `network`, `bluetooth`, `printers`
  * Storage & Cloud: `cloud-drives`, `sync`, `backup`, `storage-analyzer`, `disks`
  * Security: `security`, `firewall`
  * Accounts: `my-account`, `online-accounts`, `phone`, `users`, `greeter`, `portal-connection`, `proaccount`
  * Apps: `startup`, `default-apps`, `launcher-apps`, `omnisearch`
  * System: `subsystems`, `hardware`, `system-identity`, `environment`, `about`
  * AI: `ai-agent`, `avatar`
* **Scoring**:
  * Exact match on panel title: `+450`
  * Match on panel keywords (e.g. `"password"` -> `security`, `"wallpaper"` -> `background`, `"mic"` -> `audio`): `+250`
* **Execution**: `DesktopAppRegistryService.launchApp("org.appmage.Settings", { tab: panelId })`.
  * If Settings is already open, emits `socket.emit("app:open-tab", { appId: "org.appmage.Settings", tab: panelId })` to switch active panel instantly.

### 5.3 Unified Contacts Provider (`ContactsProvider`)
* **Data Source**: In-memory `this.storage.contacts` in `UnifiedContactsService.js`.
* **Zero-Network Hot-Path**: Queries local SQLite-backed memory map with zero network requests.
* **Scoring**:
  * Exact name: `+400`, Prefix: `+250`, Substring: `+120`
  * Phone match / normalized dial string match: `+350`
  * Email match: `+300`
  * Starred favorite contact bonus: `+60`
* **Rich Preview**: Display contact photo blob, primary phone numbers, emails, and online account source badge (*Google, Microsoft, Local, WhatsApp*).
* **Actions**:
  * **Primary**: Open in Contacts (`launchApp("org.appmage.Contacts", { contactId })`).
  * **Call Phone**: Dial via Phone app (`launchApp("org.appmage.Phone", { url: "tel:<number>" })`).
  * **Send Chat Message**: Open chat thread (`launchApp("org.appmage.Chat", { contactId })`).
  * **Send Email**: Compose email (`launchApp("org.appmage.Mail", { to: "<email>" })`).

### 5.4 Filesystem & Path Provider (`FilesystemProvider`)
* **Data Source**: Asynchronous `node:fs/promises` traversal and `FileManagerService`.
* **Path Triggers**: Queries starting with `/`, `~`, `./`, `../`.
* **Execution**:
  * Directory: `launchApp("org.appmage.Files", { filePath })`.
  * Executable binary: `launchApp("org.appmage.Terminal", { tab: JSON.stringify({ command: filePath }) })`.
  * Regular document: `DesktopAppRegistryService.openFile(filePath)`.
* **Performance Guarantee**: Asynchronous directory enumeration with `AbortController` cancellation to prevent disk I/O thrashing on fast typing.

### 5.5 System & Power Actions Provider (`SystemActionsProvider`)
* **Indexed Actions**:
  * `Lock Screen` -> `DesktopShortcutService.execute("lock")`
  * `Restart / Reboot` -> `DesktopShortcutService.execute("reboot")`
  * `Power Off / Shutdown` -> `DesktopShortcutService.execute("shutdown")`
  * `Log Out` -> `DesktopShortcutService.execute("logout")`
  * `Take Screenshot` -> `DesktopShortcutService.execute("screenshot")`
  * `Toggle Mute` -> `DesktopShortcutService.execute("volume_mute")`
  * `Open Task Manager` -> `launchApp("org.appmage.TaskManager")`
  * `Open Terminal` -> `launchApp("org.appmage.Terminal")`
  * `Switch to Workspace Left / Right` -> `AppMageCompositorService.switchRelative()`
* **Scoring**: Keywords like `"shut"`, `"rest"`, `"lock"`, `"vol"`, `"shot"` trigger `score: 550`.

### 5.6 Calculator & Unit Converter Provider (`CalculatorProvider`)
* **Trigger**: Input matches mathematical syntax (e.g. `25 * 40`, `sqrt(144)`, `15% of 850`, `0xFF to dec`, `100 USD to EUR`, `50 km to miles`).
* **Execution**: Pure client-side or zero-latency regex evaluation.
* **Result Format**:
  * Title: Calculated answer (e.g. `= 1,000` or `= 31.07 miles`).
  * Subtitle: Evaluated expression.
  * Badge: `Calculator`
* **Default Action**: Copies answer to system clipboard and closes launcher overlay.

### 5.7 Terminal Commands Provider (`CommandsProvider`)
* **Data Source**: In-memory `this.cachedPathBinaries` from `DesktopAppRegistryService`.
* **Trigger**: Exact or prefix binary match in system `PATH` (e.g. `htop`, `neofetch`, `ping`, `systemctl`).
* **Default Action**: Launch in terminal `launchApp("org.appmage.Terminal", { tab: JSON.stringify({ command }) })`.

### 5.8 Web & Browser Bookmarks Provider (`WebSearchProvider`)
* **Data Source**: Default search engine integration and Browser bookmarks.
* **Trigger**: Explicit search fallback or queries starting with `?` (e.g. `? arch wiki wayland`).
* **Default Action**: `DesktopAppRegistryService.openUrl("https://duckduckgo.com/?q=...")`.

---

## 6. Universal Cross-App Deep-Linking Contract

To ensure seamless, non-duplicative entity navigation across all AppMageOS applications, every core component standardizes on the **`contextKey` + `app:open-tab`** contract:

| Application ID | Launch Policy | Declared `contextKey` | Payload Key / Type | Behavior on Launch / Relaunch |
| :--- | :--- | :--- | :--- | :--- |
| `org.appmage.Settings` | `singleton` | `tab` | `tab: string` (Panel ID) | Switches active sidebar button to matching `[data-tab]` |
| `org.appmage.Files` | `shared` | `filePath` | `filePath: string` (Path) | Opens new folder tab or focuses existing tab with matching path |
| `org.appmage.Terminal` | `shared` | `tab` | `tab: string` (`JSON {command, cwd}`) | Spawns new terminal tab running specified command |
| `org.appmage.Phone` | `singleton` | `url` | `url: string` (`tel:+123`, `sip:...`) | Activates dialpad and prefills phone number |
| `org.appmage.Browser` | `shared` | `url` | `url: string` (Web URL) | Opens new tab with specified URL |
| `org.appmage.Contacts` | `singleton` | `contactId` | `contactId: string` | Focuses contact in list and renders detail pane |
| `org.appmage.Chat` | `singleton` | `conversationId` | `conversationId` or `contactId` | Selects existing thread or starts direct conversation |
| `org.appmage.Mail` | `singleton` | `tab` | `tab: "compose"`, `to: string` | Opens composer modal with recipient prefilled |
| `org.appmage.Calendar` | `singleton` | `tab` | `tab: "event"`, `eventId: string` | Opens event detail modal or jumps to date |
| `org.appmage.TextEditor` | `shared` | `filePath` | `filePath: string` | Loads document tab (deduplicates if already open) |
| `org.appmage.Office` | `shared` | `filePath` | `filePath: string` | Loads document tab (deduplicates if already open) |
| `org.appmage.Draw` | `shared` | `filePath` | `filePath: string` | Loads canvas tab |
| `org.appmage.Photos` | `singleton` | `filePath` | `filePath: string` | Displays selected image in photo viewer |
| `org.appmage.Media` | `shared` | `filePath` | `filePath: string` | Adds media file to playlist and starts playback |

### 6.1 Server Dispatch Implementation
When `DesktopAppRegistryService.launchApp(appId, options)` runs:
1. It resolves window reuse based on `launchPolicy: "singleton" | "shared"`.
2. It calls `AppMageCompositorService.call("appmage/focus-view", { appId })` to bring existing windows forward and unminimize them.
3. It emits `socket.emit("app:open-tab", { appId, windowInstanceId, [app.contextKey]: value })`.
4. The client application's listener reacts immediately without reloading the WebView.

---

## 7. Frontend OmniSearch UI & Interaction Design

### 7.1 View Mode State Machine

```mermaid
stateDiagram-v2
    [*] --> Inactive
    
    Inactive --> GridMode: Launcher Activated (Query = "")
    Inactive --> OmniSearchMode: Launcher Activated with Prefilled Query
    
    GridMode --> OmniSearchMode: User Types Characters
    OmniSearchMode --> GridMode: User Clears Query (Backspace / Escape)
    
    OmniSearchMode --> ActionSubmenu: User Presses Tab on Result
    ActionSubmenu --> OmniSearchMode: User Selects Action / Escape
    
    GridMode --> Inactive: Escape / Click Outside / App Launched
    OmniSearchMode --> Inactive: Escape (Empty) / Click Outside / Result Activated
```

### 7.2 UI Layout & DOM Specifications

1. **Search Input Bar (`.os-launcher-search-container`)**:
   * Prominent height (`48px`), glassmorphic background, search icon, clear button (`&times;`), and optional provider filter pill.
   * Shortcut indicator tags on the right (`Enter ↵ to open`, `Tab ⇥ for actions`).
2. **Category Pill Bar (`.os-launcher-categories-bar`)**:
   * Visible in **Grid Mode** for category filtering (*All, System, Utilities, Office, etc.*).
   * Automatically morphs into a **Results Summary Bar** in **OmniSearch Mode** showing matched categories with count badges (*All (12), Apps (3), Contacts (2), Settings (4), Files (3)*).
3. **OmniSearch Results View (`.os-omnisearch-results`)**:
   * Grouped by category headers (*Applications, Settings, Contacts, Files, System Actions*).
   * **Result Item Structure (`.os-omnisearch-item`)**:
     * Icon container with type badge (40x40px).
     * Title with highlighted match substring (`<mark>`).
     * Subtitle / Metadata (file path, phone number, category breadcrumb).
     * Action hints (`↵ Open`, `Tab Actions`).
4. **Keyboard Navigation Contract**:
   * `ArrowDown` / `ArrowUp`: Move selection through results.
   * `Enter`: Execute primary action (`execute(item, "default")`).
   * `Tab`: Open secondary action popup / cycle through item actions.
   * `Ctrl+Enter`: Quick secondary action (e.g. *Run as Administrator* or *Open File Location*).
   * `Escape`:
     * If query is non-empty -> Clear query and return to Grid Mode.
     * If query is empty -> Dismiss launcher overlay.
   * `PageUp` / `PageDown`: Fast scroll by 5 items.

---

## 8. Configuration & User Settings Architecture

### 8.1 Settings File Schema (`~/.config/desktop-config/omnisearch.json`)

```json
{
  "general": {
    "maxResultsPerCategory": 5,
    "maxTotalResults": 25,
    "searchHistoryEnabled": true,
    "debounceMs": 50,
    "enableCalculator": true,
    "enableWebSearchFallback": true
  },
  "providers": {
    "apps": { "enabled": true, "priority": 10 },
    "settings": { "enabled": true, "priority": 20 },
    "contacts": { "enabled": true, "priority": 30 },
    "system": { "enabled": true, "priority": 40 },
    "files": { "enabled": true, "priority": 50, "showHiddenFiles": false },
    "commands": { "enabled": true, "priority": 60 },
    "calc": { "enabled": true, "priority": 70 },
    "web": { "enabled": true, "priority": 80 }
  },
  "privacy": {
    "indexContacts": true,
    "indexBrowserHistory": false,
    "excludedPaths": ["~/.cache", "~/node_modules", "~/.git"]
  }
}
```

### 8.2 Settings Panel (`OmniSearchPanel.js`)
* Added to Settings under `Apps > OmniSearch`.
* Provides live toggle switches for every registered provider, priority reordering, history clearing, and path exclusions.
* Saves via `OSConfigurationRpc.saveSettings("omnisearch", config)` and broadcasts `SETTINGS_CHANGED` for instant zero-restart updates.

---

## 9. Security, RBAC & Isolation Boundaries

1. **Elevation Gate**:
   * Launching administrative tools or elevated commands requires an explicit elevation token from `OSElevationService.verifyElevationToken()`.
   * The launcher frontend cannot bypass this gate; privileged actions call `requireLaunchElevation()`.
2. **User Data Isolation**:
   * `ContactsProvider`, `FilesystemProvider`, and `WebSearchProvider` execute strictly within the UID and home directory bounds of the authenticated user session.
3. **Command Injection Prevention**:
   * All file paths and binary commands dispatched to `OSProcessService` are sanitized using POSIX-compliant shell quoting (`shellQuote()`).
4. **Third-Party Provider Sandboxing**:
   * Third-party search plugins placed in `~/.local/share/appmage/search-providers/` execute with an asynchronous `timeoutMs` limit (150ms max). Any provider exceeding this limit is aborted via `AbortController` and dropped from the current query turn.

---

## 10. Detailed Implementation Plan

```mermaid
gantt
    title OmniSearch Implementation Phases
    dateFormat  YYYY-MM-DD
    section Phase 1: Core Engine
    OmniSearchService & Registry       :active, p1_1, 2026-09-02, 3d
    Base Provider Interface & RPC      :active, p1_2, 2026-09-04, 2d
    section Phase 2: Built-in Providers
    Apps & Settings Providers          :p2_1, 2026-09-06, 3d
    Contacts & System Actions Providers:p2_2, 2026-09-09, 3d
    Files, Calc, Commands, Web         :p2_3, 2026-09-12, 3d
    section Phase 3: Frontend Launcher
    OsAppLauncher OmniSearch UI        :p3_1, 2026-09-15, 4d
    Keyboard Navigation & Action Menu  :p3_2, 2026-09-19, 3d
    section Phase 4: App Deep Links
    Contacts, Chat, Mail, Calendar Seams:p4_1, 2026-09-22, 3d
    section Phase 5: Settings & Config
    omnisearch.json & OmniSearchPanel  :p5_1, 2026-09-25, 2d
    section Phase 6: Testing & Validation
    Unit Tests, Latency Benchmarks     :p6_1, 2026-09-27, 3d
```

### Phase 1: Backend OmniSearch Engine & Provider Architecture
1. Create `src/server/search/OmniSearchService.js` and `src/server/search/OmniSearchRegistry.js`.
2. Implement `OmniSearchProvider` base class with `initialize()`, `search()`, `execute()`, and `destroy()`.
3. Create `src/server/rpc/OmniSearchRpc.js` with methods:
   * `OmniSearchRpc.query({ query, category, limit })`
   * `OmniSearchRpc.executeAction({ providerId, itemId, actionId, payload })`
   * `OmniSearchRpc.listProviders()`
4. Register `OmniSearchService` in `SessionServer` and `services.js`.

### Phase 2: Built-in Search Providers
1. **Apps Provider** (`src/server/search/providers/AppsSearchProvider.js`):
   * Wrap `DesktopAppRegistryService.getApps()`.
   * Support desktop actions, native app launch, and elevated execution.
2. **Settings Provider** (`src/server/search/providers/SettingsSearchProvider.js`):
   * Scan settings panels and keyword definitions.
   * Dispatch `launchApp("org.appmage.Settings", { tab })`.
3. **Contacts Provider** (`src/server/search/providers/ContactsSearchProvider.js`):
   * Query in-memory `UnifiedContactsService` cache.
   * Provide secondary Call, Chat, Email actions.
4. **System Actions Provider** (`src/server/search/providers/SystemActionsSearchProvider.js`):
   * Execute `DesktopShortcutService` power and audio actions.
5. **Filesystem Provider** (`src/server/search/providers/FilesystemSearchProvider.js`):
   * Async path traversal with MIME type resolution.
6. **Calculator Provider** (`src/server/search/providers/CalculatorSearchProvider.js`):
   * Math expression evaluation and unit conversion.
7. **Commands Provider** (`src/server/search/providers/CommandsSearchProvider.js`):
   * Binary matching from `PATH`.
8. **Web Search Provider** (`src/server/search/providers/WebSearchProvider.js`):
   * Browser bookmarks and search engine fallback.

### Phase 3: Frontend OmniSearch UI in `OsAppLauncher.js`
1. Refactor `OsAppLauncher.js` to support dual **Grid Mode** and **OmniSearch Mode**.
2. Build grouped results view with category badges, high-resolution icons, and matched keyword highlighting (`<mark>`).
3. Implement 2D keyboard navigation (`ArrowUp/Down`, `Tab`, `Enter`, `Ctrl+Enter`, `Escape`).
4. Implement secondary action popover menu for multi-action results.

### Phase 4: Application Deep-Link Seams
1. Verify and enhance `app:open-tab` listener in `OsContactsApp.js` for `contactId` deep-links.
2. Verify and enhance `app:open-tab` listener in `OsChatApp.js` for `contactId` / `conversationId`.
3. Verify and enhance `app:open-tab` listener in `OsMailApp.js` for `compose` / `to` prefill.
4. Verify and enhance `app:open-tab` listener in `OsCalendarApp.js` for event quick-create.

### Phase 5: User Settings & Defaults
1. Create system defaults in `src/server/defaults/omnisearch.json`.
2. Create Settings panel component `src/client/components/settings/OmniSearchPanel.js`.
3. Wire `SETTINGS_CHANGED` live reload handler in `OmniSearchService`.

### Phase 6: Automated Testing & Validation
1. Unit tests in `tests/omnisearch-service.test.js`:
   * Provider registration and ordering.
   * Concurrent query handling with abort signal.
   * Sub-10ms response time benchmarks for in-memory providers.
2. Integration tests in `tests/omnisearch-deep-links.test.js`:
   * Launching settings panel from search result.
   * Launching phone call from contact search result.
   * Launching file in default viewer from path result.
3. Live UI verification using `just run --instance <name> -- os-cfg ui ...`.

---

## 11. Verification & Acceptance Criteria

1. **Empty Launcher State**: Displays the categorized application grid identically to current behavior with zero regression in category navigation or dock drag-and-drop.
2. **Query Transition**: Typing any character immediately transitions into OmniSearch mode with zero layout flicker or UI freeze.
3. **Application Search**: Typing an app name (e.g. `"Files"`, `"Text"`, `"Calc"`) displays the app at the top of results and pressing `Enter` launches or focuses it.
4. **Settings Search**: Typing `"bluetooth"`, `"wifi"`, `"accounts"`, `"avatar"`, or `"wallpaper"` displays the corresponding Settings panel and pressing `Enter` opens Settings directly to that panel.
5. **Contacts Search**: Typing a contact name, phone number, or email immediately displays the contact with 1-click Call / Chat / Email actions.
6. **Path & Command Execution**: Typing `/var/log` opens Files; typing `htop` executes htop in Terminal.
7. **Math & Calculator**: Typing `125 * 8` displays `= 1,000` with instant copy-to-clipboard.
8. **Performance**: In-memory search queries return results to the UI in **< 10ms**.
9. **Settings Toggle**: Disabling a provider (e.g. Contacts or Files) in Settings immediately excludes that provider's results from the Launcher.
10. **Zero Blocking I/O**: Passes `subsystems/web-runtime/apps/system-ui-server/tests/no-raw-console-in-prod.test.js` and async I/O audits.
