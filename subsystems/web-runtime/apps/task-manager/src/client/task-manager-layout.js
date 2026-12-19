export default {
  defaultRoute: "/task-manager",
  defaultRoutes: {
    public: "/task-manager",
    user: "/task-manager",
    login: "/login",
    entry: "/task-manager"
  },
  layers: {
    base: {
      template: `<main id="task-manager-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "task-manager-app", type: "OsTaskManagerApp", container: "task-manager-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "task-manager-app-host" }
      ]
    }
  }
};
