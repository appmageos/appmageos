import { OsAppShellBase, command, contractError, state } from "@appmage/app-sdk";
import { CalculatorModel } from "../CalculatorModel.js";
import { CalculatorShortcutManager } from "../CalculatorShortcutManager.js";
import { decimalSign, plainSum, shownSum } from "../CalculatorNumbers.js";
import { CalculatorWindowSizer, CALCULATOR_MODE_SIZES } from "../CalculatorWindowSize.js";

const EMPTY_INPUT = { type: "object", additionalProperties: false };
const EDIT_INPUT = { type: "object", properties: {
  action: { type: "string", enum: ["digit", "operator", "function", "decimal", "percent", "negate", "backspace"] },
  value: { type: "string", maxLength: 16 }
}, required: ["action"], additionalProperties: false };
const HISTORY_TARGET = { type: "object", properties: {
  index: { type: "integer", minimum: 0, maximum: 29 },
  formula: { type: "string", maxLength: 128 }, result: { type: "string", maxLength: 128 }
}, required: ["index", "formula", "result"], additionalProperties: false };

export class OsCalculatorApp extends OsAppShellBase {
  static styles = `${OsAppShellBase.styles}
    .osa-calc-host {
      display: flex;
      flex-direction: row;
      inline-size: 100%;
      block-size: 100%;
      background: var(--bs-body-bg);
      font-family: var(--app-font-content, system-ui, sans-serif);
      overflow: hidden;
      position: relative;
    }
    .osa-calc-main {
      flex: 1;
      display: flex;
      flex-direction: column;
      padding: 16px;
      gap: 12px;
      min-inline-size: 320px;
    }
    .osa-calc-display-panel {
      position: relative;
      background: color-mix(in srgb, var(--bs-secondary-bg) 45%, transparent);
      border: 1px solid var(--bs-border-color-translucent);
      border-radius: var(--os-radius-md, 12px);
      padding: 16px;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      justify-content: flex-end;
      min-block-size: 110px;
      overflow: hidden;
      box-shadow: inset 0 2px 8px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
    }
    .osa-calc-angle { position: absolute; inset-block-start: 10px; inset-inline-start: 14px; font-size: var(--os-text-xs); color: var(--bs-secondary-color); }
    .osa-calc-formula {
      font-size: var(--os-text-base);
      color: var(--bs-secondary-color);
      min-block-size: 20px;
      white-space: nowrap;
      overflow-x: auto;
      width: 100%;
      text-align: end;
      scrollbar-width: none;
    }
    .osa-calc-formula::-webkit-scrollbar { display: none; }
    .osa-calc-input {
      font-size: calc(var(--os-text-base) * 2.714);
      font-weight: 700;
      color: var(--bs-body-color);
      width: 100%;
      text-align: end;
      overflow-x: auto;
      white-space: nowrap;
      scrollbar-width: none;
      transition: font-size var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .osa-calc-input::-webkit-scrollbar { display: none; }
    
    .osa-calc-keypad-wrapper {
      flex: 1;
      display: flex;
      gap: 12px;
    }
    
    .osa-calc-grid {
      flex: 1;
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
    }
    .osa-calc-btn.wide { grid-column: span 2; }
    .osa-calc-sci-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
      width: 0;
      opacity: 0;
      overflow: hidden;
      transition: width var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1), opacity var(--os-motion-duration-base) var(--os-motion-easing-standard), padding var(--os-motion-duration-base);
    }
    .osa-calc-sci-grid.active {
      width: 180px;
      opacity: 1;
      padding-inline-end: 4px;
    }
    
    .osa-calc-btn {
      border: 1px solid var(--bs-border-color-translucent);
      border-radius: var(--os-radius-md, 10px);
      background: color-mix(in srgb, var(--bs-secondary-bg) 60%, transparent);
      color: var(--bs-body-color);
      font-size: var(--os-text-lg);
      font-weight: 600;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      user-select: none;
      transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast);
      min-block-size: 48px;
    }
    .osa-calc-btn:hover {
      background: color-mix(in srgb, var(--bs-secondary-bg) 85%, transparent);
      box-shadow: 0 4px 10px color-mix(in srgb, var(--os-shadow-color) 15%, transparent);
    }
    .osa-calc-btn:active {
      transform: scale(0.95);
    }
    
    .osa-calc-btn.op {
      background: color-mix(in srgb, var(--bs-primary) 12%, transparent);
      color: var(--bs-primary);
      font-size: calc(var(--os-text-base) * 1.429);
    }
    .osa-calc-btn.op:hover {
      background: color-mix(in srgb, var(--bs-primary) 20%, transparent);
    }
    
    .osa-calc-btn.equals {
      background: var(--bs-primary);
      color: var(--os-on-color);
      grid-column: span 1;
      font-size: calc(var(--os-text-base) * 1.571);
      font-weight: 700;
      box-shadow: 0 4px 14px color-mix(in srgb, var(--bs-primary) 35%, transparent);
    }
    .osa-calc-btn.equals:hover {
      background: color-mix(in srgb, var(--bs-primary) 85%, var(--os-scrim-color));
      box-shadow: 0 6px 18px color-mix(in srgb, var(--bs-primary) 45%, transparent);
    }
    
    .osa-calc-btn.clear {
      color: var(--bs-danger, #dc3545);
      background: color-mix(in srgb, var(--bs-danger, #dc3545) 10%, transparent);
    }
    .osa-calc-btn.clear:hover {
      background: color-mix(in srgb, var(--bs-danger, #dc3545) 18%, transparent);
    }
    
    .osa-calc-btn.sci {
      background: color-mix(in srgb, var(--bs-info, #0dcaf0) 10%, transparent);
      color: var(--bs-info, #0dcaf0);
      font-size: var(--os-text-base);
    }
    .osa-calc-btn.sci:hover {
      background: color-mix(in srgb, var(--bs-info, #0dcaf0) 20%, transparent);
    }
    
    /* History tape */
    .osa-calc-history {
      width: 0;
      opacity: 0;
      border-inline-start: 0;
      background: color-mix(in srgb, var(--bs-secondary-bg) 25%, transparent);
      display: flex;
      flex-direction: column;
      transition: width var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1), opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
      overflow: hidden;
    }
    .osa-calc-history.active {
      width: 240px;
      opacity: 1;
      border-inline-start: 1px solid var(--bs-border-color-translucent);
    }
    .osa-calc-history-header {
      padding: 12px;
      font-size: var(--os-text-sm);
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--bs-secondary-color);
      border-block-end: 1px solid var(--bs-border-color-translucent);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .osa-calc-history-clear-btn {
      background: transparent;
      border: 0;
      color: var(--bs-secondary-color);
      cursor: pointer;
      font-size: var(--os-text-xs);
    }
    .osa-calc-history-actions { display: flex; align-items: center; gap: 4px; }
    .osa-calc-history-close {
      align-items: center; justify-content: center;
      inline-size: 28px; block-size: 28px; padding: 0;
      background: transparent; border: 0; border-radius: var(--ab-radius-md);
      color: var(--bs-secondary-color); font-size: var(--os-text-lg); line-height: 1; cursor: pointer;
    }
    .osa-calc-history-close:hover { background: color-mix(in srgb, var(--bs-secondary-bg) 80%, transparent); color: var(--bs-body-color); }
    .osa-calc-history-clear-btn:hover {
      color: var(--bs-danger);
    }
    .osa-calc-history-clear-btn:disabled,
    .osa-calc-history-clear-btn[aria-disabled="true"] {
      opacity: 0.4;
      cursor: not-allowed;
    }
    .osa-calc-history-list {
      flex: 1;
      overflow-y: auto;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .osa-calc-history-item {
      padding: 8px 10px;
      border-radius: var(--os-radius-sm);
      background: color-mix(in srgb, var(--bs-secondary-bg) 40%, transparent);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      transition: background var(--os-motion-duration-fast);
    }
    .osa-calc-history-item:hover {
      background: color-mix(in srgb, var(--bs-secondary-bg) 80%, transparent);
    }
    .osa-calc-history-item-formula {
      font-size: var(--os-text-2xs);
      color: var(--bs-secondary-color);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 100%;
    }
    .osa-calc-history-item-result {
      font-size: calc(var(--os-text-base) * 1.071);
      font-weight: 700;
      color: var(--bs-primary);
    }
    .osa-calc-history-empty {
      padding: 32px 16px;
      text-align: center;
      font-size: var(--os-text-xs);
      color: var(--bs-secondary-color);
    }

    /* The layout follows the calculator's own space (a container query on the host),
       not the screen, so it is right at every window size and in every mode:
       - standard: one keypad, at most 430 px wide;
       - scientific: the function keys sit beside the keypad, or above it as two rows when narrow;
       - history tape: beside the calculator when there is room, otherwise a full-height drawer
         over it (stretched, never shrunk to its content).
       The thresholds are the host's content box, inside its padding. */
    .osa-calc-host {
      container: osa-calc / size;
      box-sizing: border-box;
      justify-content: center;
      align-items: center;
      padding: clamp(8px, 2.2cqmin, 18px);
    }
    .osa-calc-main {
      flex: 0 1 430px;
      inline-size: min(100%, 430px);
      block-size: min(100%, 650px);
      min-inline-size: 0;
      padding: 0;
      gap: clamp(8px, 1.5cqh, 12px);
    }
    .osa-calc-host:has(.osa-calc-sci-grid.active) .osa-calc-main { flex-basis: 640px; inline-size: min(100%, 640px); }
    .osa-calc-display-panel {
      flex: 0 0 clamp(96px, 19%, 126px);
      min-block-size: 0;
      padding: clamp(12px, 2.2cqmin, 18px);
    }
    .osa-calc-input { font-size: clamp(2rem, 6cqh, 2.75rem); line-height: 1.08; }
    .osa-calc-formula { font-size: clamp(.78rem, 1.7cqh, .9rem); }
    .osa-calc-keypad-wrapper { min-block-size: 0; gap: 8px; }
    .osa-calc-grid { min-inline-size: 0; grid-template-rows: repeat(5, minmax(40px, 1fr)); gap: clamp(6px, 1.2cqmin, 9px); }
    .osa-calc-btn { min-block-size: 0; min-inline-size: 0; border-radius: var(--ab-radius-lg); font-size: clamp(var(--ab-text-md), 2.7cqh, var(--ab-text-lg)); }
    .osa-calc-btn:focus-visible, .osa-calc-history-close:focus-visible { outline: none; box-shadow: var(--ab-focus-ring); }
    .osa-calc-sci-grid { grid-template-rows: repeat(4, minmax(40px, 1fr)); gap: clamp(6px, 1.2cqmin, 9px); }
    .osa-calc-sci-grid.active { width: min(200px, 36%); flex: 0 0 auto; }
    .osa-calc-history.active { flex: 0 0 260px; width: 260px; block-size: min(100%, 650px); align-self: center; margin-inline-start: 12px; border-radius: var(--ab-radius-lg); border: 1px solid var(--bs-border-color-translucent); }
    .osa-calc-history.active { box-shadow: var(--osa-calc-tape-shadow, none); }
    .osa-calc-history-close { display: none; }

    /* Narrow: the function keys fold above the keypad as two rows of six. */
    @container osa-calc (max-width: 519px) {
      .osa-calc-keypad-wrapper { flex-direction: column; }
      .osa-calc-sci-grid { display: none; }
      .osa-calc-sci-grid.active { display: grid; width: auto; flex: 0 0 auto; padding: 0;
        grid-template-columns: repeat(6, minmax(0, 1fr)); grid-template-rows: repeat(2, minmax(36px, 1fr)); }
      .osa-calc-sci-grid.active .osa-calc-btn { font-size: var(--os-text-sm); }
    }
    /* No room for the tape beside the calculator: it opens as a drawer over it. */
    @container osa-calc (max-width: 579px) {
      .osa-calc-history.active { position: absolute; z-index: var(--ab-z-sidebar); inset-block: 8px; inset-inline-end: 8px;
        align-self: stretch; block-size: auto; max-block-size: none; margin: 0;
        width: min(280px, calc(100% - 16px)); --osa-calc-tape-shadow: var(--ab-shadow-xl); background: var(--bs-body-bg); }
      .osa-calc-history-close { display: inline-flex; }
    }
    @container osa-calc (min-width: 580px) and (max-width: 791px) {
      .osa-calc-host:has(.osa-calc-sci-grid.active) .osa-calc-history.active { position: absolute; z-index: var(--ab-z-sidebar); inset-block: 8px; inset-inline-end: 8px;
        align-self: stretch; block-size: auto; max-block-size: none; margin: 0;
        width: 280px; --osa-calc-tape-shadow: var(--ab-shadow-xl); background: var(--bs-body-bg); }
      .osa-calc-host:has(.osa-calc-sci-grid.active) .osa-calc-history-close { display: inline-flex; }
    }
    /* Short windows: a slimmer display and tighter keys, still every key on screen. */
    @container osa-calc (max-height: 479px) {
      .osa-calc-host { padding: 6px; }
      .osa-calc-main { block-size: 100%; gap: 6px; }
      .osa-calc-display-panel { flex-basis: 72px; min-block-size: 0; padding: 8px 12px; }
      .osa-calc-input { font-size: clamp(1.5rem, 9cqh, 2.25rem); }
      .osa-calc-grid { grid-template-rows: repeat(5, minmax(28px, 1fr)); }
      .osa-calc-grid,.osa-calc-sci-grid { gap: 5px; }
      .osa-calc-sci-grid.active { grid-template-rows: repeat(4, minmax(28px, 1fr)); }
      .osa-calc-btn { border-radius: var(--ab-radius-md); }
    }
    @media (prefers-reduced-motion: reduce) { .osa-calc-btn,.osa-calc-history,.osa-calc-sci-grid { transition: none; } }
  `;

