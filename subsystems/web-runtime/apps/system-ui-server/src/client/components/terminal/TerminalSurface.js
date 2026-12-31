import { DesktopComponentBase } from "../DesktopComponentBase.js";
import { EDIT_MENU_EVENT, openEditMenu } from "../../core/EditMenu.js";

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
  if (!primary) return false; // F2 and the other function keys are the program's
  if (key === "tab" || key === "pageup" || key === "pagedown") return true;
  return event.shiftKey && ["a", "c", "f", "k", "n", "r", "t", "v", "w"].includes(key);
}

/** OSC 52 bounds (docs/usage.md "Program output can't reach the clipboard"): at most this many decoded characters. */
export const OSC52_MAX_CHARS = 100000;

/** Width of the scrollbar in pixels. xterm's own is 14 wide and takes no page style. */
export const SCROLLBAR_WIDTH = 8;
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

/** Ctrl with +, - or 0 (also on the number pad): "in", "out", "reset", or null. Ctrl+_ stays the program's. */
export function zoomKey(event) {
  if (event.type !== "keydown" || event.altKey || !(event.ctrlKey || event.metaKey)) return null;
  if (event.key === "+" || (event.key === "=" && !event.shiftKey)) return "in";
  if (event.shiftKey) return null;
  return event.key === "-" ? "out" : event.key === "0" ? "reset" : null;
}

