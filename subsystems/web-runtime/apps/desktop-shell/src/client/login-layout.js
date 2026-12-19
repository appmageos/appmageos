export default {
  defaultRoute: "/login",
  defaultRoutes: {
    public: "/login",
    user: "/desktop",
    login: "/login",
    entry: "/login"
  },
  layers: {
    base: {
      template: `<main id="login-shell-host" class="appmage-shell-root shell-route"></main>`,
      components: [
        { name: "login-shell", type: "OsLoginShell", container: "login-shell-host" }
      ]
    }
  }
};
