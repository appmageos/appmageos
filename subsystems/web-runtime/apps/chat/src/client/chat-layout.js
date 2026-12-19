export default {
  defaultRoute: "/chat",
  defaultRoutes: {
    public: "/chat",
    user: "/chat",
    login: "/login",
    entry: "/chat"
  },
  layers: {
    base: {
      template: `<main id="chat-app-host" class="appmage-shell-root shell-route"><link rel="stylesheet" href="${new URL("../../assets/chat.css", import.meta.url).href}"></main>`,
      components: [
        { name: "chat-app", type: "OsChatApp", container: "chat-app-host" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "chat-app-host" }
      ]
    }
  }
};
