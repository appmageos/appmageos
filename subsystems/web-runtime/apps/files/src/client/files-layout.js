export default {
  defaultRoute: "/files",
  defaultRoutes: {
    public: "/files",
    user: "/files",
    login: "/login",
    entry: "/files"
  },
  layers: {
    base: {
      template: `<main id="files-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "files-app", type: "OsFileManagerApp", container: "files-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "files-app-host" }
      ]
    }
  }
};