  // Kept between openings by the shared app-state mechanism (app-shell/AppViewState.js).
  static rememberedState = ["isScientific", "isHistoryOpen", "history"];

  constructor(config = {}) {
    super({
      appId: "org.appmage.Calculator",
      title: "Calculator",
      tabsEnabled: false,
      documentMode: false,
      titlebar: (app) => app.titlebarSpec(),
      ...config
    });

    this.model = new CalculatorModel({
      currentInput: config?.currentInput ?? "0",
      currentFormula: config?.currentFormula ?? "",
      isScientific: config?.isScientific ?? false,
      isHistoryOpen: config?.isHistoryOpen ?? false
    });

    this.commands = null;
    this.shortcutManager = null;
    this._modelUnsubscribe = null;
    this._agentCommandCleanups = [];

    this.applyStyles("OsCalculatorApp-style", this.constructor.styles);
  }

  /**
   * Scientific Mode and History Tape are title bar toggles. Each sends the state it turns
   * to (the commands take an exact boolean); the View menu keeps the same two entries.
   */
  titlebarSpec() {
    return {
      title: { text: () => "Calculator" },
      trailing: [
        { id: "calculator.scientific.set", kind: "toggle", command: "calculator.scientific.set", param: "enabled", bare: true,
          pressed: () => this.model.isScientific, icon: "calculator", label: "Scientific Mode", priority: 80 },
        { id: "calculator.history.set-visible", kind: "toggle", command: "calculator.history.set-visible", param: "enabled", bare: true,
          pressed: () => this.model.isHistoryOpen, icon: "clock-history", label: "History Tape", priority: 75 }
      ]
    };
  }

