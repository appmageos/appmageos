export default {
  defaultRoute: "/draw",
  defaultRoutes: {
    public: "/draw",
    user: "/draw",
    login: "/login",
    entry: "/draw"
  },
  layers: {
    base: {
      template: `<main id="draw-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "draw-app", type: "OsDrawApp", container: "draw-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "draw-app-host" }
      ]
    }
  }
};
