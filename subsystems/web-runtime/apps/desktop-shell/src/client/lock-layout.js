export default {
  defaultRoute: "/lock",
  defaultRoutes: {
    public: "/lock",
    user: "/desktop",
    login: "/login",
    entry: "/login"
  },
  layers: {
    base: {
      template: `<main id="lock-screen-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "lock-screen", type: "OsLockScreen", container: "lock-screen-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "lock-screen-host" }
      ]
    }
  }
};