  get model() {
    if (!this._model) {
      this._model = new CalculatorModel({
        currentInput: this._currentInput ?? "0",
        currentFormula: this._currentFormula ?? "",
        history: this._history ?? [],
        isScientific: this._isScientific ?? false,
        isHistoryOpen: this._isHistoryOpen ?? false,
        shouldResetOnNextInput: this._shouldResetOnNextInput ?? false
      });
    }
    return this._model;
  }

  set model(val) {
    this._model = val;
  }

  get currentInput() {
    return this.model.currentInput;
  }

  set currentInput(val) {
    this._currentInput = val;
    this.model.currentInput = val;
  }

  get currentFormula() {
    return this.model.currentFormula;
  }

  set currentFormula(val) {
    this._currentFormula = val;
    this.model.currentFormula = val;
  }

  get history() {
    return this.model.history;
  }

  set history(val) {
    this._history = val;
    this.model.history = Array.isArray(val)
      ? val.map(item => this.model.sanitizeHistoryEntry(item)).filter(Boolean).slice(0, 30)
      : [];
  }

  get isScientific() {
    return this.model.isScientific;
  }

  set isScientific(val) {
    this._isScientific = val;
    this.model.isScientific = val;
  }

  get isHistoryOpen() {
    return this.model.isHistoryOpen;
  }

