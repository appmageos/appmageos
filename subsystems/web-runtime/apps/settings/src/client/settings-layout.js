export default {
  defaultRoute: "/settings",
  defaultRoutes: {
    public: "/settings",
    user: "/settings",
    login: "/login",
    entry: "/settings"
  },
  layers: {
    base: {
      template: `<main id="settings-shell-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "settings-shell", type: "OsSettingsApp", container: "settings-shell-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "settings-shell-host" }
      ]
    }
  }
};
