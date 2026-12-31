import { remoteSignLine } from "../applets/remoteSignLine.js";
import { savePageCopy } from "@appmage/app-sdk/hosting";
import { DesktopComponentBase, EDIT_MENU_EVENT, KeyboardLayoutButton, textFieldOf } from "@appmage/app-sdk/component";
import { screenSizedUrl } from "../../WallpaperCrossfade.js";
import { wallpaperBackground } from "../../DesktopWallpaperBackground.js";
import { OutputBackdrops } from "../../OutputBackdrops.js";
import { followLockKeys, refusePaste } from "../../LockKeys.js";
import { keepTabInside } from "../../TabRing.js";
import { HIDE_WEBKIT_CAPS_LOCK_SIGN } from "../../OneCapsLockSign.js";
import { showPhoto } from "../../PersonPhoto.js";
import { SessionPowerMenu } from "./SessionPowerMenu.js";
import { clockText, countDown, unlockOutcome } from "../../UnlockOutcome.js";

export class OsLockScreen extends DesktopComponentBase {
  async render() {
    this.applyStyles();
    const localeSettings = await this.rpc("OSConfigurationRpc.getSettings", { name: "locale" }).catch(() => ({}));
    const root = this.el("section", "os-lock-screen");

    // Disable right-click and text selection
    root.addEventListener("contextmenu", (e) => e.preventDefault());
    // own-edit-menu: none. The clipboard here is the owner's, and somebody else may be standing at the computer.
    root.addEventListener(EDIT_MENU_EVENT, (e) => e.preventDefault());
    root.addEventListener("selectstart", (e) => { if (!textFieldOf(e)) e.preventDefault(); });

    root.innerHTML = `
      <div class="os-lock-clock-container">
        <div class="os-lock-time"></div>
        <div class="os-lock-date"></div>
      </div>
      <form class="os-lock-card">
        <div class="os-lock-person" hidden><span class="os-lock-initial" aria-hidden="true"></span><span class="os-lock-name"></span></div>
        <div class="os-input-wrapper">
          <!-- No "show password" here: what is in the field must never be readable. -->
          <input class="os-input" type="password" placeholder="${this.t("Password")}" aria-label="${this.t("Password")}" autofocus>
          <div class="caps-lock-indicator hidden" title="${this.t("Caps Lock is ON")}">
            <svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 2L4 10h5v8h6v-8h5L12 2zm-3 18h6v2H9v-2z"/></svg>
          </div>
        </div>
        <button class="os-primary-btn" type="submit">${this.t("Unlock")}</button>
        <div class="os-lock-message" role="status"></div>
      </form>
      <div class="os-lock-exit"></div>
    `;

    // Live clock update
    const timeEl = root.querySelector(".os-lock-time");
    const dateEl = root.querySelector(".os-lock-date");
    const updateClock = () => {
      const now = new Date();
      const timeZone = localeSettings.timezone || undefined;
      if (timeEl) timeEl.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: localeSettings.use24h === false, timeZone });
      if (dateEl) dateEl.textContent = now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", timeZone });
    };
    const scheduleClock = () => {
      updateClock();
      const now = new Date();
      const delay = (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50;
      if (this._clockTimeout) clearTimeout(this._clockTimeout);
      this._clockTimeout = setTimeout(scheduleClock, Math.max(1000, delay));
    };
    scheduleClock();


    // Caps Lock indicator logic
    const passwordInput = root.querySelector(".os-input");
    const capsLockIndicator = root.querySelector(".caps-lock-indicator");
    this._keyboardButton = new KeyboardLayoutButton({ appClient: this.appClient, inField: true, returnFocus: () => passwordInput.focus() });
    passwordInput.before(this._keyboardButton.render());
    const checkCapsLock = (e) => {
      if (capsLockIndicator) {
        if (e.getModifierState && e.getModifierState("CapsLock")) {
          capsLockIndicator.classList.remove("hidden");
        } else {
          capsLockIndicator.classList.add("hidden");
        }
      }
    };
    passwordInput.addEventListener("keydown", checkCapsLock);
    passwordInput.addEventListener("keyup", checkCapsLock);
    passwordInput.addEventListener("focus", checkCapsLock);
    passwordInput.addEventListener("blur", () => {
      capsLockIndicator?.classList.add("hidden");
    });
    this._stopKeys?.();
    this._stopKeys = followLockKeys(document, passwordInput);
    this._stopTab?.();
    this._stopTab = keepTabInside(document, root);
    this._stopPaste?.();
    this._stopPaste = refusePaste(document);

    root.querySelector("form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const passwordInput = root.querySelector(".os-input");
      const submitBtn = root.querySelector(".os-primary-btn");
      const password = passwordInput.value;
      const messageEl = root.querySelector(".os-lock-message");
      const card = root.querySelector(".os-lock-card");

      if (!password) return;

      // Prevent double-submit
      submitBtn.disabled = true;
      passwordInput.disabled = true;
      messageEl.style.color = "rgba(255,255,255,0.76)";
      messageEl.textContent = (globalThis.translationManager?.t("Verifying...") ?? "Verifying...");

      try {
        // AuthRpc.unlock resolves the current session user server-side —
        // never pass the username from the client to avoid spoofing.
        const success = await this.rpc("AuthRpc.unlock", { password });
        if (success) {
          messageEl.style.color = "var(--success, #22c55e)";
          messageEl.textContent = (globalThis.translationManager?.t("Unlocked!") ?? "Unlocked!");
          if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.lock) {
            window.webkit.messageHandlers.lock.postMessage(JSON.stringify({ action: "unlock" }));
          } else {
            this.log.info("Mock session unlock: lock message handler not found.");
            this.appClient.layoutEngine.navigate("/desktop");
          }
        } else this._notUnlocked(root, null);
      } catch (err) {
        this.log.warn("The password was not checked", { code: err?.code });
        this._notUnlocked(root, err);
      }
    });

    void this._showPerson(root);
    const message = root.querySelector(".os-lock-message");
    new SessionPowerMenu({
      t: (text, values) => this.t(text, values), rpc: (method, params) => this.rpc(method, params), log: this.log,
      say: (text) => { message.style.color = ""; message.textContent = text; },
      back: () => passwordInput.focus(),
    }).mount(root.querySelector(".os-lock-exit"));

    let lockToken = 0;
    // Every other monitor is covered by the shell and shows the picture too, darkened like this page.
    const backdrops = new OutputBackdrops({ shade: 0.5 });
    const setWallpaper = async (bg) => {
      if (!bg) return;
      backdrops.show(wallpaperBackground(bg));
      const gradient = "radial-gradient(circle at center, rgba(10, 10, 15, 0.25) 0%, rgba(0, 0, 0, 0.72) 100%)";
      
      if (typeof bg === "string") {
        if (bg.startsWith("#") || bg.startsWith("rgb") || bg.startsWith("linear-gradient")) {
          root.style.setProperty("background", `${gradient}, ${bg}`, "important");
          return;
        }
        // The person's desktop picture (themes spec §4.1): screen-sized and decoded before it
        // replaces the old one, so the lock screen never paints half a picture or stalls.
        const sized = screenSizedUrl(bg, { width: window.innerWidth || 1920, height: window.innerHeight || 1080, dpr: window.devicePixelRatio || 1 });
        const finalUrl = sized.includes("current-") ? `${sized}${sized.includes("?") ? "&" : "?"}t=${Date.now()}` : sized;
        const token = ++lockToken;
        const image = new Image();
        image.decoding = "async";
        image.src = finalUrl;
        await image.decode().catch(() => {});
        if (token !== lockToken) return;
        this._lockPicture = image;
        root.style.setProperty("background", `${gradient}, url('${finalUrl}') center/cover no-repeat`, "important");
        return;
      }
      
      if (bg.type === "color" || bg.type === "gradient") {
        root.style.setProperty("background", `${gradient}, ${bg.value}`, "important");
      } else {
        const url = bg.resolvedUrl || bg.value || "/assets/wallpaper.jpg";
        const finalUrl = url.includes("current-") ? `${url}?t=${Date.now()}` : url;
        root.style.setProperty("background", `${gradient}, url('${finalUrl}') center/cover no-repeat`, "important");
      }
    };

    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      socket.on("reload-lock", () => {
        this.log.info("Reload lock event received");
        window.location.reload();
      });
      socket.on("reload-page", () => {
        this.log.info("Reload all pages event received");
        window.location.reload();
      });
      socket.on("lock-wallpaper-changed", (data) => setWallpaper(data.url));
      socket.on("wallpaper-changed", (data) => setWallpaper(data.lock || data.desktop || data.login));
    }

    try {
      const wallpapers = await this.rpc("WallpaperRpc.getWallpapers");
      setWallpaper(wallpapers?.lock || wallpapers?.desktop || wallpapers?.login);
    } catch (e) {
      this.log.warn("Failed to fetch initial lock wallpaper:", e);
    }

    try {
      const greeterSettings = await this.rpc("OSConfigurationRpc.getGreeterSettings");
      if (greeterSettings && greeterSettings.theme) {
        document.documentElement.setAttribute("data-bs-theme", greeterSettings.theme);
        savePageCopy("theme", greeterSettings.theme);
      }
    } catch (e) {
      this.log.warn("Failed to fetch initial greeter settings:", e);
    }

    root.append(remoteSignLine(this));
    return root;
  }

  /** Whose session this is, as the sign-in screen names it. Without an answer the line stays away. */
  async _showPerson(root) {
    try {
      const account = await this.rpc("SystemRpc.getMyAccount");
      const name = String(account?.displayName || account?.username || "").split(",", 1)[0].trim();
      if (!name) return;
      root.querySelector(".os-lock-name").textContent = name;
      const initial = root.querySelector(".os-lock-initial");
      initial.textContent = [...name][0].toUpperCase();
      showPhoto(initial, account.signInPhoto);
      root.querySelector(".os-lock-person").hidden = false;
    } catch (error) { this.log.warn("The person's name was not read", { error: error?.message }); }
  }

  /** Says why, and gives the field back: at once, or after the wait the server asked for. */
  _notUnlocked(root, error) {
    const t = (text, values) => this.t(text, values);
    const input = root.querySelector(".os-input"), button = root.querySelector(".os-primary-btn");
    const message = root.querySelector(".os-lock-message"), card = root.querySelector(".os-lock-card");
    const ready = () => { button.disabled = false; input.disabled = false; input.focus(); };
    const { text, waitSeconds } = unlockOutcome(error, t);
    message.style.color = "var(--danger, #ff4d4d)";
    message.textContent = text;
    // A password that could not be checked may be right: it stays in the field.
    if (!error || waitSeconds) input.value = "";
    card.classList.add("shake");
    setTimeout(() => card.classList.remove("shake"), 500);
    this._stopWait?.();
    if (!waitSeconds) { ready(); return; }
    // A screen reader says the wait once; the numbers that follow are only drawn.
    const spoken = this.el("span", "os-lock-spoken"), drawn = this.el("span");
    spoken.textContent = text;
    drawn.setAttribute("aria-hidden", "true");
    message.replaceChildren(spoken, drawn);
    this._stopWait = countDown(waitSeconds, {
      onTick: (left) => { drawn.textContent = t("Too many attempts. Try again in {time}.", { time: clockText(left) }); },
      onEnd: () => { message.textContent = ""; ready(); },
    });
  }

  destroy() {
    this._stopWait?.();
    this._stopKeys?.();
    this._stopTab?.();
    this._stopPaste?.();
    this._keyboardButton?.destroy();
    if (this._clockTimeout) {
      clearTimeout(this._clockTimeout);
      this._clockTimeout = null;
    }
    super.destroy();
  }
}


