import { RpcClient } from "./RpcClient.js";
import { NativeTransport } from "./NativeTransport.js";
import { Logger } from "./Logger.js";
import { EventManager } from "./EventManager.js";
import { LayoutEngine } from "./LayoutEngine.js";
import { SessionTokenHandler } from "./SessionTokenHandler.js";
import { ClientControl } from "./ClientControl.js";
import { ClientCommandHandler } from "./ClientCommandHandler.js";
import { Notifier } from "./Notifier.js";
import { TranslationManager } from "./TranslationManager.js";
import { PWAPlatform } from "./PWAPlatform.js";
import { PushManager } from "./PushManager.js"; 
import { ReactiveDataStore } from "./ReactiveDataStore.js";
import { HotkeyManager } from "./HotkeyManager.js";
import { AppearanceManager } from "./AppearanceManager.js";
import { installImagePaintFix } from "./ImagePaintFix.js";
import { installRemoteImages } from "./RemoteImages.js";
import { loadSanitizer } from "./Security.js";
import { installDateFields } from "./DateFields.js";
import { installEditMenu } from "./EditMenu.js";
import { installMenuKey } from "./MenuKey.js";
import { installFocusModality } from "./FocusModality.js";
import { installTextDirection } from "./TextDirection.js";
import { installScriptDialogGuard } from "./ScriptDialogGuard.js";
import { installLatinShortcutKeys } from "./LatinShortcutKeys.js";
import { ExperienceRuntimeBridge } from "./ExperienceRuntimeBridge.js";
import { receiveLaunchIntent } from "./LaunchParameters.js";

export class ApplicationClient {
  constructor(config = {}) {
    this.config = {
      rootLayoutName: null,
      rootContainer: null,
      rpcClient: {
        errorHandler: {
          // Default error handler
          default: (error) => {
            this.log.error("RPC Error:", error);
          },
          middleware: {
            // Specific middleware error handlers
            Login: (error) => {
              // Example: Redirect to login
              // window.location.href = "/login";
            },
            // ... other middleware error handlers
          },
        },
      },
      transport: { type: "native" },
      session: {  // Moved session config here
        enabled: false,
        authRpc: "AuthRpc"
      },

      projectName: null,
      ...config,
    };


    this.socket = null;
    this.layoutEngine = null;
    this.logger = new Logger("ApplicationClient", this);
    this.log = this.logger;
    this.rpcClient = null;
    this.events = null;
    this.Logger = Logger;
    this.initializeSocketConnection();
    this._sharedData = {};
    this.sessionTokenHandler = null;
    this.notifier = new Notifier(this);
    this._initialized = false;
    this.clientControl = null;
    this.clientCommandHandler = null;
    this.tx = new TranslationManager(this);
    // Lets the native dialog bridge (subsystems/web-runtime/shell/src/bridge.rs,
    // dialog_api_script()) optionally translate its standard button
    // labels without needing any IPC channel into TranslationManager --
    // the bridge script just calls this global if present and falls
    // back to raw English otherwise, so it degrades safely wherever
    // ApplicationClient hasn't initialized yet (e.g. the greeter).
    window.__appmageTranslate = (key) => this.tx.t(key);
    this.platform = null;
    this.pushManager = null;
    this.rds = null;
    this.hotkeys = new HotkeyManager({ appClient: this });
    this.appearance = new AppearanceManager({ appClient: this });
    // What this window was opened to do (LaunchParameters.js), received before the app starts.
    this.launchIntent = Object.freeze({});
    // Late-loaded images paint without needing a hover (WebKitGTK 2.54).
    if (typeof document !== "undefined") {
      installImagePaintFix(document);
      installRemoteImages(document);
      loadSanitizer(document).catch((error) => this.log?.warn?.("The sanitiser did not load; formatted text shows as plain text", { error: error?.message }));
    }
    // A focus ring only after keyboard use, never after a click or a script's focus().
    if (typeof document !== "undefined") installFocusModality(document);
    // The right-click menu of every text field; before any listener of the page.
    if (typeof window !== "undefined") installEditMenu(window);
    // A date can be typed after a click into its field.
    if (typeof window !== "undefined") installDateFields(window);
    // The Menu key and Shift+F10 for every other right-click menu.
    if (typeof window !== "undefined") installMenuKey(window);
    // Left-to-right texts keep their order in a right-to-left interface.
    if (typeof window !== "undefined") installTextDirection(window);
    // Shortcuts in a layout without a-z; before any listener of the page.
    if (typeof window !== "undefined") installLatinShortcutKeys(window, () => this.rpcClient?.call("OSConfigurationRpc.getActiveKeyboard", {}));
    if (typeof window !== "undefined") {
      // Our pages' alert/confirm/prompt never reach WebKit's stock GTK dialog unseen.
      installScriptDialogGuard(window, { logger: new Logger("ScriptDialogGuard") });
      window.appClient = this;
      window.translationManager = this.tx;
      window.desktopApp = window.desktopApp || {};
      window.desktopApp.translationManager = this.tx;
    }
  }

  // Components and helpers reach the translator as appClient.t(),
  // appClient.translationManager.t() or .translate(); all mean this.tx.
  // (Without these, such helpers silently returned the English key.)
  get translationManager() { return this.tx; }

  t(key, replacements = null) { return this.tx.t(key, replacements); }

