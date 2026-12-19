/** Calculator-specific input mapping; execution stays in the shared contract. */
export class CalculatorShortcutManager {
  constructor(model, commands, onError) {
    this.model = model;
    this.commands = commands;
    this.onError = typeof onError === "function" ? onError : () => {};
    this.target = null;
    this._onKeyDown = this._onKeyDown.bind(this);
  }

  attach(target = (typeof window !== "undefined" ? window : null)) {
    if (!target?.addEventListener) return;
    this.detach();
    this.target = target;
    this.target.addEventListener("keydown", this._onKeyDown);
  }

  detach() {
    if (this.target?.removeEventListener) {
      this.target.removeEventListener("keydown", this._onKeyDown);
      this.target = null;
    }
  }

  _onKeyDown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }

    const tag = e.target?.tagName?.toLowerCase();
    if (tag === "input" || tag === "textarea" || e.target?.isContentEditable) {
      return;
    }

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
    } else if (key === ".") {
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
