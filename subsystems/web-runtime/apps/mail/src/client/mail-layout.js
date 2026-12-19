export default {
  defaultRoute: "/mail",
  defaultRoutes: {
    public: "/mail",
    user: "/mail",
    login: "/login",
    entry: "/mail"
  },
  layers: {
    base: {
      template: `<main id="mail-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "mail-app", type: "OsMailApp", container: "mail-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "mail-app-host" }
      ]
    }
  }
};
