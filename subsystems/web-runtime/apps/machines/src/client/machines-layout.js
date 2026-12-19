export default {
  defaultRoute: "/machines",
  defaultRoutes: {
    public: "/machines",
    user: "/machines",
    login: "/login",
    entry: "/machines"
  },
  layers: {
    base: {
      template: `<main id="machines-app-host" class="appmage-shell-root shell-route"><link rel="stylesheet" href="${new URL("../../assets/machines.css", import.meta.url).href}"></main>`,
      components: [
        { name: "machines-app", type: "OsMachinesApp", container: "machines-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "machines-app-host" }
      ]
    }
  }
};