  set isHistoryOpen(val) {
    this._isHistoryOpen = val;
    this.model.isHistoryOpen = val;
  }

  get shouldResetOnNextInput() {
    return this.model.shouldResetOnNextInput;
  }

  set shouldResetOnNextInput(val) {
    this._shouldResetOnNextInput = val;
    this.model.shouldResetOnNextInput = val;
  }

  async initialize() {
    this.createShell();
    this.commands = this.applicationContract;

    this.updateMenuCheckmarks();

    const host = this.el("div", "osa-calc-host");
    this.workspaceHost.appendChild(host);

    // Main UI Screen
    const main = this.el("div", "osa-calc-main");
    host.appendChild(main);

    // Display Panel
    const displayPanel = this.el("div", "osa-calc-display-panel os-number-pad");
    this.formulaEl = this.el("div", "osa-calc-formula", "");
    this.inputEl = this.el("div", "osa-calc-input", "0");
    this.angleEl = this.el("div", "osa-calc-angle", "");
    displayPanel.append(this.angleEl, this.formulaEl, this.inputEl);
    main.appendChild(displayPanel);

    // Keypad Wrapper
    const keypadWrapper = this.el("div", "osa-calc-keypad-wrapper os-number-pad");
    main.appendChild(keypadWrapper);

    // Scientific grid
    this.sciGrid = this.el("div", "osa-calc-sci-grid");
    keypadWrapper.appendChild(this.sciGrid);
    this.renderScientificKeys();

    // Standard Grid
    this.standardGrid = this.el("div", "osa-calc-grid");
    keypadWrapper.appendChild(this.standardGrid);
    this.renderStandardKeys();

    // History Tape Panel
    this.historyPanel = this.el("div", "osa-calc-history");
    host.appendChild(this.historyPanel);
    this.renderHistoryPanel();

    // Sync initial state
    this.syncFromModel();

    // Subscribe to model state changes
    this._modelUnsubscribe = this.model.subscribe((event) => {
      this.syncFromModel();
      if (event?.type === "mode") this.onModeChanged();
    });

    // The window follows the mode until the person sizes it themselves.
    this.windowSizer = new CalculatorWindowSizer({
      request: (width, height) => this.requestWindowSize(width, height),
      current: () => (typeof window === "undefined" ? { width: 0, height: 0 } : { width: window.innerWidth, height: window.innerHeight }),
      initial: CALCULATOR_MODE_SIZES.standard
    });

    // Keyboard shortcuts manager with clean detach on destroy
    this.shortcutManager = new CalculatorShortcutManager(
      this.model,
      this.commands,
      err => this.log.warn("Shortcut execution error:", err),
      { onCopy: () => void this.copyFromPerson(), onPaste: text => void this.pasteFromPerson(text) }
    );
    if (typeof window !== "undefined") {
      this.shortcutManager.attach(window);
    }

    // Deep-linking expression handling
    const initialExpr =
      this.config?.tab ||
      this.config?.expression ||
      this.launchParameter("tab");
    if (initialExpr) {
      setTimeout(() => this.setExpression(initialExpr), 100);
    }

    const socket =
      this.appClient?.socket ||
      (typeof window !== "undefined"
        ? window.appClient?.socket || window.appClient?.rpcClient?.socket
        : null);
    if (socket) {
      socket.on("app:open-tab", data => {
        if (
          data.appId === "org.appmage.Calculator" &&
          (data.tab || data.expression)
        ) {
          this.setExpression(data.tab || data.expression);
        }
      });
    }

    await super.initialize();
    // A window that opens in a remembered mode takes that mode's size once laid out.
    if (this.model.isScientific || this.model.isHistoryOpen) setTimeout(() => this.windowSizer?.fit(this.windowMode), 250);
  }

