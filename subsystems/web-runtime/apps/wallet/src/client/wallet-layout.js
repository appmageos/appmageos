export default {
  defaultRoute: "/wallet",
  defaultRoutes: {
    public: "/wallet",
    user: "/wallet",
    login: "/login",
    entry: "/wallet"
  },
  layers: {
    base: {
      template: `<main id="wallet-app-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "wallet-app", type: "OsWalletApp", container: "wallet-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "wallet-app-host" }
      ]
    }
  }
};
