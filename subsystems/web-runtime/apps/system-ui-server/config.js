export default {
  name: "AppMageOS",
  serverPort: Number.parseInt(process.env.APPMAGE_OS_CORE_PORT || "7071", 10),
  configProfile: "os",
  branding: {
    appName: "AppMageOS",
    tagline: "Web-native Linux desktop",
    logoUrl: "/public/logo.png",
    faviconUrl: "/favicon.ico"
  },
  fileServer: {
    pages: {
      terminal: {
        title: "AppMageOS Terminal",
        layout: "/terminal-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: {
          socketio: { url: "/socket.io/socket.io.js", enabled: true }
        },
        enableProgressLoader: false
      },
      files: {
        title: "AppMageOS Files",
        layout: "/files-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: {
          socketio: { url: "/socket.io/socket.io.js", enabled: true }
        },
        enableProgressLoader: false
      },
      "app-center": {
        title: "AppMageOS App Center",
        layout: "/app-center-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      install: {
        title: "Install AppMageOS",
        layout: "/install-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      browser: {
        title: "AppMageOS Browser",
        layout: "/browser-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      contacts: {
        title: "AppMageOS Contacts",
        layout: "/contacts-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      phone: {
        title: "AppMageOS Dialer",
        layout: "/phone-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      mail: {
        title: "AppMageOS Mail",
        layout: "/mail-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      calendar: {
        title: "AppMageOS Calendar",
        layout: "/calendar-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      chat: {
        title: "AppMageOS Chat",
        layout: "/chat-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      agent: {
        title: "AppMageOS Agent",
        layout: "/agent-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      media: {
        title: "AppMageOS Media",
        layout: "/media-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      },
      machines: {
        title: "AppMageOS Machines",
        layout: "/machines-layout.js",
        cssLibraries: {
          frameworkTokens: { url: "/assets/framework-tokens.css", enabled: true },
          frameworkBase: { url: "/assets/framework-base.css", enabled: true },
          frameworkLayout: { url: "/assets/framework-layout.css", enabled: true },
          appStyles: { url: "/assets/styles.css", enabled: true },
          appThemes: { url: "/assets/themes.css", enabled: true },
          matugenThemes: { url: "/assets/matugen-themes.css", enabled: true },
          themeUx: { url: "/assets/theme-ux.css", enabled: true },
          bootstrapIcons: { url: "/assets/bootstrap-icons.css", enabled: true }
        },
        jsLibraries: { socketio: { url: "/socket.io/socket.io.js", enabled: true } },
        enableProgressLoader: false
      }
    }
  },
  services: {
    DesktopAppRegistryService: { enabled: true },
    DesktopSessionService: { enabled: true },
    DesktopWindowService: { enabled: true },
    DesktopShortcutService: { enabled: true },
    AppMageCompositorService: { enabled: true },
    CaptureService: { enabled: true },
    IconService: { enabled: true },
    PtySessionService: { enabled: true },
    WallpaperService: { enabled: true },
    ClipboardService: { enabled: true },
    MediaPlaybackService: { enabled: true },
    OSDesktopInitService: { enabled: true },
    FileManagerService: { enabled: true },
    TaskRunnerService: { enabled: true },
    RootJobService: { enabled: true },
    PlatformCapabilityService: { enabled: true },
    RootInteractionService: { enabled: true },
    SecurityService: { enabled: true },
    StorageAccountService: { enabled: true },
    DiskService: { enabled: true },
    RemovableMediaService: { enabled: true },
    SystemMetricsService: { enabled: true },
    SubsystemService: {
      enabled: true
      // No updateUrl here on purpose: SubsystemService.resolveUpdateUrl()
      // always derives it from OSSupernet.getPortalUrl() — the one place
      // the OSPortal URL is resolved (Settings override > build-time env >
      // built-in default). A second, independently-read env var here used
      // to bypass that entirely, which is exactly how a stray/wrong value
      // could silently diverge from what the rest of the OS was using.
    },
    AppCenterService: { enabled: true },
    HomedUserService: { enabled: true },
    Root1ClientService: { enabled: true },
    SystemBusSettingsService: { enabled: true },
    UiControllerService: { enabled: true },
    UserAccountService: { enabled: true },
    WhatsAppBridgeManager: { enabled: true },
    UnifiedMailService: { enabled: true },
    UnifiedCalendarService: { enabled: true },
    UnifiedContactsService: { enabled: true },
    UnifiedChatService: { enabled: true },
    OmniSearchService: { enabled: true },
    FileIndexService: { enabled: true },
    RecentFilesService: { enabled: true },
    OsWorkflowService: { enabled: true }, // Workflow engine, validator and run history
    ProjectWorkspaceService: { enabled: true },
    AutomationCatalogService: { enabled: true },
    AutomationExecutionService: { enabled: true },
    CreatorService: { enabled: true },

    // ── OSPortal / Supernet Agent Services ─────────────────────────────────
    // These services are always registered but silently no-op when the
    // machine has not been enrolled with OSPortal (no agent-config.json).
    OSSupernet: { enabled: true },
    AgentConnectionService: { enabled: true },
    DeviceTrustService: { enabled: true }, // MageLink devices this machine trusts (Settings › Paired devices)
    RemoteSessionService: { enabled: true },
    OSUpdateService: { enabled: true }
  }
};
