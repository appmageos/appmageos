export default {
  defaultRoute: "/open-with",
  defaultRoutes: {
    public: "/open-with",
    user: "/open-with",
    login: "/login",
    entry: "/open-with"
  },
  layers: {
    base: {
      template: `<main id="open-with-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "open-with-app", type: "OsOpenWithApp", container: "open-with-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "open-with-host" }
      ]
    }
  }
};
