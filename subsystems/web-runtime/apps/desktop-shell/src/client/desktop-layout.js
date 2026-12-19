export default {
  defaultRoute: "/desktop",
  defaultRoutes: {
    public: "/desktop",
    user: "/desktop",
    login: "/login",
    entry: "/login"
  },
  layers: {
    base: {
      template: `<div id="desktop-root-container" class="appmage-shell-root"></div>`,
      components: [
        { name: "desktop-layer", type: "layer", layer: "desktop", container: "desktop-root-container" },
        { name: "os-theme-selector", type: "OSThemeSelector", container: "desktop-root-container" }
      ]
    },
    desktop: {
      route: "/desktop",
      template: `<main id="desktop-root-host" class="shell-route"></main>`,
      components: [
        { name: "desktop-root", type: "OsDesktopRoot", container: "desktop-root-host" }
      ]
    }
    // No "settings" layer here -- Settings is a standalone app window with
    // its own layout (settings-layout.js, defaultRoute "/settings"), never
    // navigated to from within the desktop surface (confirmed 2026-09-02:
    // no navigate('/settings') or href to /settings anywhere in client code
    // outside settings-layout.js itself). The desktop surface used to also
    // eagerly mount a full OsSettingsApp tree it could never actually show
    // -- LayoutEngine.buildLayerHierarchy() mounts every configured layer's
    // components unconditionally regardless of route match, so this dead
    // layer cost real time on every boot (measured 300ms-2.8s depending on
    // JS parse/compile cache state) for a route that was never reachable.
  }
};
