export default {
  defaultRoute: "/install",
  defaultRoutes: { public: "/install", user: "/install", login: "/login", entry: "/install" },
  layers: {
    base: {
      template: `<main id="installer-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "installer", type: "OsInstallerApp", container: "installer-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "installer-host" }
      ]
    }
  }
};
