export default {
  defaultRoute: "/media",
  defaultRoutes: {
    public: "/media",
    user: "/media",
    login: "/login",
    entry: "/media"
  },
  layers: {
    base: {
      template: `<main id="media-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "media-app", type: "OsMediaApp", container: "media-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "media-app-host" }
      ]
    }
  }
};
