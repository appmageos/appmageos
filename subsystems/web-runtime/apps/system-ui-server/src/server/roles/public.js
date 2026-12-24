export default {
  name: "public",
  description: "Unauthenticated login and greeter-safe AppMageOS access.",
  permissions: {
    rpc: [
      "AuthRpc.issueGreetdSessionToken",
      "AuthRpc.unlock",
      "WallpaperRpc.getWallpapers",
      "DesktopSessionRpc.getSessionState",
      "DesktopSessionRpc.requestAction",
      "OSConfigurationRpc.getGreeterSettings",
      "OSConfigurationRpc.getLoginUsers",
      "OSConfigurationRpc.getFirstBootStatus",
      "SystemRpc.getWifiStatus",
      "SystemRpc.scanWifiNetworks",
      "SystemRpc.connectWifi",
      "SystemRpc.setWifiPower",
      "DesktopWindowRpc.triggerShortcut",
      "DesktopWindowRpc.switchWorkspace",
      "NotificationRpc.receiveNotification",
      "RemoteSignRpc.getLoginSign",
      "DesktopWindowRpc.updateTrayItems",
      "DesktopWindowRpc.interactWithTrayItem",
      "DesktopWindowRpc.setSuperKeyState",
      "DesktopWindowRpc.getTrayMenu"
    ],
    routes: ["/login", "/lock"],
    components: ["OsLoginShell", "OsLockScreen", "ThemeSelector", "OSThemeSelector"],
    widgets: []
  },
  inherits: []
};
