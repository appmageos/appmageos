export default {
  defaultRoute: "/contacts",
  defaultRoutes: {
    public: "/contacts",
    user: "/contacts",
    login: "/login",
    entry: "/contacts"
  },
  layers: {
    base: {
      template: `<main id="contacts-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "contacts-app", type: "OsContactsApp", module: new URL("./components/OsContactsApp.js", import.meta.url).href, container: "contacts-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "contacts-app-host" }
      ]
    }
  }
};
