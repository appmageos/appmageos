export default {
  defaultRoute: "/photos",
  defaultRoutes: {
    public: "/photos",
    user: "/photos",
    login: "/login",
    entry: "/photos"
  },
  layers: {
    base: {
      template: `<main id="photos-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "photos-app", type: "OsPhotosApp", container: "photos-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "photos-app-host" }
      ]
    }
  }
};