  /** The mode the window size follows. */
  get windowMode() {
    return { scientific: this.model.isScientific, history: this.model.isHistoryOpen };
  }

  onModeChanged() {
    this.windowSizer?.fit(this.windowMode);
  }

  applyInput = command({ id: "calculator.input", risk: "local-write", returns: "own",
    description: "Perform bounded editing on the calculator display (digit, operator, function, decimal, percent, negate, backspace).",
    inputSchema: EDIT_INPUT,
    verify(_input, result) { return { passed: this.model.currentInput === result?.value, value: this.model.currentInput, formula: this.model.currentFormula }; }
  }, function (input) { return this.model.input(input); });

  evaluateExpression = command({ id: "calculator.evaluate", risk: "read", returns: "own",
    description: "Work out a sum in the Calculator app, shown on its display (opens the app if needed): enter a bounded arithmetic/scientific expression and read its result and history record. 200+10% is 220 and 200×10% is 20. sin, cos and tan use the unit in calculator.state angleUnit (degrees unless changed with calculator.angle.set). Use it whenever the person names the calculator.",
    // "work out 12 times 7 in the calculator" only opened the app.
    // 2026-12-06: "use the calculator to do the square root of 144" and "put 18.5 times 4 into
    // the calculator" opened it or answered from memory.
    intents: ["work it out", "calculate the sum", "add up the numbers", "times", "divided by", "plus", "minus", "to the power of", "percent of",
      "use the calculator to", "put it into the calculator", "type it into the calculator", "on the calculator", "in the calculator", "square root of"],
    inputSchema: { type: "string", maxLength: 128 },
    verify(expression, result) { return { passed: this.model.currentFormula === `${expression} =`
      && this.model.currentInput === result?.value && this.model.currentInput !== "Error",
      formula: this.model.currentFormula, value: this.model.currentInput }; }
  }, function (expression) { return this.model.evaluate(expression); });

  copyDisplay = command({ id: "calculator.copy", risk: "local-write", everyday: true, intents: ["copy the calculation result"], returns: "own",
    description: "Copy the number or sum on the Calculator's display to the clipboard.", inputSchema: EMPTY_INPUT,
    enabled() { return this.model.currentInput !== "Error"; },
    verify(_input, result) { return { passed: result?.copied === true, value: result?.value }; }
  }, async function () { return this.copyValue(); });

  pasteText = command({ id: "calculator.paste", risk: "local-write", intents: ["paste a number into the calculator"], returns: "own",
    description: "Put a number or sum on the Calculator's display without working it out. It carries on after an operator, otherwise it replaces the display; text that is neither is refused.",
    inputSchema: { type: "object", properties: { text: { type: "string", maxLength: 256 } }, required: ["text"], additionalProperties: false },
    verify(_input, result) { return { passed: this.model.currentInput === result?.value, value: this.model.currentInput }; }
  }, function ({ text }) { return this.model.paste(text); });

  setAngleUnit = command({ id: "calculator.angle.set", risk: "local-write", everyday: true, intents: ["use degrees", "use radians", "calculate angles in degrees"], returns: "own",
    description: "Set whether sin, cos and tan take degrees (deg) or radians (rad); kept for the next time.",
    inputSchema: { type: "string", enum: ["deg", "rad"] },
    verify(unit) { return { passed: this.model.angleUnit === unit, unit: this.model.angleUnit }; }
  }, function (unit) { return this.model.setAngleUnit(unit); });

  clearDisplay = command({ id: "calculator.clear", risk: "local-write", returns: "own", everyday: true,
    description: "Reset the current formula and display to zero without deleting history.", inputSchema: EMPTY_INPUT,
    verify() { return { passed: this.model.currentInput === "0" && this.model.currentFormula === "", formula: this.model.currentFormula, value: this.model.currentInput }; }
  }, function () { return this.model.clear(); });

  setScientificMode = command({ id: "calculator.scientific.set", intents: ["scientific calculator", "sine and cosine buttons", "basic calculator"], risk: "local-write", everyday: true, returns: "own",
    description: "Show or hide the scientific keys (sine, cosine, roots, logarithm): true or false.", inputSchema: { type: "boolean" },
    verify(enabled) { return { passed: this.model.isScientific === enabled, enabled: this.model.isScientific }; }
  }, function (enabled) { return this.model.setScientific(enabled); });

