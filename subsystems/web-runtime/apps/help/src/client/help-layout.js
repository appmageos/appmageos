export default {
  defaultRoute: "/help",
  defaultRoutes: { public: "/help", user: "/help", login: "/login", entry: "/help" },
  layers: {
    base: {
      template: `<main id="help-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "help-app", type: "OsHelpApp", module: new URL("./components/OsHelpApp.js", import.meta.url).href, container: "help-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "help-app-host" }
      ]
    }
  }
};