OsLockScreen.styles = `
  .os-lock-screen {
    min-height: 100vh;
    width: 100vw;
    background: linear-gradient(120deg, #151b20, #2b3034 48%, #171819);
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2rem;
    color: var(--os-text-primary);
    font-family: var(--os-font-display, inherit);
    font-size: var(--app-font-ui-size);
    text-align: center;
    user-select: none;
    -webkit-user-select: none;
  }

  .os-lock-clock-container {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin-bottom: 2rem;
  }

  .os-lock-time {
    font-size: 5.5rem;
    font-weight: var(--os-font-heading-weight, 800);
    letter-spacing: -2px;
    line-height: 1;
    color: var(--os-text-primary);
    text-shadow: 0 4px 12px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
  }

  .os-lock-date {
    font-size: 1.5rem;
    font-weight: var(--os-weight-medium, 500);
    color: var(--os-text-secondary);
    text-shadow: 0 2px 8px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
  }

  .os-lock-card {
    background: var(--os-surface-overlay);
    backdrop-filter: var(--os-surface-overlay-blur);
    -webkit-backdrop-filter: var(--os-surface-overlay-blur);
    border-width: var(--os-border-width);
    border-style: var(--os-border-style);
    border-color: var(--os-border-color);
    box-shadow: var(--os-shadow-lg);
    padding: 2.5rem;
    border-radius: var(--os-radius-lg);
    width: min(360px, calc(100vw - 40px));
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    transition: transform var(--os-motion-duration-base) var(--os-motion-easing-spring),
                background-color var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }

  .os-lock-card:hover {
    transform: var(--os-motion-lift-hover) var(--os-motion-scale-hover);
    box-shadow: var(--os-shadow-glow, var(--os-shadow-lg));
  }

  .os-lock-card.shake {
    animation: shake var(--os-motion-duration-slow) cubic-bezier(.36,.07,.19,.97) both;
  }

  @keyframes shake {
    10%, 90% { transform: translate3d(-1px, 0, 0); }
    20%, 80% { transform: translate3d(2px, 0, 0); }
    30%, 50%, 70% { transform: translate3d(-4px, 0, 0); }
    40%, 60% { transform: translate3d(4px, 0, 0); }
  }

  .os-input-wrapper {
    position: relative;
    width: 100%;
  }

  .caps-lock-indicator {
    position: absolute;
    inset-block-start: 50%;
    inset-inline-end: 14px;
    transform: translateY(-50%);
    color: var(--os-text-muted);
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    width: 16px;
    height: 16px;
    transition: opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .caps-lock-indicator svg {
    width: 16px;
    height: 16px;
    display: block;
  }

  .caps-lock-indicator.hidden {
    display: none !important;
  }
${HIDE_WEBKIT_CAPS_LOCK_SIGN}
  .os-input {
    width: 100%;
    padding: 0.85rem 4rem;
    border-radius: var(--os-radius-sm);
    background: var(--os-surface-3);
    border: var(--os-border-width) var(--os-border-style) var(--os-border-color);
    color: var(--os-text-primary);
    font-family: inherit;
    font-size: 1rem;
    outline: none;
    transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard),
                box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard),
                background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    text-align: center;
  }

  .os-input:focus {
    border-color: var(--os-accent);
    background: var(--os-surface-2);
    box-shadow: var(--os-shadow-focus);
  }

  .os-primary-btn {
    padding: 0.85rem;
    border-radius: var(--os-radius-sm);
    background: var(--os-accent);
    border: var(--os-border-width) var(--os-border-style) var(--os-border-color);
    color: var(--os-on-color) !important;
    font-size: 1rem;
    font-weight: var(--os-weight-semibold, 600);
    cursor: pointer;
    box-shadow: var(--os-shadow-glow, var(--os-shadow-sm));
    transition: background var(--os-motion-duration-base) var(--os-motion-easing-standard),
                transform var(--os-motion-duration-fast) var(--os-motion-easing-standard),
                box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .os-primary-btn:hover {
    background: color-mix(in srgb, var(--os-accent), var(--os-scrim-color) 10%);
    transform: var(--os-motion-lift-hover) var(--os-motion-scale-hover);
    box-shadow: var(--os-shadow-glow, var(--os-shadow-md));
  }

  .os-primary-btn:active {
    transform: scale(0.96);
  }

  .os-lock-spoken {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }

  .os-lock-message {
    font-size: 0.85rem;
    min-height: 1.2rem;
    color: var(--os-text-secondary);
    margin-top: 0.25rem;
    font-weight: 500;
  }
${SessionPowerMenu.styles}
  .os-lock-person[hidden] { display: none; }
`;
