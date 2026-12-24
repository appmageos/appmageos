export default {
  name: "os:admin",
  description: "Authenticated Unix administrator. Privileged jobs still require fixed action handlers.",
  permissions: {
    rpc: [
      "SystemRpc.*",
      "OSElevationRpc.*",
      "OSConfigurationRpc.*",
      "DesktopAppRegistryRpc.*",
      "DesktopSessionRpc.*",
      "PowerRpc.*",
      "DesktopWindowRpc.*",
      "WallpaperRpc.*",
      "ClipboardRpc.*",
      "AppStateRpc.*",
      "LauncherRpc.*",
      "UserExtensionRpc.*",
      "CreationRpc.*",
      "CaptureRpc.*",
      "OcrRpc.*",
      "LiveCaptionRpc.*",
      "WorkflowRpc.*",
      "MediaPlaybackRpc.*",
      "WeatherRpc.*",
      "HelpRpc.*",
      "TerminalRpc.*",
      "StorageRpc.*",
      "SecurityRpc.*",
      "SubsystemRpc.*",
      "AppCenterRpc.*"
    ],
    routes: ["*"],
    components: ["*"],
    widgets: ["*"]
  },
  inherits: ["os:user"]
};