  initializeSocketConnection() {
    const transport = this.config.transport || {};
    this.socket = transport.type === "socket.io"
      ? globalThis.io(transport.options)
      : new NativeTransport(transport.options);

    this.socket.on("connect", () => {
      if (this.log) {
        this.log.info("Connected to server");
      } else {
        this.log.info("Connected to server");
      }
      if (this.events) {
        this.events.fireLocal("SERVER_CONNECTED");
      }
    });

    this.socket.on("disconnect", () => {
      if (this.log) {
        this.log.info("Disconnected from server");
      } else {
        this.log.info("Disconnected from server");
      }
      if (this.events) {
        this.events.fireLocal("SERVER_DISCONNECTED");
      }
    });

    // Only meaningful on the desktop page (window.webkit.messageHandlers.
    // desktop exists there and nowhere else) -- harmless no-op elsewhere,
    // the module's own guard clauses check for that handler before ever
    // posting. See ExperienceRuntimeBridge.js's header comment.
    ExperienceRuntimeBridge.init(this.socket);
  }

  async start() {

    this.log = new Logger("ApplicationClient");;
    const _bm0 = (n) => { try { window.bootMark?.(n); } catch (_) {} };
    _bm0("ac-start");
    await this.hotkeys.initialize();
    await this.notifier.initialize();
    _bm0("ac-hotkeys-notifier");


    this.events = new EventManager(this.socket);

    if (this.config.session?.enabled) {
      this.sessionTokenHandler = new SessionTokenHandler(
        this.config.session,
        this
      );
    }

    this.platform = new PWAPlatform({ appClient: this });
    await this.platform.initialize();

    // Intercept link clicks globally for platform-aware external link handling (web, electron, capacitor)
    document.addEventListener('click', (e) => {
      const anchor = e.target.closest('a');
      if (anchor) {
        // Skip links with download attributes
        if (anchor.hasAttribute('download')) {
          return;
        }

        const href = anchor.getAttribute('href');
        if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
          try {
            const url = new URL(anchor.href, window.location.href);
            // Only intercept standard web protocols to avoid disrupting mailto/tel/file protocols
            const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
            if (!isHttp) {
              return;
            }

            const isExternal = url.origin !== window.location.origin;
            const isOpenInNewWindow = anchor.getAttribute('target') === '_blank';
            const inMessage = anchor.closest('.ws-msg-bubble, .opc-body, .ws-system-msg, .ws-turn-artifact');

            if (isExternal || isOpenInNewWindow || inMessage) {
              e.preventDefault();

              const showConfirm = !!(this.config.showConfirmOverlay ?? this.config.options?.showConfirmOverlay);

              this.platform.openExternalUrl(anchor.href, { showConfirmOverlay: showConfirm }).catch(err => {
                this.log.error("Failed to open external URL", err);
              });
            }
          } catch (err) {
            // Ignore invalid URLs
          }
        }
      }
    });

    this.rpcClient = new RpcClient(this.socket, this, this.config.rpcClient);
    this.events.fireLocal("ALL_MODULES_INITIALIZING");
    const _bm = (n) => { try { window.bootMark?.(n); } catch (_) {} };

    this.pushManager = new PushManager({ appClient: this });
    await this.pushManager.initialize();
    _bm("ac-pushManager");


    if (this.config.session?.enabled) {
      await this.sessionTokenHandler.initialize();
    }
    _bm("ac-sessionToken");

    await this.tx.initialize();
    _bm("ac-tx");


    this.clientControl = new ClientControl(this); // Instantiate ClientControl
    await this.clientControl.initialize(); // Initialize ClientControl
    _bm("ac-clientControl");

    this.clientCommandHandler = new ClientCommandHandler({ appClient: this });
    await this.clientCommandHandler.initialize();
    _bm("ac-clientCommandHandler");


    this.rds = new ReactiveDataStore(this);
    await this.rds.initialize(); // Initialize RDS
    await this.rds.connect();    // Perform initial connection for 'always' data sets
    _bm("ac-rds");

    this.launchIntent = await receiveLaunchIntent({
      call: (...request) => this.rpcClient.call(...request), log: this.log,
      onUnavailable: () => { this.notifier.warn(this.tx.t("This window could not get what you asked it to open. Open it again from where you started."), { duration: 0 }); },
    });

    if (this.config.layoutConfig && this.config.rootContainer) {
      this.layoutEngine = new LayoutEngine(this);
      await this.layoutEngine.initialize({
        layoutConfig: this.config.layoutConfig,
        rootContainer: this.config.rootContainer,
        appClient: this,
        prefix: ""
      });
      _bm("ac-layoutEngine");
    } else {
      this.log.warn("LayoutEngine not initialized. layoutConfig or rootContainer missing.");
    }

    this._initialized = true;
    this.events.fireLocal("ALL_MODULES_INITIALIZED");
    window.uiProgressManager?.hide?.();

  }

  onReady(cb) {
    if (this._initialized) {
      cb();
      return;
    }
    if (!this.events) {
      setTimeout(() => this.onReady(cb), 10);
      return;
    }
    this.events.local.on("ALL_MODULES_INITIALIZED", () => {
      cb();
      this.events.local.off("ALL_MODULES_INITIALIZED", this); //need to verify this.
    });
  }

  isLoggedIn() {
    if (!this.config.session.enabled) {
      return true;
    }
    return this.sessionTokenHandler ? this.sessionTokenHandler.getCachedLoginStatus() : false;
  }

  setSharedData(key, value) {
    this._sharedData[key] = value;
  }

  getSharedData(key) {
    return this._sharedData[key];
  }
}
