export default {
  defaultRoute: "/phone",
  defaultRoutes: { public: "/phone", user: "/phone", login: "/login", entry: "/phone" },
  layers: {
    base: {
      template: `<main id="phone-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "phone-app", type: "OsPhoneApp", container: "phone-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "phone-app-host" }
      ]
    }
  }
};