  setHistoryVisible = command({ id: "calculator.history.set-visible", risk: "local-write", everyday: true, returns: "own",
    description: "Set history tape visibility to an exact boolean state.", inputSchema: { type: "boolean" },
    verify(enabled) { return { passed: this.model.isHistoryOpen === enabled, enabled: this.model.isHistoryOpen }; }
  }, function (enabled) { return this.model.setHistoryVisible(enabled); });

  listHistoryCommand = command({ id: "calculator.history.list", risk: "read",
    description: "Inspect at most 30 current local history entries with formula/result evidence.", inputSchema: EMPTY_INPUT,
    verify(_input, result) { return { passed: JSON.stringify(this.model.listHistory().entries) === JSON.stringify(result?.entries), count: this.model.history.length }; }
  }, function () { return this.model.listHistory(); });

  selectHistoryEntry = command({ id: "calculator.history.select", risk: "local-write", everyday: true,
    description: "Select an exact current history entry by index plus unchanged formula/result, not index alone.", inputSchema: HISTORY_TARGET,
    enabled() { return this.model.history.length > 0; },
    verify(_input, result) { return { passed: this.model.currentFormula === result?.formula && this.model.currentInput === result?.value,
      formula: this.model.currentFormula, value: this.model.currentInput }; }
  }, function (target) { return this.model.selectHistory(target); });

  clearHistoryCommand = command({ id: "calculator.history.clear", risk: "destructive",
    description: "Delete the local history tape after explicit scope confirmation and verify it is empty.", inputSchema: EMPTY_INPUT,
    enabled() { return this.model.history.length > 0; },
    verify() { return { passed: this.model.history.length === 0, count: this.model.history.length }; }
  }, function () { return this.model.clearHistory(); });

  readCalculatorState = state({ id: "calculator.state", private: { none: "the sum on the display and the mode, numbers the person or the Assistant typed" }, returns: "own",
    description: "Read current calculator display, formula, and mode state",
    subscribe(notify) { return this.model.subscribe(notify); }
  }, function () { return { formula: this.model.currentFormula, value: this.model.currentInput,
    isScientific: this.model.isScientific, isHistoryOpen: this.model.isHistoryOpen, angleUnit: this.model.angleUnit,
    historyCount: this.model.history.length, hasError: this.model.currentInput === "Error" }; });

  readHistoryState = state({ id: "calculator.history",
    description: "Read current calculator history entries",
    subscribe(notify) { return this.model.subscribe(notify); }
  }, function () { return this.model.listHistory(); });

