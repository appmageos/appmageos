export default {
  defaultRoute: "/browser",
  defaultRoutes: {
    public: "/browser",
    user: "/browser",
    login: "/login",
    entry: "/browser"
  },
  layers: {
    base: {
      template: `<main id="browser-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "browser-app", type: "OsBrowserApp", container: "browser-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "browser-app-host" }
      ]
    }
  }
};
