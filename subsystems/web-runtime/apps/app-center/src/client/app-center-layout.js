export default {
  defaultRoute: "/app-center",
  defaultRoutes: { public: "/app-center", user: "/app-center", login: "/login", entry: "/app-center" },
  layers: {
    base: {
      template: `<main id="app-center-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "app-center", type: "OsAppCenterApp", container: "app-center-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "app-center-host" }
      ]
    }
  }
};

