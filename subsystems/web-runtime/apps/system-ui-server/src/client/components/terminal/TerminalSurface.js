import { DesktopComponentBase } from "../DesktopComponentBase.js";

let libraryPromise = null;

async function loadTerminalLibraries() {
  if (!libraryPromise) {
    libraryPromise = Promise.all([
      import("/terminal-assets/xterm.mjs"),
      import("/terminal-assets/addon-fit.mjs"),
      import("/terminal-assets/addon-search.mjs"),
      import("/terminal-assets/addon-unicode11.mjs")
    ]).then(([xterm, fit, search, unicode]) => ({ xterm, fit, search, unicode }));
  }
  return libraryPromise;
}

function ensureTerminalStyles() {
  if (document.querySelector('link[data-appmage-xterm="true"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/terminal-assets/xterm.css";
  link.dataset.appmageXterm = "true";
  document.head.appendChild(link);
}

function isApplicationShortcut(event) {
  const key = String(event.key || "").toLowerCase();
  const primary = event.ctrlKey || event.metaKey;
  if (event.altKey && /^[1-9]$/.test(key)) return true;
  if (!primary) return key === "f2";
  if (key === "tab" || key === "pageup" || key === "pagedown") return true;
  return event.shiftKey && ["a", "c", "f", "k", "n", "t", "v", "w"].includes(key);
}

/** OSC 52 bounds (docs/usage.md "Program output can't reach the clipboard"): at most this many decoded characters. */
export const OSC52_MAX_CHARS = 100000;
// UTF-8 is at most 4 bytes a character, base64 4 characters per 3 bytes: anything longer can't be within the limit
const OSC52_MAX_ENCODED = Math.ceil((OSC52_MAX_CHARS * 4) / 3) + 4;

/**
 * Parse an OSC 52 payload (`Pc;Pd`). Returns `{action:"write", text}` for a valid clipboard write, `{action:"read"}` for a
 * query (always refused), or `{action:"invalid", reason}`. Never throws; the payload is never logged by callers.
 */
export function parseOsc52(data) {
  const value = String(data ?? "");
  const split = value.indexOf(";");
  if (split < 0) return { action: "invalid", reason: "malformed" };
  const selector = value.slice(0, split);
  let payload = value.slice(split + 1);
  if (!/^[cps]*$/u.test(selector)) return { action: "invalid", reason: "selector" };
  if (payload === "?") return { action: "read" };
  if (!payload) return { action: "invalid", reason: "empty" };
  if (payload.length > OSC52_MAX_ENCODED) return { action: "invalid", reason: "too-large" };
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(payload) || payload.length % 4 === 1) return { action: "invalid", reason: "base64" };
  if (payload.length % 4) payload += "=".repeat(4 - (payload.length % 4));
  let text;
  try {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { action: "invalid", reason: "encoding" };
  }
  if (!text) return { action: "invalid", reason: "empty" };
  if ([...text].length > OSC52_MAX_CHARS) return { action: "invalid", reason: "too-large" };
  return { action: "write", text };
}

/** Pasted text keeps tab, newline and carriage return; every other C0/C1 control (ESC included) is removed (docs/usage.md). */
export function sanitizePasteText(text) {
  return String(text ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "");
}

/** True when text has a line break before its last line: without bracketed paste each line could run as a command. */
export function isMultilinePaste(text) {
  return /[\r\n]/u.test(String(text ?? "").replace(/[\r\n]+$/u, ""));
}

const isWebLink = uri => { try { return ["http:", "https:"].includes(new URL(uri).protocol); } catch { return false; } };

export class TerminalSurface extends DesktopComponentBase {
  static styles = `
    .ots-root { --ots-terminal-bg: #f7f7f8; inline-size: 100%; block-size: 100%; min-inline-size: 0; min-block-size: 0; overflow: hidden; background: var(--ots-terminal-bg); position: relative; }
    [data-bs-theme="dark"] .ots-root { --ots-terminal-bg: #101216; }
    .ots-root .xterm { inline-size: 100%; block-size: 100%; padding: 0; background: var(--ots-terminal-bg); }
    .ots-root .xterm-viewport { background: var(--ots-terminal-bg) !important; scrollbar-color: rgba(127,127,127,.35) transparent; }
    .ots-prompt { position: absolute; inset-inline: 0; inset-block-start: 0; z-index: 5; display: flex; justify-content: center; padding: 12px; pointer-events: none; }
    .ots-prompt-box { pointer-events: auto; max-inline-size: min(520px, 100%); background: var(--bs-body-bg); color: var(--bs-body-color); border: 1px solid var(--bs-border-color); border-radius: 10px; box-shadow: 0 8px 30px rgba(0,0,0,.35); padding: 12px 14px; display: grid; gap: 8px; animation: ots-prompt-in .14s ease-out; }
    .ots-prompt-message { margin: 0; font-weight: 600; font-size: var(--os-text-sm); }
    .ots-prompt-detail { margin: 0; font-family: var(--app-font-terminal, monospace); font-size: var(--os-text-xs, 12px); white-space: pre-wrap; overflow-wrap: anywhere; max-block-size: 7.5em; overflow: auto; color: var(--bs-secondary-color); }
    .ots-prompt-actions { display: flex; gap: 8px; justify-content: flex-end; }
    @keyframes ots-prompt-in { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
    .ots-placeholder { block-size: 100%; display: grid; place-items: center; color: var(--bs-secondary-color); font-size: var(--os-text-sm); }
  `;

  constructor(config) {
    super(config);
    this.session = null;
    this.streamToken = null;
    this.terminal = null;
    this.fitAddon = null;
    this.searchAddon = null;
    this.webglAddon = null;
    this.resizeObserver = null;
    this._fitTimer = null;
    this.parserDisposables = [];
    this.lastNotificationAt = 0;
    this.replaying = false;
    this.prompt = null;
    this._dataHandler = payload => {
      if (payload?.sessionId === this.session?.id) this.terminal?.write(payload.data || "");
    };
    this._exitHandler = payload => {
      if (payload?.sessionId !== this.session?.id) return;
      this.terminal?.write(`\r\n\x1b[2m[${this.t("Process exited with code {code}", { code: payload.exitCode ?? this.t("unknown") })}]\x1b[0m\r\n`);
      this.emit("exit", payload);
    };
    this.applyStyles();
  }

  async initialize() {
    ensureTerminalStyles();
    // Start fetching the renderer while the panel loads settings and sessions; prepare() awaits it.
    loadTerminalLibraries().catch(error => this.log.warn("Terminal libraries failed to load:", error?.message || error));
    this.container = this.el("div", "ots-root");
    this.container.setAttribute("role", "application");
    this.container.setAttribute("aria-label", this.t("Terminal"));
    this.container.appendChild(this.el("div", "ots-placeholder", this.t("Starting terminal…")));
    this.container.addEventListener("pointerdown", () => this.focus());
    this.container.addEventListener("click", () => this.focus());
    // every native paste (context menu, middle click, the browser's own key binding) takes the one safe paste path
    this.container.addEventListener("paste", event => {
      if (!event.target?.closest?.(".xterm")) return;
      event.preventDefault();
      event.stopPropagation();
      this.pasteText(event.clipboardData?.getData("text/plain") || "");
    }, true);
    this.appClient.socket.on("terminal:data", this._dataHandler);
    this.appClient.socket.on("terminal:exit", this._exitHandler);
    await super.initialize();
  }

  async connect(session, settings = {}) {
    this.session = session;
    this.streamToken = session.streamToken;
    await this.prepare(settings);
    this.dismissPrompt();
    this.terminal.reset();
    // replayed backlog is history: its OSC 52 / notification sequences never prompt or notify again
    if (session.backlog) {
      this.replaying = true;
      this.terminal.write(session.backlog, () => { this.replaying = false; });
    }
    this.scheduleFit();
    this.terminal.focus();
  }

  async prepare(settings = {}) {
    if (!this.terminal) await this.createTerminal(settings);
  }

  async createTerminal(settings) {
    const { xterm, fit, search, unicode } = await loadTerminalLibraries();
    this.container.replaceChildren();
    this.terminal = new xterm.Terminal({
      allowProposedApi: false,
      convertEol: false,
      cursorBlink: settings.cursorBlink !== false,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--app-font-terminal").trim() || '"JetBrains Mono", "Noto Sans Mono", monospace',
      fontSize: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-font-terminal-size")) || Number(settings.fontSize || 13),
      minimumContrastRatio: 4.5,
      scrollback: Number(settings.scrollback || 10000),
      theme: this.resolveTheme(),
      // OSC 8 links: http(s) only, real address on hover, opened only after the user confirms it
      linkHandler: {
        allowNonHttpProtocols: false,
        activate: (event, uri) => this.confirmOpenLink(uri),
        hover: (event, uri) => { if (this.container) this.container.title = uri; },
        leave: () => this.container?.removeAttribute("title")
      }
    });
    this.fitAddon = new fit.FitAddon();
    this.searchAddon = new search.SearchAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(this.searchAddon);
    try {
      const unicodeAddon = new unicode.Unicode11Addon();
      this.terminal.loadAddon(unicodeAddon);
      this.terminal.unicode.activeVersion = "11";
    } catch {}
    this.terminal.open(this.container);
    this.titleDisposable = this.terminal.onTitleChange(title => this.emit("titleChanged", { title }));
    this.parserDisposables.push(
      this.terminal.parser.registerOscHandler(9, data => this.handleNotificationSequence(9, data)),
      this.terminal.parser.registerOscHandler(777, data => this.handleNotificationSequence(777, data)),
      this.terminal.parser.registerOscHandler(52, data => this.handleClipboardSequence(data))
    );
    this.terminal.onData(data => {
      if (!this.streamToken) return;
      this.appClient.socket.emit("terminal:input", { streamToken: this.streamToken, data });
    });
    this.terminal.attachCustomKeyEventHandler(event => this.handleTerminalKey(event));
    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(this.container);
    this._themeHandler = () => {
      if (!this.terminal) return;
      const styles = getComputedStyle(document.documentElement);
      this.terminal.options.theme = this.resolveTheme();
      this.terminal.options.fontFamily = styles.getPropertyValue("--app-font-terminal").trim() || this.terminal.options.fontFamily;
      this.terminal.options.fontSize = parseFloat(styles.getPropertyValue("--app-font-terminal-size")) || this.terminal.options.fontSize;
      this.scheduleFit();
    };
    window.addEventListener("themeChanged", this._themeHandler);
    window.addEventListener("appearanceChanged", this._themeHandler);
    this.themeObserver = new MutationObserver(this._themeHandler);
    this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-bs-theme"] });
    this.requestedRenderer = settings.renderer || "auto";
    this.activeRenderer = "dom";
    this.rendererFallback = null;
    if (this.requestedRenderer !== "dom") await this.tryWebgl();
  }

  /** xterm's key hook: Ctrl+Shift+C/V act once (the browser default is suppressed) and app shortcuts reach the app. */
  handleTerminalKey(event) {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyC" && event.type === "keydown") {
      event.preventDefault();
      this.copySelection();
      return false;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyV" && event.type === "keydown") {
      // the browser's own paste for this key would deliver the text a second time
      event.preventDefault();
      this.pasteClipboard();
      return false;
    }
    if (event.type === "keydown" && isApplicationShortcut(event)) return false;
    return true;
  }

  /** Requested versus active renderer, with an honest fallback reason. Bounded scalars only. */
  getRendererState() {
    return { requested: String(this.requestedRenderer || "auto").slice(0, 16), active: this.activeRenderer === "webgl" ? "webgl" : "dom", fallback: this.rendererFallback ? String(this.rendererFallback).slice(0, 120) : null };
  }

  /** Apply a changed renderer setting to the terminal that is already open: the one xterm instance is shared by every tab. */
  async applyRenderer(renderer) {
    if (!this.terminal) return this.getRendererState();
    this.requestedRenderer = renderer || "auto";
    if (this.requestedRenderer === "dom") {
      this.webglAddon?.dispose();
      this.webglAddon = null;
      this.activeRenderer = "dom";
      this.rendererFallback = null;
    } else if (!this.webglAddon) {
      await this.tryWebgl();
    }
    return this.getRendererState();
  }

  loadWebglModule() { return import("/terminal-assets/addon-webgl.mjs"); }

  async tryWebgl() {
    try {
      const { WebglAddon } = await this.loadWebglModule();
      this.webglAddon = new WebglAddon();
      this.webglAddon.onContextLoss(() => {
        this.webglAddon?.dispose();
        this.webglAddon = null;
        this.activeRenderer = "dom";
        this.rendererFallback = "WebGL context lost; using the core renderer";
      });
      this.terminal.loadAddon(this.webglAddon);
      this.activeRenderer = "webgl";
      this.rendererFallback = null;
    } catch (error) {
      // the addon may have been constructed (and partly initialised) before loadAddon failed: release it before dropping the reference
      try { this.webglAddon?.dispose(); } catch { /* a half-built addon may refuse to dispose */ }
      this.webglAddon = null;
      this.activeRenderer = "dom";
      this.rendererFallback = `WebGL unavailable: ${error?.message || error}`;
      this.log.info("WebGL terminal renderer unavailable; using the core renderer.", error?.message || error);
    }
  }

  scheduleFit() {
    clearTimeout(this._fitTimer);
    this._fitTimer = setTimeout(() => {
      if (!this.fitAddon || !this.session || this.container.offsetParent === null) return;
      try {
        this.fitAddon.fit();
        const cols = this.terminal.cols;
        const rows = this.terminal.rows;
        this.appClient.socket.emit("terminal:resize", { streamToken: this.streamToken, cols, rows });
      } catch {}
    }, 60);
  }

  resolveTheme() {
    const styles = getComputedStyle(document.documentElement);
    const dark = (document.documentElement.getAttribute("data-bs-theme") || "").includes("dark");
    return {
      background: dark ? "#101216" : "#f7f7f8",
      foreground: dark ? "#e8e8e8" : "#202124",
      cursor: styles.getPropertyValue("--bs-primary").trim() || "#e64612",
      cursorAccent: dark ? "#101216" : "#f7f7f8",
      selectionBackground: dark ? "#46505f" : "#b7d4ff",
      black: "#181818", red: "#e06c75", green: "#98c379", yellow: "#e5c07b",
      blue: "#61afef", magenta: "#c678dd", cyan: "#56b6c2", white: "#d7dae0",
      brightBlack: "#5c6370", brightRed: "#ff7a85", brightGreen: "#b5e890", brightYellow: "#ffd68a",
      brightBlue: "#78bfff", brightMagenta: "#d997ef", brightCyan: "#72d4df", brightWhite: "#ffffff"
    };
  }

  findNext(term, options = {}) { return this.searchAddon?.findNext(term, options); }
  findPrevious(term, options = {}) { return this.searchAddon?.findPrevious(term, options); }
  clear() { this.terminal?.clear(); }
  // Read-only probes used by the Terminal feature contract to verify an effect independently of the call that caused it.
  hasSelection() { return Boolean(this.terminal?.hasSelection?.()); }
  /** Lines of scrollback above the viewport (0 right after a clear); null before the terminal exists. */
  scrollbackLines() { const lines = this.terminal?.buffer?.active?.baseY; return Number.isInteger(lines) ? lines : null; }
  focus() {
    if (!this.terminal) return;
    try {
      this.terminal.focus();
      const textarea = this.container?.querySelector(".xterm-helper-textarea") || this.terminal.textarea;
      if (textarea && document.activeElement !== textarea) {
        textarea.focus();
      }
    } catch {}
  }

  async copySelection() {
    const selection = this.terminal?.getSelection();
    if (!selection) return false;
    try {
      await navigator.clipboard.writeText(selection);
      return true;
    } catch (error) {
      this.log.warn("Clipboard copy failed", error?.name || "error");
      return false;
    }
  }

  async pasteClipboard() {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch (error) {
      this.log.warn("Clipboard paste failed", error?.name || "error");
      return false;
    }
    return this.pasteText(text);
  }

  /**
   * The one paste path (docs/usage.md "Copy and paste by a person"): controls removed, newlines as Enter, bracketed when the
   * program asked for it, and a multi-line paste without bracketed paste only after the user confirms. Resolves true only
   * when text was sent.
   */
  async pasteText(raw) {
    const text = sanitizePasteText(raw);
    if (!text || !this.terminal || !this.streamToken) return false;
    const deliver = () => {
      if (!this.terminal || !this.streamToken) return false;
      this.terminal.paste(text);
      return true;
    };
    if (this.terminal.modes?.bracketedPasteMode || !isMultilinePaste(text)) return deliver();
    const count = text.replace(/[\r\n]+$/u, "").split(/\r\n|\r|\n/u).length;
    return new Promise(resolve => this.showPrompt({
      message: this.t("Paste {count} lines?", { count }),
      detail: this.t("This program has not turned on safe paste, so each line may run as a command."),
      confirmLabel: this.t("Paste"),
      onConfirm: () => resolve(deliver()),
      onCancel: () => resolve(false)
    }));
  }

  /** OSC 52: reads are refused, writes wait for the user's Copy click; the payload is never logged. */
  handleClipboardSequence(data) {
    if (this.replaying) return true;
    const request = parseOsc52(data);
    if (request.action !== "write") {
      this.log.info("Refused a terminal clipboard request", { reason: request.action === "read" ? "read" : request.reason });
      return true;
    }
    if (this.prompt) return true; // one request at a time; the rest are dropped
    const characters = [...request.text].length;
    const preview = [...request.text].slice(0, 200).join("") + (characters > 200 ? "…" : "");
    this.showPrompt({
      message: this.t("A program in this terminal wants to copy {count} characters to your clipboard.", { count: characters }),
      detail: preview,
      confirmLabel: this.t("Copy"),
      cancelLabel: this.t("Deny"),
      onConfirm: () => {
        navigator.clipboard.writeText(request.text).catch(error => this.log.warn("Terminal clipboard copy failed", error?.name || "error"));
      }
    });
    return true;
  }

  /** OSC 8 link click: show the full real address and open it only after the user confirms. */
  confirmOpenLink(uri) {
    if (!isWebLink(uri)) return;
    this.showPrompt({
      message: this.t("Open this link?"),
      detail: String(uri).slice(0, 2048),
      confirmLabel: this.t("Open"),
      onConfirm: () => {
        const opener = this.appClient?.platform?.openExternalUrl;
        if (opener) opener.call(this.appClient.platform, uri).catch(error => this.log.warn("Terminal link open failed", error?.message || error));
        else window.open(uri, "_blank", "noopener,noreferrer");
      }
    });
  }

  /** A small in-terminal question bound to the current tab. Confirm runs inside the click, so it has user activation. */
  showPrompt({ message, detail = "", confirmLabel, cancelLabel = this.t("Cancel"), onConfirm, onCancel }) {
    this.dismissPrompt();
    const wrapper = this.el("div", "ots-prompt");
    const box = this.el("div", "ots-prompt-box");
    box.setAttribute("role", "alertdialog");
    const text = this.el("p", "ots-prompt-message");
    text.textContent = message;
    box.appendChild(text);
    if (detail) {
      const extra = this.el("p", "ots-prompt-detail");
      extra.textContent = detail;
      box.appendChild(extra);
    }
    const actions = this.el("div", "ots-prompt-actions");
    const cancel = this.el("button", "btn btn-sm btn-secondary ots-prompt-cancel");
    cancel.type = "button";
    cancel.textContent = cancelLabel;
    const confirm = this.el("button", "btn btn-sm btn-primary ots-prompt-confirm");
    confirm.type = "button";
    confirm.textContent = confirmLabel;
    const prompt = { element: wrapper, sessionId: this.session?.id ?? null, onCancel };
    const finish = approved => {
      if (this.prompt !== prompt) return;
      this.prompt = null;
      wrapper.remove();
      if (approved) onConfirm?.(); else onCancel?.();
      this.focus();
    };
    cancel.addEventListener("click", () => finish(false));
    confirm.addEventListener("click", () => finish(true));
    box.addEventListener("keydown", event => { if (event.key === "Escape") { event.stopPropagation(); finish(false); } });
    actions.append(cancel, confirm);
    box.appendChild(actions);
    wrapper.appendChild(box);
    this.prompt = prompt;
    this.container?.appendChild(wrapper);
    cancel.focus?.();
    return prompt;
  }

  /** Cancel the pending question (tab change, close or a newer human paste). */
  dismissPrompt() {
    const prompt = this.prompt;
    if (!prompt) return;
    this.prompt = null;
    prompt.element?.remove?.();
    prompt.onCancel?.();
  }

  handleNotificationSequence(identifier, data) {
    if (this.replaying) return true;
    const now = Date.now();
    if (now - this.lastNotificationAt < 500) return true;
    const value = String(data || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (!value) return true;
    let title = this.t("Terminal");
    let text = value;
    if (identifier === 777) {
      const parts = value.split(";");
      if (parts[0] === "notify") parts.shift();
      if (parts.length > 1) title = parts.shift() || title;
      text = parts.join(";") || title;
    }
    this.lastNotificationAt = now;
    this.rpc("NotificationRpc.receiveNotification", {
      notif: {
        title: title.slice(0, 120),
        text: text.slice(0, 1024),
        appName: this.t("Terminal"),
        icon: "terminal"
      }
    }).catch(error => this.log.warn("Terminal notification delivery failed", error));
    return true;
  }

  async render() { return this.container; }

  destroy() {
    this.dismissPrompt();
    clearTimeout(this._fitTimer);
    this.resizeObserver?.disconnect();
    this.themeObserver?.disconnect();
    this.appClient.socket.off("terminal:data", this._dataHandler);
    this.appClient.socket.off("terminal:exit", this._exitHandler);
    if (this._themeHandler) window.removeEventListener("themeChanged", this._themeHandler);
    if (this._themeHandler) window.removeEventListener("appearanceChanged", this._themeHandler);
    if (this.streamToken) this.appClient.socket.emit("terminal:detach", { streamToken: this.streamToken });
    this.webglAddon?.dispose();
    this.titleDisposable?.dispose();
    for (const disposable of this.parserDisposables) disposable?.dispose();
    this.parserDisposables = [];
    this.terminal?.dispose();
    super.destroy();
  }
}