const FONT_SIZES = [6, 40];
const LINK_ROWS = 24;
const WEB_ADDRESS = /https?:\/\/[^\s"'<>`{}|\\^\u0000-\u001f]+/giu;

const ADDRESS_MAX = 8192;

/** An address without what the sentence around it added: punctuation, and a closing bracket that was not opened in it. */
function trimAddress(address) {
  const open = { ")": 0, "]": 0 }; // for each kind, the brackets opened minus those closed
  for (const character of address) {
    if (character === "(") open[")"] += 1;
    else if (character === "[") open["]"] += 1;
    else if (character in open) open[character] -= 1;
  }
  let end = address.length;
  for (; end > 0; end -= 1) {
    const last = address[end - 1];
    if (last in open ? open[last] >= 0 : !".,;:!?*".includes(last)) break;
    if (last in open) open[last] += 1;
  }
  return address.slice(0, end);
}

/**
 * The plain web addresses on a line of an xterm buffer (`y` counts from 1, as in xterm's link providers), also those
 * that go on over wrapped lines. Each has its text and its first and last cell.
 */
export function webAddresses(buffer, y) {
  let first = y - 1, last = y - 1;
  while (first > 0 && y - 1 - first < LINK_ROWS && buffer.getLine(first)?.isWrapped) first -= 1;
  while (last - (y - 1) < LINK_ROWS && buffer.getLine(last + 1)?.isWrapped) last += 1;
  let text = "";
  const cells = []; // for each character of `text`, its cell
  for (let row = first; row <= last; row += 1) {
    const line = buffer.getLine(row);
    for (let column = 0; line && column < line.length; column += 1) {
      const cell = line.getCell(column);
      if (!cell || cell.getWidth() === 0) continue; // the second half of a wide character
      const characters = cell.getChars() || " ";
      text += characters;
      for (let index = 0; index < characters.length; index += 1) cells.push({ x: column + 1, y: row + 1 });
    }
  }
  // An address that goes on beyond the rows read here is not a link: only a part of it would open.
  const cut = [buffer.getLine(first)?.isWrapped && 0, buffer.getLine(last + 1)?.isWrapped && text.length];
  return [...text.matchAll(WEB_ADDRESS)]
    .filter(match => match[0].length <= ADDRESS_MAX && match.index !== cut[0] && match.index + match[0].length !== cut[1])
    .map(match => ({ index: match.index, text: trimAddress(match[0]) }))
    .filter(found => webLink(found.text))
    .map(found => ({ text: found.text, range: { start: cells[found.index], end: cells[found.index + found.text.length - 1] } }))
    .filter(({ range }) => range.start.y <= y && range.end.y >= y);
}

/**
 * What a web address really is: `href` is shown and opened, the same text in both places. It is plain ASCII: a name in
 * other letters is written out (xn--), and characters that are invisible or turn the text around are percent-encoded.
 * `host` is the place in it that says whose site it is. Null for anything that isn't a web address.
 */
export function webLink(uri) {
  let url;
  try { url = new URL(uri); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const names = url.href.indexOf("//") + 2, start = url.username || url.password ? url.href.indexOf("@", names) + 1 : names;
  return { href: url.href, host: [start, start + url.host.length] };
}

export class TerminalSurface extends DesktopComponentBase {
  static styles = `
    .ots-root { --ots-terminal-bg: #f7f7f8; inline-size: 100%; block-size: 100%; min-inline-size: 0; min-block-size: 0; overflow: hidden; background: var(--ots-terminal-bg); position: relative; }
    [data-bs-theme="dark"] .ots-root { --ots-terminal-bg: #101216; }
    .ots-root .xterm { inline-size: 100%; block-size: 100%; padding: 0; background: var(--ots-terminal-bg); }
    .ots-root .xterm-viewport { background: var(--ots-terminal-bg) !important; }
    .ots-prompt { position: absolute; inset-inline: 0; inset-block-start: 0; z-index: 5; display: flex; justify-content: center; padding: 12px; pointer-events: none; }
    .ots-prompt-box { pointer-events: auto; max-inline-size: min(520px, 100%); background: var(--bs-body-bg); color: var(--bs-body-color); border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-lg, 10px); box-shadow: var(--os-shadow-lg, 0 8px 30px rgba(0,0,0,.35)); padding: 12px 14px; display: grid; gap: 8px; animation: ots-prompt-in var(--os-motion-duration-fast, .14s) ease-out; }
    .ots-prompt-message { margin: 0; font-weight: 600; font-size: var(--os-text-sm); }
    .ots-prompt-detail { margin: 0; font-family: var(--app-font-terminal, monospace); font-size: var(--os-text-xs, 12px); white-space: pre-wrap; overflow-wrap: anywhere; max-block-size: 7.5em; overflow: auto; color: var(--bs-secondary-color); }
    .ots-prompt-host { color: var(--bs-body-color); }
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
    this.zoomSteps = 0;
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
    // The same menu as a text field's, with the terminal's own Copy and Paste. A program that uses the mouse gets the
    // right button itself; Shift opens the menu there, as in other terminals.
    this.container.addEventListener("contextmenu", event => {
      if (!event.target?.closest?.(".xterm")) return;
      event.preventDefault();
      if ((this.terminal?.modes?.mouseTrackingMode || "none") !== "none" && !event.shiftKey) return;
      openEditMenu(this.terminal.textarea, { x: event.clientX, y: event.clientY }, this.editMenuItems());
    });
    this.container.addEventListener(EDIT_MENU_EVENT, event => {
      if (event.target === this.terminal?.textarea) event.detail.items = this.editMenuItems();
    });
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
    const steps = settings.textZoom?.[session.profile] || 0; // before any wait: a key pressed meanwhile counts from here
    if (steps !== (this.zoomSteps || 0)) this.setZoom(steps);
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
    this.defaultFontSize = Number(settings.fontSize || 13);
    // Every link, marked by the program or plain text: its real address on hover, opened only after the person confirms it.
    const link = {
      activate: (event, uri) => this.confirmOpenLink(uri),
      hover: (event, uri) => {
        if (this.container) this.container.title = uri.length <= ADDRESS_MAX && webLink(uri)?.href || "";
      },
      leave: () => this.container?.removeAttribute("title")
    };
    this.terminal = new xterm.Terminal({
      allowProposedApi: false,
      convertEol: false,
      cursorBlink: settings.cursorBlink !== false,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--app-font-terminal").trim() || '"JetBrains Mono", "Noto Sans Mono", monospace',
      fontSize: this.fontSize(),
      minimumContrastRatio: 4.5,
      scrollback: Number(settings.scrollback || 10000),
      theme: this.resolveTheme(),
      overviewRuler: { width: SCROLLBAR_WIDTH }, // xterm draws its own scrollbar; this is its width
      linkHandler: { allowNonHttpProtocols: false, ...link } // OSC 8 links, http(s) only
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
    // Measured with the font it is drawn in: a line of the substitute is higher, and rows would be missing at the bottom.
    await document.fonts?.load?.(`${this.fontSize()}px ${this.terminal.options.fontFamily}`).catch(() => {});
    this.terminal.open(this.container);
    this.titleDisposable = this.terminal.onTitleChange(title => this.emit("titleChanged", { title }));
    this.parserDisposables.push(
      this.terminal.registerLinkProvider({
        provideLinks: (y, done) => done(webAddresses(this.terminal.buffer.active, y).map(found => ({ ...found, ...link })))
      }),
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
      this.terminal.options.fontSize = this.fontSize();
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

  /** The size of the settings and the person's zoom for the profile of the shown tab. */
  fontSize() {
    const base = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-font-terminal-size")) || this.defaultFontSize || 13;
    return Math.min(FONT_SIZES[1], Math.max(FONT_SIZES[0], base + (this.zoomSteps || 0)));
  }

  /** "in", "out" or "reset". Returns the size in pixels. */
  zoom(direction) {
    const before = this.zoomSteps || 0, size = this.fontSize();
    this.zoomSteps = direction === "reset" ? 0 : before + (direction === "in" ? 1 : -1);
    if (direction !== "reset" && this.fontSize() === size) this.zoomSteps = before; // at the limit
    this.setZoom(this.zoomSteps);
    if (this.zoomSteps !== before) this.emit("zoomChanged", { steps: this.zoomSteps });
    return this.fontSize();
  }

  setZoom(steps) {
    this.zoomSteps = steps;
    const size = this.fontSize();
    if (!this.terminal || this.terminal.options.fontSize === size) return;
    this.terminal.options.fontSize = size;
    this.scheduleFit();
  }

  /**
   * xterm's key hook. The terminal owns Ctrl+Shift+C/V while it has the focus: the event ends here, so neither the browser's
   * own paste nor the app's shortcut for the same key (which serves the rest of the window) acts a second time. A held key
   * pastes once. The zoom keys end here too. Every other app shortcut goes on to the app.
   */
  handleTerminalKey(event) {
    const zoom = zoomKey(event);
    if (zoom) {
      event.preventDefault();
      event.stopPropagation();
      this.zoom(zoom);
      return false;
    }
    const clipboardKey = event.type === "keydown" && (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey
      && (event.code === "KeyC" || event.code === "KeyV");
    if (clipboardKey) {
      event.preventDefault();
      event.stopPropagation();
      if (event.code === "KeyC") this.copySelection();
      else if (!event.repeat) this.pasteClipboard();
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
        this.scheduleFit();
      });
      this.terminal.loadAddon(this.webglAddon);
      this.activeRenderer = "webgl";
      this.rendererFallback = null;
      this.scheduleFit(); // its cells have another size: the rows counted before leave a gap at the bottom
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
      scrollbarSliderBackground: dark ? "#ffffff2e" : "#0000002e",
      scrollbarSliderHoverBackground: dark ? "#ffffff57" : "#00000057",
      scrollbarSliderActiveBackground: dark ? "#ffffff7a" : "#0000007a",
      overviewRulerBorder: "#00000000",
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

  editMenuItems() {
    return [
      { id: "copy", label: "Copy", shortcut: "Ctrl+Shift+C", enabled: this.hasSelection(), run: () => this.copySelection() },
      // Refusing the question about several lines is an answer, not a failure.
      { id: "paste", label: "Paste", shortcut: "Ctrl+Shift+V", run: async () => { await this.pasteClipboard(); } },
      { separator: true },
      { id: "selectAll", label: "Select all", run: () => { this.terminal.selectAll(); } }
    ];
  }

  async copySelection() {
    const selection = this.terminal?.getSelection();
    if (!selection) return false;
    try {
      await navigator.clipboard.writeText(selection);
      return true;
    } catch (error) {
      this.log.warn("Clipboard copy failed", error?.name || "error");
      this.tell("Could not copy to clipboard");
      return false;
    }
  }

  async pasteClipboard() {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch (error) {
      this.log.warn("Clipboard paste failed", error?.name || "error");
      this.tell("The clipboard could not be read.");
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
        navigator.clipboard.writeText(request.text).catch(error => {
          this.log.warn("Terminal clipboard copy failed", error?.name || "error");
          this.tell("Could not copy to clipboard");
        });
      }
    });
    return true;
  }

  /** A click on a link: show the whole real address, and open exactly that only after the person confirms it. */
  confirmOpenLink(uri) {
    if (String(uri).length > ADDRESS_MAX) {
      this.showPrompt({ message: this.t("This link is too long to open from the terminal."), cancelLabel: this.t("Close") });
      return;
    }
    const link = webLink(uri);
    if (!link) return;
    this.showPrompt({
      message: this.t("Open this link?"),
      detail: link.href,
      strong: link.host,
      confirmLabel: this.t("Open"),
      onConfirm: () => {
        const opener = this.appClient?.platform?.openExternalUrl;
        if (opener) opener.call(this.appClient.platform, link.href).catch(error => this.log.warn("Terminal link open failed", error?.message || error));
        else window.open(link.href, "_blank", "noopener,noreferrer");
      }
    });
  }

  /** Says in the terminal that something the person asked for did not happen. */
  tell(text) { if (this.terminal && this.container) this.showPrompt({ message: this.t(text), cancelLabel: this.t("Close") }); }

  /**
   * A small in-terminal question bound to the current tab. Confirm runs inside the click, so it has user activation.
   * `strong`: the start and end of the part of an address that stands out; an address always reads left to right.
   * Without a confirmLabel it only tells something.
   */
  showPrompt({ message, detail = "", strong, confirmLabel, cancelLabel = this.t("Cancel"), onConfirm, onCancel }) {
    this.dismissPrompt();
    const wrapper = this.el("div", "ots-prompt");
    const box = this.el("div", "ots-prompt-box");
    box.setAttribute("role", "alertdialog");
    const text = this.el("p", "ots-prompt-message");
    text.textContent = message;
    box.appendChild(text);
    if (detail) {
      const extra = this.el("p", "ots-prompt-detail");
      if (strong) {
        extra.dir = "ltr";
        const host = this.el("strong", "ots-prompt-host");
        host.textContent = detail.slice(...strong);
        extra.append(detail.slice(0, strong[0]), host, detail.slice(strong[1]));
      } else {
        extra.textContent = detail;
      }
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
    actions.append(...confirmLabel ? [cancel, confirm] : [cancel]);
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
        icon: "terminal",
        category: "terminal"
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
