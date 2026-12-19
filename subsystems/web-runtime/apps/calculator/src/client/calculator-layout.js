export default {
  defaultRoute: "/calculator",
  defaultRoutes: {
    public: "/calculator",
    user: "/calculator",
    login: "/login",
    entry: "/calculator"
  },
  layers: {
    base: {
      template: `<main id="calculator-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "calculator-app", type: "OsCalculatorApp", module: new URL("./components/OsCalculatorApp.js", import.meta.url).href, container: "calculator-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "calculator-app-host" }
      ]
    }
  }
};
