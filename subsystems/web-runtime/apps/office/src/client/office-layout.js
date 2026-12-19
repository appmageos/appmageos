export default {
  defaultRoute: "/office",
  defaultRoutes: {
    public: "/office",
    user: "/office",
    login: "/login",
    entry: "/office"
  },
  layers: {
    base: {
      template: `<main id="office-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "office-app", type: "OsOfficeApp", container: "office-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "office-app-host" }
      ]
    }
  }
};

