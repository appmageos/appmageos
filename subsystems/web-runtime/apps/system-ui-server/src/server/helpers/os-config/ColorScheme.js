// The GTK colour scheme (prefer-dark / prefer-light) for the user's session, shared by
// ThemeRpc.setThemeMode and OSConfigurationService.setAppearanceTheme. xdg-desktop-portal
// broadcasts the change to GTK apps.
import { exec } from "node:child_process";

export async function applyColorScheme(appServer, mode) {
  const value = mode === "dark" ? "prefer-dark" : "prefer-light";
  const registry = await appServer.getService("DesktopAppRegistryService");
  const command = registry.buildUserCommand(`gsettings set org.gnome.desktop.interface color-scheme '${value}'`);
  return new Promise((resolve) => {
    exec(command, (error) => resolve(error ? { ok: false, error: error.message } : { ok: true, value }));
  });
}
