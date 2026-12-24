// The GTK colour scheme (prefer-dark / prefer-light) for the user's session, shared by
// ThemeRpc.setThemeMode and OSConfigurationService.setAppearanceTheme. xdg-desktop-portal
// broadcasts the change to GTK apps.
export async function applyColorScheme(appServer, mode) {
  const value = mode === "dark" ? "prefer-dark" : "prefer-light";
  const registry = await appServer.getService("DesktopAppRegistryService");
  const result = await registry.runUserCommand(["gsettings", "set", "org.gnome.desktop.interface", "color-scheme", value]);
  return result.success ? { ok: true, value } : { ok: false, error: result.error };
}
