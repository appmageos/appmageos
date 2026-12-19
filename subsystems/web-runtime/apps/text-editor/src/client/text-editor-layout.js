export default {
  defaultRoute: "/text-editor",
  defaultRoutes: {
    public: "/text-editor",
    user: "/text-editor",
    login: "/login",
    entry: "/text-editor"
  },
  layers: {
    base: {
      template: `<main id="text-editor-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "text-editor-app", type: "OsTextEditorApp", container: "text-editor-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "text-editor-app-host" }
      ]
    }
  }
};