  renderStandardKeys() {
    if (this.standardGrid) this.releaseCommandBindings?.(this.standardGrid);
    this.standardGrid.innerHTML = "";

    const keys = [
      {
        label: "AC",
        class: "clear",
        buttonConfig: { commandId: "calculator.clear" }
      },
      {
        label: "⌫",
        class: "op",
        buttonConfig: { commandId: "calculator.input", input: { action: "backspace" } }
      },
      {
        label: "±",
        class: "op",
        buttonConfig: { commandId: "calculator.input", input: { action: "negate" } }
      },
      {
        label: "÷",
        class: "op",
        buttonConfig: { commandId: "calculator.input", input: { action: "operator", value: "÷" } }
      },

      { label: "7", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "7" } } },
      { label: "8", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "8" } } },
      { label: "9", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "9" } } },
      {
        label: "×",
        class: "op",
        buttonConfig: { commandId: "calculator.input", input: { action: "operator", value: "×" } }
      },

      { label: "4", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "4" } } },
      { label: "5", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "5" } } },
      { label: "6", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "6" } } },
      {
        label: "-",
        class: "op",
        buttonConfig: { commandId: "calculator.input", input: { action: "operator", value: "-" } }
      },

      { label: "1", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "1" } } },
      { label: "2", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "2" } } },
      { label: "3", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "3" } } },
      {
        label: "+",
        class: "op",
        buttonConfig: { commandId: "calculator.input", input: { action: "operator", value: "+" } }
      },

      // Scientific Mode is the title bar's toggle.
      { label: "%", class: "op", buttonConfig: { commandId: "calculator.input", input: { action: "percent" } } },
      { label: "0", class: "", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "0" } } },
      { label: decimalSign(), class: "", buttonConfig: { commandId: "calculator.input", input: { action: "decimal" } } },
      {
        label: "=",
        class: "equals",
        buttonConfig: {
          commandId: "calculator.evaluate",
          input: () => this.model.currentInput
        }
      }
    ];

    for (const k of keys) {
      const className = k.class ? `osa-calc-btn ${k.class}` : "osa-calc-btn";
      const btn = this.button(className, this.escapeHtml(k.label), k.buttonConfig);
      this.standardGrid.appendChild(btn);
    }
  }

  renderScientificKeys() {
    if (this.sciGrid) this.releaseCommandBindings?.(this.sciGrid);
    this.sciGrid.innerHTML = "";

    const keys = [
      { label: "sin", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "function", value: "sin(" } } },
      { label: "cos", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "function", value: "cos(" } } },
      { label: "tan", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "function", value: "tan(" } } },

      { label: "log", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "function", value: "log(" } } },
      { label: "ln", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "function", value: "ln(" } } },
      { label: "√", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "function", value: "√(" } } },

      { label: "π", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "π" } } },
      { label: "e", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "e" } } },
      { label: "^", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "operator", value: "^" } } },

      { label: "(", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: "(" } } },
      // The key names the unit in use and changes to the other one.
      { label: this.angleName(), class: "sci angle", buttonConfig: { commandId: "calculator.angle.set", input: () => (this.model.angleUnit === "deg" ? "rad" : "deg") } },
      { label: ")", class: "sci", buttonConfig: { commandId: "calculator.input", input: { action: "digit", value: ")" } } }
    ];

    for (const k of keys) {
      const className = k.class ? `osa-calc-btn ${k.class}` : "osa-calc-btn";
      const btn = this.button(className, this.escapeHtml(k.label), k.buttonConfig);
      if (k.class.includes("angle")) {
        this.angleBtn = btn;
        this.updateAngle();
      }
      this.sciGrid.appendChild(btn);
    }
  }

  angleName() { return this.model.angleUnit === "deg" ? this.t("Deg") : this.t("Rad"); }

  /** The key and, whenever it matters for the answer, the display say which unit angles are in. */
  updateAngle() {
    const degrees = this.model.angleUnit === "deg";
    const words = degrees ? this.t("Angles are in degrees. Press to use radians.") : this.t("Angles are in radians. Press to use degrees.");
    if (this.angleBtn) {
      this.angleBtn.textContent = this.angleName();
      this.angleBtn.title = words;
      this.angleBtn.setAttribute?.("aria-label", words);
    }
    if (this.angleEl) {
      this.angleEl.textContent = this.angleName();
      this.angleEl.title = degrees ? this.t("Angles in Degrees") : this.t("Angles in Radians");
      this.angleEl.hidden = !this.model.anglesMatter;
    }
  }

  async copyValue() {
    const value = this.model.currentInput;
    if (value === "Error") throw contractError("CONTROL_NOT_ACTIONABLE", "There is no result to copy");
    try { await navigator.clipboard.writeText(value); }
    catch {
      const done = await this.rpc("ClipboardRpc.write", { text: value }).catch(() => null);
      if (done?.ok !== true) throw contractError("CLIPBOARD_FAILED", "The clipboard did not take it");
    }
    return { copied: true, value };
  }

  say(text, type = "info") {
    const notifier = this.appClient?.notifier;
    if (notifier?.toast) notifier.toast(text, { type, title: this.t("Calculator") });
  }

  async copyFromPerson() {
    if (this.model.currentInput === "Error") return this.say(this.t("There is no result to copy."), "warning");
    try { await this.commands.execute("calculator.copy", {}); this.say(this.t("Copied")); }
    catch (error) {
      this.log.warn("The result was not copied", { code: error?.code });
      this.say(this.t("The result could not be copied."), "warning");
    }
  }

  /** `text` comes with the paste event; the menu has none and asks the clipboard. */
  async pasteFromPerson(text = null) {
    let pasted = text;
    if (pasted === null) {
      try { pasted = await navigator.clipboard.readText(); }
      catch (error) {
        this.log.warn("The clipboard was not read", { error: error?.name });
        return this.say(this.t("Press Ctrl+V to paste."));
      }
    }
    try { await this.commands.execute("calculator.paste", { text: plainSum(String(pasted)).slice(0, 256) }); }
    catch (error) {
      this.log.warn("The clipboard text was not taken", { code: error?.code });
      this.say(this.t("The clipboard doesn't hold a number or a sum."), "warning");
    }
  }

  renderHistoryPanel() {
    if (this.historyPanel) this.releaseCommandBindings?.(this.historyPanel);
    this.historyPanel.innerHTML = "";

    const header = this.el("div", "osa-calc-history-header", this.t("History"));
    const clearBtn = this.button(
      "osa-calc-history-clear-btn",
      this.t("Clear"),
      { commandId: "calculator.history.clear" }
    );
    // When the tape opens as a drawer over the calculator, it needs its own way out.
    const closeBtn = this.button("osa-calc-history-close", "×", { commandId: "calculator.history.set-visible", input: false });
    closeBtn.setAttribute("aria-label", this.t("Close history"));
    closeBtn.title = this.t("Close history");
    const actions = this.el("div", "osa-calc-history-actions");
    actions.append(clearBtn, closeBtn);
    header.appendChild(actions);
    this.historyPanel.appendChild(header);

    this.historyListEl = this.el("div", "osa-calc-history-list");
    this.historyPanel.appendChild(this.historyListEl);
    this.updateHistoryList();
  }

  updateHistoryList() {
    if (!this.historyListEl) return;
    this.releaseCommandBindings(this.historyListEl);
    this.historyListEl.innerHTML = "";

    if (this.model.history.length === 0) {
      this.historyListEl.appendChild(
        this.el("div", "osa-calc-history-empty", this.t("No recent calculations"))
      );
      return;
    }

    this.model.history.forEach((item, index) => {
      const el = this.el("div", "osa-calc-history-item");
      const formula = this.el("span", "osa-calc-history-item-formula os-number-pad", shownSum(item.formula));
      const result = this.el("span", "osa-calc-history-item-result os-number-pad", shownSum(item.result));
      el.append(formula, result);

      this.bindCommand(el, {
        commandId: "calculator.history.select",
        input: () => ({ index, formula: item.formula, result: item.result })
      });

      this.historyListEl.appendChild(el);
    });
  }

  syncFromModel() {
    this.updateDisplay();
    this.updateAngle();
    if (this.sciGrid) {
      if (this.model.isScientific) {
        this.sciGrid.classList.add("active");
      } else {
        this.sciGrid.classList.remove("active");
      }
    }
    if (this.historyPanel) {
      if (this.model.isHistoryOpen) {
        this.historyPanel.classList.add("active");
      } else {
        this.historyPanel.classList.remove("active");
      }
    }
    this.updateHistoryList();
    this.updateMenuCheckmarks();
  }

  updateDisplay() {
    if (this.formulaEl) this.formulaEl.textContent = shownSum(this.model.currentFormula);
    if (this.inputEl) {
      const shown = shownSum(this.model.currentInput);
      this.inputEl.textContent = shown;
      if (shown.length > 12) {
        this.inputEl.style.fontSize = "calc(var(--os-text-base) * 1.857)";
      } else if (shown.length > 8) {
        this.inputEl.style.fontSize = "calc(var(--os-text-base) * 2.286)";
      } else {
        this.inputEl.style.fontSize = "calc(var(--os-text-base) * 2.714)";
      }
    }
  }

  updateMenuCheckmarks() {
    this.setMenuModel([
      { label: this.t("Copy"), icon: "copy", hint: "Ctrl+C", action: () => void this.copyFromPerson() },
      { label: this.t("Paste"), icon: "clipboard", hint: "Ctrl+V", action: () => void this.pasteFromPerson() },
      { type: "separator" },
      {
        label: "View",
        type: "submenu",
        children: [
          {
            id: "calculator.scientific.set",
            commandId: "calculator.scientific.set",
            label: "Scientific Mode",
            type: "checkbox",
            checked: () => this.model.isScientific,
            commandInput: () => !this.model.isScientific
          },
          {
            id: "calculator.history.set-visible",
            commandId: "calculator.history.set-visible",
            label: "History Tape",
            type: "checkbox",
            checked: () => this.model.isHistoryOpen,
            commandInput: () => !this.model.isHistoryOpen
          },
          {
            id: "calculator.angle.set",
            commandId: "calculator.angle.set",
            label: this.t("Angles in Degrees"),
            type: "checkbox",
            checked: () => this.model.angleUnit === "deg",
            commandInput: () => (this.model.angleUnit === "deg" ? "rad" : "deg")
          }
        ]
      },
      { type: "separator" },
      {
        labelKey: "Close",
        icon: "x-lg",
        hint: "Alt+F4",
        action: () => window.AppMageWindow?.control("close")
      }
    ]);
  }

  selectHistoryItem(index) {
    return this.model.selectHistory(index);
  }

  clear() {
    return this.model.clear();
  }

  backspace() {
    return this.model.backspace();
  }

  negate() {
    return this.model.negate();
  }

  appendDigit(digit) {
    return this.model.appendDigit(digit);
  }

  appendDecimal() {
    return this.model.appendDecimal();
  }

  appendOperator(op) {
    return this.model.appendOperator(op);
  }

  appendFunction(func) {
    return this.model.appendFunction(func);
  }

  calculate() {
    return this.model.calculate();
  }

  safeEvaluate(expr) {
    return this.model.safeEvaluate(expr);
  }

  toggleScientific() {
    return this.model.toggleScientific();
  }

  toggleHistory() {
    return this.model.toggleHistory();
  }

  loadHistory() {
    return this.model.loadHistory();
  }

  saveHistory() {
    return this.model.saveHistory();
  }

  addHistoryItem(formula, result) {
    return this.model.addHistoryItem(formula, result);
  }

  clearHistory() {
    return this.model.clearHistory();
  }

  setExpression(expr) {
    if (!expr) return;
    this.model.currentInput = String(expr);
    this.model.currentFormula = "";
    this.model.shouldResetOnNextInput = true;
    this.syncFromModel();
    if (/[+\-*/÷×^]/.test(expr)) {
      this.model.calculate();
    }
  }

  setupKeyboardListeners() {
    if (this.shortcutManager) {
      this.shortcutManager.attach(typeof window !== "undefined" ? window : null);
    }
  }

  async render() {
    return this.container;
  }

  destroy() {
    if (this.shortcutManager) {
      this.shortcutManager.detach();
      this.shortcutManager = null;
    }
    if (this._modelUnsubscribe) {
      this._modelUnsubscribe();
      this._modelUnsubscribe = null;
    }
    if (this.commands) {
      this.commands.destroy();
    }
    super.destroy();
  }
}
