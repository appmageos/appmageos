import { textFieldOf } from "@appmage/app-sdk/component";
import { decimalSign } from "./CalculatorNumbers.js";

/** Calculator-specific input mapping; execution stays in the shared contract. */
export class CalculatorShortcutManager {
  constructor(model, commands, onError, { onCopy = null, onPaste = null } = {}) {
    this.onCopy = onCopy;
    this.onPaste = onPaste;
    this.model = model;
    this.commands = commands;
    this.onError = typeof onError === "function" ? onError : () => {};
    this.target = null;
    this._onKeyDown = this._onKeyDown.bind(this);
    // The page's own copy and paste events: Ctrl+C / Ctrl+V and the keyboard's Copy and Paste keys all end here.
    this._onCopyEvent = (e) => {
      if (textFieldOf(e) || String(globalThis.getSelection?.() ?? "")) return;
      e.preventDefault();
      this.onCopy?.();
    };
    this._onPasteEvent = (e) => {
      if (textFieldOf(e)) return;
      e.preventDefault();
      this.onPaste?.(e.clipboardData?.getData("text/plain") ?? "");
    };
  }

  attach(target = (typeof window !== "undefined" ? window : null)) {
    if (!target?.addEventListener) return;
    this.detach();
    this.target = target;
    this.target.addEventListener("keydown", this._onKeyDown);
    this.target.addEventListener("copy", this._onCopyEvent);
    this.target.addEventListener("paste", this._onPasteEvent);
  }

  detach() {
    if (this.target?.removeEventListener) {
      this.target.removeEventListener("keydown", this._onKeyDown);
      this.target.removeEventListener("copy", this._onCopyEvent);
      this.target.removeEventListener("paste", this._onPasteEvent);
      this.target = null;
    }
  }

  _onKeyDown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }

    if (textFieldOf(e)) return;

    const key = e.key;

    const executeInput = (action, value) => {
      e.preventDefault();
      const payload = { action, ...(value !== undefined ? { value } : {}) };
      if (this.commands?.execute) {
        this.commands.execute("calculator.input", payload).catch(this.onError);
      } else if (this.model?.input) {
        this.model.input(payload);
      }
    };

    if (/^[0-9]$/.test(key)) {
      executeInput("digit", key);
    } else if (key === "." || (key === "," && decimalSign() === ",")) {   // elsewhere a comma groups thousands: 1,000 is not 1.000
      executeInput("decimal");
    } else if (key === "+") {
      executeInput("operator", "+");
    } else if (key === "-") {
      executeInput("operator", "-");
    } else if (key === "*") {
      executeInput("operator", "×");
    } else if (key === "/") {
      executeInput("operator", "÷");
    } else if (key === "^") {
      executeInput("operator", "^");
    } else if (key === "%") {
      executeInput("percent");
    } else if (key === "(") {
      executeInput("digit", "(");
    } else if (key === ")") {
      executeInput("digit", ")");
    } else if (key === "Enter" || key === "=") {
      e.preventDefault();
      if (this.commands?.execute) {
        this.commands.execute("calculator.evaluate", this.model.currentInput).catch(this.onError);
      } else if (this.model?.calculate) {
        this.model.calculate();
      }
    } else if (key === "Backspace") {
      executeInput("backspace");
    } else if (key === "Escape" || key === "c" || key === "C") {
      e.preventDefault();
      if (this.commands?.execute) {
        this.commands.execute("calculator.clear", {}).catch(this.onError);
      } else if (this.model?.clear) {
        this.model.clear();
      }
    }
  }
}
