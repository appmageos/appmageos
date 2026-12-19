export default {
  defaultRoute: "/agent",
  defaultRoutes: {
    public: "/agent",
    user: "/agent",
    login: "/login",
    entry: "/agent"
  },
  layers: {
    base: {
      template: `<main id="agent-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "agent-app", type: "OsAgentApp", container: "agent-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "agent-app-host" }
      ]
    }
  }
};
