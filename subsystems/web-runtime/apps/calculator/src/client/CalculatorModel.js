/**
 * Calculator arithmetic, display state and history model.
 * Decoupled from DOM rendering and shared between human UI and agent contract.
 */
export class CalculatorModel {
  constructor(initial = {}) {
    this.currentInput = initial.currentInput ?? "0";
    this.currentFormula = initial.currentFormula ?? "";
    this.history = [];
    this.isScientific = Boolean(initial.isScientific);
    this.isHistoryOpen = Boolean(initial.isHistoryOpen);
    this.shouldResetOnNextInput = Boolean(initial.shouldResetOnNextInput);
    this.listeners = new Set();
    this.storageKey = "appmage.calculator.history";

    if (Array.isArray(initial.history)) {
      this.history = initial.history
        .map(item => this.sanitizeHistoryEntry(item))
        .filter(Boolean)
        .slice(0, 30);
    } else if (initial.loadHistory !== false) {
      this.loadHistory();
    }
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(eventType) {
    for (const listener of this.listeners) {
      try {
        listener({
          type: eventType,
          input: this.currentInput,
          formula: this.currentFormula,
          isScientific: this.isScientific,
          isHistoryOpen: this.isHistoryOpen,
          historyCount: this.history.length
        });
      } catch {
        // Observer failure must not corrupt domain state
      }
    }
  }

  safeEvaluate(expr) {
    if (typeof expr !== "string" || !expr.trim()) {
      throw Object.assign(new Error("Invalid expression"), { code: "INVALID_EXPRESSION" });
    }

    let sanitized = expr
      .replace(/×/g, "*")
      .replace(/÷/g, "/")
      .replace(/π/g, "Math.PI")
      .replace(/e/g, "Math.E")
      .replace(/sin\(/g, "Math.sin(")
      .replace(/cos\(/g, "Math.cos(")
      .replace(/tan\(/g, "Math.tan(")
      .replace(/log\(/g, "Math.log10(")
      .replace(/ln\(/g, "Math.log(")
      .replace(/√\(/g, "Math.sqrt(")
      .replace(/\^/g, "**");

    // Balance unclosed open parentheses if needed
    const openParens = (sanitized.match(/\(/g) || []).length;
    const closeParens = (sanitized.match(/\)/g) || []).length;
    if (openParens > closeParens) {
      sanitized += ")".repeat(openParens - closeParens);
    }

    // Safety validation against dangerous identifiers
    const validation = sanitized
      .replace(/Math\.[a-z0-9A-Z_]+/g, "")
      .replace(/[0-9+\-*/().\s]/g, "")
      .trim();

    if (validation.length > 0) {
      throw Object.assign(new Error("Invalid expression"), { code: "INVALID_EXPRESSION" });
    }

    let result;
    try {
      result = new Function(`return (${sanitized})`)();
    } catch {
      throw Object.assign(new Error("Evaluation failed"), { code: "EVALUATION_FAILED" });
    }

    if (typeof result !== "number" || Number.isNaN(result) || !Number.isFinite(result)) {
      throw Object.assign(new Error("Invalid result"), { code: "EVALUATION_FAILED" });
    }

    return result;
  }

  formatResult(resultValue) {
    let resultString = String(resultValue);
    if (resultString.includes(".") && resultString.length > 12) {
      resultString = parseFloat(resultValue.toFixed(8)).toString();
    }
    return resultString;
  }

  evaluate(expr) {
    if (
      typeof expr !== "string" ||
      expr.length < 1 ||
      expr.length > 128 ||
      !/^[0-9+\-×÷/*^().\sπe√sincotalg]+$/u.test(expr)
    ) {
      this.currentInput = "Error";
      this.shouldResetOnNextInput = true;
      this.notify("calculation");
      throw Object.assign(new Error("Calculator expression is invalid or too long"), {
        code: "INVALID_EXPRESSION"
      });
    }

    try {
      const resultValue = this.safeEvaluate(expr);
      const resultString = this.formatResult(resultValue);

      this.currentFormula = `${expr} =`;
      this.currentInput = resultString;
      this.shouldResetOnNextInput = true;
      this.addHistoryItem(expr, resultString);
      this.notify("calculation");

      return { formula: this.currentFormula, value: this.currentInput };
    } catch (err) {
      this.currentInput = "Error";
      this.shouldResetOnNextInput = true;
      this.notify("calculation");
      const code = err?.code === "INVALID_EXPRESSION" ? "INVALID_EXPRESSION" : "EVALUATION_FAILED";
      throw Object.assign(new Error(err?.message || "Evaluation failed"), { code });
    }
  }

  calculate() {
    if (this.currentInput === "0" && !this.currentFormula) {
      return { formula: "", value: "0" };
    }
    try {
      return this.evaluate(this.currentInput);
    } catch {
      return { formula: this.currentFormula, value: "Error" };
    }
  }

  input(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw Object.assign(new Error("Calculator input payload must be an object"), {
        code: "INVALID_COMMAND_INPUT"
      });
    }

    const { action, value } = payload;
    switch (action) {
      case "digit": {
        const validDigits = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "π", "e", "(", ")"];
        if (typeof value !== "string" || !validDigits.includes(value)) {
          throw Object.assign(new Error(`Invalid digit value: ${value}`), {
            code: "INVALID_COMMAND_INPUT"
          });
        }
        return this.appendDigit(value);
      }

      case "operator": {
        const validOperators = ["+", "-", "×", "÷", "*", "/", "^"];
        if (typeof value !== "string" || !validOperators.includes(value)) {
          throw Object.assign(new Error(`Invalid operator value: ${value}`), {
            code: "INVALID_COMMAND_INPUT"
          });
        }
        return this.appendOperator(value);
      }

      case "function": {
        const validFunctions = ["sin(", "cos(", "tan(", "log(", "ln(", "√(", "sin", "cos", "tan", "log", "ln", "√"];
        if (typeof value !== "string" || !validFunctions.includes(value)) {
          throw Object.assign(new Error(`Invalid function value: ${value}`), {
            code: "INVALID_COMMAND_INPUT"
          });
        }
        const normalized = value.endsWith("(") ? value : `${value}(`;
        return this.appendFunction(normalized);
      }

      case "decimal":
        return this.appendDecimal();

      case "negate":
        return this.negate();

      case "backspace":
        return this.backspace();

      default:
        throw Object.assign(new Error(`Invalid input action: ${action}`), {
          code: "INVALID_COMMAND_INPUT"
        });
    }
  }

  clear() {
    this.currentInput = "0";
    this.currentFormula = "";
    this.shouldResetOnNextInput = false;
    this.notify("clear");
    return { formula: this.currentFormula, value: this.currentInput };
  }

  backspace() {
    if (this.shouldResetOnNextInput || this.currentInput === "Error") {
      return this.clear();
    }
    if (this.currentInput.length > 1) {
      this.currentInput = this.currentInput.slice(0, -1);
    } else {
      this.currentInput = "0";
    }
    this.notify("input");
    return { formula: this.currentFormula, value: this.currentInput };
  }

  negate() {
    if (this.currentInput === "0" || this.currentInput === "Error") {
      return { formula: this.currentFormula, value: this.currentInput };
    }
    if (this.currentInput.startsWith("-")) {
      this.currentInput = this.currentInput.slice(1);
    } else {
      this.currentInput = "-" + this.currentInput;
    }
    this.notify("input");
    return { formula: this.currentFormula, value: this.currentInput };
  }

  appendDigit(digit) {
    const valid = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "π", "e", "(", ")"];
    const str = String(digit);
    if (!valid.includes(str)) {
      throw Object.assign(new Error(`Invalid digit value: ${digit}`), {
        code: "INVALID_COMMAND_INPUT"
      });
    }

    if (
      this.currentInput === "0" ||
      this.shouldResetOnNextInput ||
      this.currentInput === "Error"
    ) {
      this.currentInput = str;
      this.shouldResetOnNextInput = false;
    } else {
      this.currentInput += str;
    }
    this.notify("input");
    return { formula: this.currentFormula, value: this.currentInput };
  }

  appendDecimal() {
    if (this.shouldResetOnNextInput || this.currentInput === "Error") {
      this.currentInput = "0.";
      this.shouldResetOnNextInput = false;
      this.notify("input");
      return { formula: this.currentFormula, value: this.currentInput };
    }
    const lastToken = this.currentInput.split(/[\+\-×÷/*\^]/).pop();
    if (lastToken && !lastToken.includes(".")) {
      this.currentInput += ".";
      this.notify("input");
    }
    return { formula: this.currentFormula, value: this.currentInput };
  }

  appendOperator(op) {
    const valid = ["+", "-", "×", "÷", "*", "/", "^"];
    const str = String(op);
    if (!valid.includes(str)) {
      throw Object.assign(new Error(`Invalid operator value: ${op}`), {
        code: "INVALID_COMMAND_INPUT"
      });
    }
    const normalized = str === "*" ? "×" : str === "/" ? "÷" : str;

    if (this.currentInput === "Error") {
      this.currentInput = "0";
    }
    if (this.shouldResetOnNextInput) {
      this.shouldResetOnNextInput = false;
    }
    const lastChar = this.currentInput.slice(-1);
    const isOperator = ["+", "-", "×", "÷", "*", "/", "^"].includes(lastChar);
    if (isOperator) {
      this.currentInput = this.currentInput.slice(0, -1) + normalized;
    } else {
      this.currentInput += normalized;
    }
    this.notify("input");
    return { formula: this.currentFormula, value: this.currentInput };
  }

  appendFunction(func) {
    const valid = ["sin(", "cos(", "tan(", "log(", "ln(", "√("];
    const str = String(func);
    if (!valid.includes(str)) {
      throw Object.assign(new Error(`Invalid function value: ${func}`), {
        code: "INVALID_COMMAND_INPUT"
      });
    }

    if (
      this.currentInput === "0" ||
      this.shouldResetOnNextInput ||
      this.currentInput === "Error"
    ) {
      this.currentInput = str;
      this.shouldResetOnNextInput = false;
    } else {
      const lastChar = this.currentInput.slice(-1);
      if (/[0-9eπ)]/.test(lastChar)) {
        this.currentInput += "×" + str;
      } else {
        this.currentInput += str;
      }
    }
    this.notify("input");
    return { formula: this.currentFormula, value: this.currentInput };
  }

  setScientific(enabled) {
    if (typeof enabled !== "boolean") {
      throw Object.assign(new Error("Calculator mode requires a boolean"), {
        code: "INVALID_VALUE"
      });
    }
    this.isScientific = enabled;
    this.notify("mode");
    return { enabled: this.isScientific };
  }

  toggleScientific() {
    return this.setScientific(!this.isScientific);
  }

  setHistoryVisible(enabled) {
    if (typeof enabled !== "boolean") {
      throw Object.assign(new Error("Calculator mode requires a boolean"), {
        code: "INVALID_VALUE"
      });
    }
    this.isHistoryOpen = enabled;
    this.notify("mode");
    return { enabled: this.isHistoryOpen };
  }

  toggleHistory() {
    return this.setHistoryVisible(!this.isHistoryOpen);
  }

  sanitizeHistoryEntry(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const formula = typeof item.formula === "string" ? item.formula.slice(0, 128) : "";
    const result = typeof item.result === "string" ? item.result.slice(0, 128) : "";
    if (!formula && !result) return null;
    return { formula, result };
  }

  listHistory() {
    const entries = [];
    for (let index = 0; index < this.history.length && index < 30; index++) {
      const item = this.sanitizeHistoryEntry(this.history[index]);
      if (item) {
        entries.push({ index, formula: item.formula, result: item.result });
      }
    }
    return { entries };
  }

  selectHistory(target) {
    if (typeof target === "number") {
      const item = this.history[target];
      if (!item) {
        throw Object.assign(new Error("Calculator history target is invalid"), {
          code: "INVALID_HISTORY_TARGET"
        });
      }
      this.currentInput = item.result;
      this.currentFormula = item.formula;
      this.shouldResetOnNextInput = true;
      this.notify("history-select");
      return { formula: item.formula, value: item.result };
    }

    if (
      !target ||
      !Number.isInteger(target.index) ||
      target.index < 0 ||
      target.index >= 30 ||
      typeof target.formula !== "string" ||
      typeof target.result !== "string"
    ) {
      throw Object.assign(new Error("Calculator history target is invalid"), {
        code: "INVALID_HISTORY_TARGET"
      });
    }

    const item = this.history[target.index];
    if (!item || item.formula !== target.formula || item.result !== target.result) {
      throw Object.assign(
        new Error("Calculator history entry changed before selection"),
        { code: "STALE_TARGET" }
      );
    }

    this.currentInput = item.result;
    this.currentFormula = item.formula;
    this.shouldResetOnNextInput = true;
    this.notify("history-select");
    return { formula: item.formula, value: item.result };
  }

  clearHistory() {
    this.history = [];
    this.saveHistory();
    this.notify("history-clear");
    return { count: 0 };
  }

  addHistoryItem(formula, result) {
    const entry = this.sanitizeHistoryEntry({
      formula: String(formula ?? ""),
      result: String(result ?? "")
    });
    if (!entry) return;
    this.history.unshift(entry);
    if (this.history.length > 30) this.history.length = 30;
    this.saveHistory();
    this.notify("history-update");
  }

  loadHistory() {
    try {
      if (typeof globalThis.localStorage !== "undefined") {
        const raw = globalThis.localStorage.getItem(this.storageKey);
        if (raw && typeof raw === "string" && raw.length <= 32768) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            const valid = [];
            for (const item of parsed) {
              const sanitized = this.sanitizeHistoryEntry(item);
              if (sanitized) {
                valid.push(sanitized);
                if (valid.length >= 30) break;
              }
            }
            this.history = valid;
            return;
          }
        }
      }
    } catch {
      // In restricted environments or malformed JSON, reset to safe empty history
    }
    this.history = [];
  }

  saveHistory() {
    try {
      if (typeof globalThis.localStorage !== "undefined") {
        globalThis.localStorage.setItem(this.storageKey, JSON.stringify(this.history));
      }
    } catch {
      // Ignore quota or security errors in restricted environments
    }
  }
}
