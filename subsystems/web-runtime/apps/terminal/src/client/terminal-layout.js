export default {
  defaultRoute: "/terminal",
  defaultRoutes: {
    public: "/terminal",
    user: "/terminal",
    login: "/login",
    entry: "/terminal"
  },
  layers: {
    base: {
      template: `<main id="terminal-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "terminal-app", type: "OsTerminalApp", container: "terminal-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "terminal-app-host" }
      ]
    }
  }
};
