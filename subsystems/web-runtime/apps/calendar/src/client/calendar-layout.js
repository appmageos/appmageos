export default {
  defaultRoute: "/calendar",
  defaultRoutes: {
    public: "/calendar",
    user: "/calendar",
    login: "/login",
    entry: "/calendar"
  },
  layers: {
    base: {
      template: `<main id="calendar-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "calendar-app", type: "OsCalendarApp", container: "calendar-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "calendar-app-host" }
      ]
    }
  }
};
