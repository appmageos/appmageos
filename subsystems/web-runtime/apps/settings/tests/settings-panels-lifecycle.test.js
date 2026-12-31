import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownGlobals } from "./helpers/own-globals.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const settingsDir = path.join(appRoot, "src", "client", "components", "panels");

// Simple DOM element mock for testing rendering lifecycle in node environment
class MockElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.style = {};
    this.dataset = {};
    this.classList = {
      _classes: new Set(),
      add: (c) => this.classList._classes.add(c),
      remove: (c) => this.classList._classes.delete(c),
      toggle: (c, force) => {
        if (force === true) this.classList._classes.add(c);
        else if (force === false) this.classList._classes.delete(c);
        else if (this.classList._classes.has(c)) this.classList._classes.delete(c);
        else this.classList._classes.add(c);
      },
      contains: (c) => this.classList._classes.has(c)
    };
    this._listeners = {};
    this._innerHTML = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.textContent = "";
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = val;
    this.children = [];
  }

  setAttribute(k, v) {
    this.attributes[k] = v;
  }

  getAttribute(k) {
    return this.attributes[k] || null;
  }

  addEventListener(event, handler) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(handler);
  }

  dispatchEvent(event) {
    const handlers = this._listeners[event.type || event] || [];
    for (const h of handlers) h(event);
  }

  querySelector(selector) {
    // Return a proxy mock element if matched or requested
    const el = new MockElement("div");
    el.className = selector.replace(/^[.#]/, "");
    if (selector.startsWith("#")) el.id = selector.slice(1);
    return el;
  }

  querySelectorAll(selector) {
    return [this.querySelector(selector)];
  }

  remove() {}
}

// Mock shell factory
function createMockShell(customRpcHandlers = {}) {
  const rpcCalls = [];
  return {
    settings: {},
    activeTasks: [],
    subsystemsList: [],
    t: (key) => key,
    escapeHtml: (v) => String(v || ""),
    escapeSelector: (v) => String(v || ""),
    showStatus: (msg, type) => {},
    ensureElevated: async () => "mock-token-xyz",
    rpc: async (method, params, options) => {
      rpcCalls.push({ method, params, options });
      if (customRpcHandlers[method]) {
        return customRpcHandlers[method](params, options);
      }
      return {};
    },
    _rpcCalls: rpcCalls
  };
}

test("DisplayPanel lifecycle: render, topology setup, and save", async () => {
  const { default: DisplayPanel } = await import(path.join(settingsDir, "DisplayPanel.js"));
  const panel = new DisplayPanel();
  const shell = createMockShell({
    "OSConfigurationRpc.getDisplays": async () => [
      { name: "HDMI-A-1", enabled: true, currentMode: "1920x1080@60.00", position: "0,0", scale: 1, transform: "normal", modes: [{ mode: "1920x1080", refresh: 60 }] }
    ]
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.ok(container.innerHTML.length > 0, "DisplayPanel container should have rendered HTML");
  assert.match(container.innerHTML, /Display Arrangement/, "DisplayPanel should render layout heading");

  const saveRes = await panel.save(shell);
  assert.ok(saveRes, "DisplayPanel save should complete successfully");
  const saveCall = shell._rpcCalls.find(c => c.method === "OSConfigurationRpc.saveSettings");
  assert.ok(saveCall, "DisplayPanel save should invoke OSConfigurationRpc.saveSettings");
  assert.strictEqual(saveCall.params.name, "display");
});

test("AudioPanel lifecycle: render and volume save", async () => {
  const { default: AudioPanel } = await import(path.join(settingsDir, "AudioPanel.js"));
  const panel = new AudioPanel();
  const shell = createMockShell({
    "OSConfigurationRpc.getAudioState": async () => ({
      volume: 75,
      muted: false,
      inputVolume: 80,
      inputMuted: false,
      sinks: [{ id: "sink-1", name: "Headphones" }],
      sources: [{ id: "source-1", name: "Built-in Microphone" }]
    })
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.ok(container.innerHTML.length > 0, "AudioPanel container should have rendered HTML");
  assert.match(container.innerHTML, /Audio Devices & Volume/, "AudioPanel should render group title");
  assert.match(container.innerHTML, /Headphones/, "AudioPanel should list audio sinks");

  await panel.save(shell);
  const saveCall = shell._rpcCalls.find(c => c.method === "OSConfigurationRpc.saveSettings");
  assert.ok(saveCall, "AudioPanel save should invoke OSConfigurationRpc.saveSettings");
  assert.strictEqual(saveCall.params.name, "audio");
});

test("MouseTouchpadPanel lifecycle: render and cursor settings save", async () => {
  const { default: MouseTouchpadPanel } = await import(path.join(settingsDir, "MouseTouchpadPanel.js"));
  const panel = new MouseTouchpadPanel();
  const shell = createMockShell({
    "OSConfigurationRpc.getSettings": async () => ({
      mouse_cursor_speed: 0.2,
      touchpad_cursor_speed: 0.1,
      touchpad_tap_to_click: true,
      touchpad_natural_scroll: true,
      left_handed_mode: false
    })
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /Pointer Speed/, "MouseTouchpadPanel should render pointer speed");
  assert.match(container.innerHTML, /Tap to Click/, "MouseTouchpadPanel should render tap to click");

  await panel.save(shell);
  const saveCall = shell._rpcCalls.find(c => c.method === "OSConfigurationRpc.saveSettings");
  assert.ok(saveCall, "MouseTouchpadPanel save should invoke OSConfigurationRpc.saveSettings");
  assert.strictEqual(saveCall.params.name, "input-devices");
});

test("BackgroundPanel lifecycle: render and wallpaper persistence", async () => {
  const { default: BackgroundPanel } = await import(path.join(settingsDir, "BackgroundPanel.js"));
  const panel = new BackgroundPanel();
  const shell = createMockShell({
    "OSConfigurationRpc.getSettings": async () => ({
      desktopBackground: { type: "image", value: "/assets/wallpaper.jpg", layout: "cover" }
    })
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /Desktop Wallpaper & Background/, "BackgroundPanel should render title");

  await panel.save(shell);
  const saveCall = shell._rpcCalls.find(c => c.method === "WallpaperRpc.saveBackgroundSettings");
  assert.ok(saveCall, "BackgroundPanel save should invoke WallpaperRpc.saveBackgroundSettings");
  assert.strictEqual(saveCall.params.target, "desktop");
});

test("WorkspacesPanel lifecycle: render and workspace grid save", async () => {
  const { default: WorkspacesPanel } = await import(path.join(settingsDir, "WorkspacesPanel.js"));
  const panel = new WorkspacesPanel();
  const shell = createMockShell({
    "OSConfigurationRpc.getSettings": async () => ({
      mode: "static",
      columns: 4,
      rows: 1,
      wrap: true,
      names: ["Main", "Web", "Code", "Media"]
    })
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /Virtual Workspaces/, "WorkspacesPanel should render title");
  assert.match(container.innerHTML, /Columns \(Horizontal Workspaces\)/, "WorkspacesPanel should render columns select");

  await panel.save(shell);
  const saveCall = shell._rpcCalls.find(c => c.method === "OSConfigurationRpc.saveSettings");
  assert.ok(saveCall, "WorkspacesPanel save should invoke OSConfigurationRpc.saveSettings");
  assert.strictEqual(saveCall.params.name, "workspaces");
});

test("DateTimePanel lifecycle: render, timezone search, and elevation save", async () => {
  const { default: DateTimePanel } = await import(path.join(settingsDir, "DateTimePanel.js"));
  const panel = new DateTimePanel();
  const shell = createMockShell({
    "OSConfigurationRpc.getSettings": async () => ({
      timezone: "America/New_York",
      use24h: true,
      ntp: true,
      worldClocks: ["UTC", "America/New_York"]
    })
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /Time & Regional Format/, "DateTimePanel should render group title");
  assert.match(container.innerHTML, /World Clocks/, "DateTimePanel should render world clocks");

  await panel.save(shell);
  const saveCall = shell._rpcCalls.find(c => c.method === "OSConfigurationRpc.saveSettings");
  assert.ok(saveCall, "DateTimePanel save should invoke OSConfigurationRpc.saveSettings");
  assert.strictEqual(saveCall.params.name, "locale");
});

const SHORTCUTS = {
  shortcuts: [{ id: "files", name: "command:files", value: "<super> KEY_J", keys: "Super + J", changed: true }, { id: "lock", name: "command:lock", value: "<super> KEY_L", keys: "Super + L", changed: false },
    { id: "close_window", name: "core:close_top_view", value: "<super> KEY_Q | <alt> KEY_F4", keys: "Super + Q, Alt + F4", changed: false }],
  used: [{ id: "lock", name: "command:lock", does: "lock the screen", value: "<super> KEY_L" }, { id: "files", name: "command:files", does: "open Files", value: "<super> KEY_J" }],
  xkbOptions: "grp:win_space_toggle"
};

test("KeyboardPanel shows the shortcuts the desktop has, and says so when they cannot be read", async () => {
  const { default: KeyboardPanel } = await import(path.join(settingsDir, "KeyboardPanel.js"));
  const container = new MockElement("div");
  await new KeyboardPanel().render(createMockShell({ "OSConfigurationRpc.getGlobalShortcuts": async () => SHORTCUTS }), container);
  const [system, windows] = container.innerHTML.split("Window Management Shortcuts</h3>");
  assert.match(system, /Open Files[\s\S]*btn-reset-shortcut[\s\S]*Super \+ J[\s\S]*Lock the screen[\s\S]*Super \+ L/u);
  assert.equal(container.innerHTML.match(/btn-reset-shortcut"/gu).length, 1, "only a changed shortcut can be put back");
  assert.match(windows, /Close Active Window[\s\S]*Super \+ Q, Alt \+ F4/u);
  await new KeyboardPanel().render(Object.assign(createMockShell({ "OSConfigurationRpc.getGlobalShortcuts": async () => { throw new Error("gone"); } }), { log: { warn() {} } }), container);
  assert.match(container.innerHTML, /role="alert">The shortcuts could not be read/u);
});

test("the shortcut recorder: physical keys, a named conflict before saving, and the compositor told to let keys through", async () => {
  const { default: KeyboardPanel } = await import(path.join(settingsDir, "KeyboardPanel.js"));
  const listeners = new Map(), native = [], parts = {};
  const part = (selector) => parts[selector] ||= new MockElement("div");
  const restore = ownGlobals({
    window: { addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type); },
      AppMageWindow: { control: (action, params) => native.push([action, params.on]) } },
    document: { createElement: () => Object.assign(new MockElement("div"), { querySelector: part }), body: { appendChild() {} } },
  });
  try {
    const statuses = [];
    const shell = createMockShell({ "OSConfigurationRpc.getGlobalShortcuts": async () => SHORTCUTS,
      "OSConfigurationRpc.setShortcut": async ({ keys }) => (keys === "<super> KEY_K" ? { ok: true } : { ok: false, code: "SHORTCUT_USED", usedBy: { id: "command:lock", does: "lock the screen" } }) });
    shell.t = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, name) => values[name]);
    shell.showStatus = (text) => statuses.push(text);
    const panel = new KeyboardPanel(), container = new MockElement("div");
    await panel.render(shell, container);
    const open = () => { panel.showShortcutRecorderModal(shell, SHORTCUTS.shortcuts[0], container); };
    // As WebKit reports it: a key event for Super itself, and metaKey false on the next key.
    const key = (type, code, name) => listeners.get(type)({ code, key: name, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, preventDefault() {}, stopPropagation() {} });
    const press = (code, name, { metaKey } = {}) => { if (metaKey) key("keydown", "OSLeft", "Super"); key("keydown", code, name); if (metaKey) key("keyup", "OSLeft", "Super"); };
    const box = part("#recorder-display-box"), save = part("#btn-save-recorder");
    open();
    assert.deepEqual(native, [["record-shortcut", true]]);
    press("KeyL", "д", { metaKey: true });
    assert.equal(box.textContent, "Super + L is already used: Lock the screen. Choose other keys, or change that shortcut first.");
    assert.equal(save.disabled, true);
    press("Enter", "Enter");
    assert.equal(listeners.has("keydown"), true, "Enter saves nothing while the keys are refused");
    press("Space", " ", { metaKey: true });
    assert.match(box.textContent, /^Super \+ Space switches the keyboard layout/u);
    press("KeyJ", "о", { metaKey: true });
    assert.equal(box.textContent, "Super + J", "its own keys are no conflict");
    press("KeyK", "л", { metaKey: true });
    assert.equal(save.disabled, false);
    press("Enter", "Enter");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(shell._rpcCalls.find((call) => call.method === "OSConfigurationRpc.setShortcut").params, { id: "files", keys: "<super> KEY_K" });
    assert.deepEqual(native.at(-1), ["record-shortcut", false]);
    assert.equal(listeners.size, 0);
    assert.deepEqual(statuses, []);
    assert.equal(await panel.apply(shell, container, "OSConfigurationRpc.setShortcut", { id: "files", keys: "<super> KEY_O" }), false);
    assert.deepEqual(statuses, ["Super + O is already used: Lock the screen. Choose other keys, or change that shortcut first."]);
    open();
    listeners.get("blur")();
    assert.deepEqual([listeners.size, native.at(-1)[1]], [0, false], "the keys go back to the desktop when the window loses the keyboard");
  } finally { restore(); }
});

test("LoginScreenPanel lifecycle: render greeter settings and background save", async () => {
  const { default: LoginScreenPanel } = await import(path.join(settingsDir, "LoginScreenPanel.js"));
  const panel = new LoginScreenPanel();
  const shell = createMockShell({
    "OSConfigurationRpc.getGreeterSettings": async () => ({
      defaultUser: "appmage",
      allowRootLogin: false,
      autologinEnabled: false
    }),
    "SystemRpc.getMyAccount": async () => ({ username: "appmage" }),
    "OSConfigurationRpc.getLoginUserRecords": async () => [
      { username: "appmage", realName: "AppMage User" }
    ]
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /Automatic Login/, "LoginScreenPanel should render autologin section");
  assert.match(container.innerHTML, /Login Screen Wallpaper/, "LoginScreenPanel should render wallpaper section");
  assert.doesNotMatch(container.innerHTML, /Default Login User/, "LoginScreenPanel should omit manual default user selector");

  await panel.save(shell);
  const saveCall = shell._rpcCalls.find(c => c.method === "OSConfigurationRpc.saveGreeterSettings");
  assert.ok(saveCall, "LoginScreenPanel save should invoke OSConfigurationRpc.saveGreeterSettings");
});

test("UsersPanel lifecycle: render users list and admin controls", async () => {
  const { default: UsersPanel } = await import(path.join(settingsDir, "UsersPanel.js"));
  const panel = new UsersPanel();
  const shell = createMockShell({
    "SystemRpc.getMyAccount": async () => ({ username: "appmage" }),
    "OSConfigurationRpc.getLoginUserRecords": async () => [
      { username: "appmage", realName: "AppMage User", shell: "/bin/bash", isAdmin: true }
    ]
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /User Accounts/, "UsersPanel should render user accounts header");
  assert.match(container.innerHTML, /AppMage User/, "UsersPanel should list users");
});

test("StartupPanel lifecycle: render autostart applications", async () => {
  const { default: StartupPanel } = await import(path.join(settingsDir, "StartupPanel.js"));
  const panel = new StartupPanel();
  const shell = createMockShell({
    "SystemRpc.listStartupApps": async () => [{ id: "app-1.desktop", name: "Discord", exec: "discord", comment: "Chat app" }]
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /Autostart Applications/, "StartupPanel should render autostart header");
  assert.match(container.innerHTML, /Discord/, "StartupPanel should list startup apps");
  assert.match(container.innerHTML, /data-id="app-1\.desktop"[^>]*>Don't start at login<\/button>/, "each app can be turned off");

  const failing = new StartupPanel();
  const other = new MockElement("div");
  const failingShell = createMockShell({ "SystemRpc.listStartupApps": async () => { throw new Error("/home/x: denied"); } });
  await failing.render(Object.assign(failingShell, { log: { warn() {} } }), other);
  assert.match(other.innerHTML, /Startup applications could not be read\./, "a failed read is not an empty list");
  assert.doesNotMatch(other.innerHTML, /No applications configured|denied/);
});

test("LauncherAppsPanel lifecycle: render app visibility toggles", async () => {
  const { default: LauncherAppsPanel } = await import(path.join(settingsDir, "LauncherAppsPanel.js"));
  const panel = new LauncherAppsPanel();
  const shell = createMockShell({
    "DesktopAppRegistryRpc.listApps": async () => [
      { id: "org.appmage.Files", name: "Files", icon: "bi-folder" },
      { id: "com.android.calculator2", name: "Calculator", provider: "android" }
    ],
    "OSConfigurationRpc.getSettings": async () => ({})
  });
  const container = new MockElement("div");

  await panel.render(shell, container);
  assert.match(container.innerHTML, /Launcher Application Visibility/, "LauncherAppsPanel should render header");
  assert.match(container.innerHTML, /Files/, "LauncherAppsPanel should list applications");
  assert.match(container.innerHTML, /Calculator/, "LauncherAppsPanel should list Android apps");
});

test("Settings delegates Boxes to Machines and keeps generic system extensions", async () => {
  const source = await import("node:fs/promises");
  await assert.rejects(source.access(path.join(settingsDir, "AndroidPanel.js")), { code: "ENOENT" });
  await assert.rejects(source.access(path.join(settingsDir, "WindowsPanel.js")), { code: "ENOENT" });
  const { default: SubsystemsPanel } = await import("../src/client/components/panels/SubsystemsPanel.js");
  const shell = createMockShell({
    "SubsystemRpc.list": () => [{ id: "example", name: "Example extension" }],
    "TaskRunnerRpc.listTasks": () => []
  });
  const container = new MockElement();
  await new SubsystemsPanel().render(shell, container);
  assert.match(container.innerHTML, /Example extension/);
  assert.match(container.innerHTML, /Manage Boxes in Machines/);
  assert.doesNotMatch(container.innerHTML, /Android|Waydroid|Windows|Wine/);
});
