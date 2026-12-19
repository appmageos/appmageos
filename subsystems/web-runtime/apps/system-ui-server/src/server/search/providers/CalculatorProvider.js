import { OmniSearchProvider } from "../OmniSearchProvider.js";

/**
 * CalculatorProvider: Evaluates pure mathematical expressions.
 */
export class CalculatorProvider extends OmniSearchProvider {
  static id = "calculator";
  static label = "Calculator";
  static icon = "bi bi-calculator";
  static priority = 10;
  static defaultEnabled = true;

  async search(query) {
    const trimmed = query.trim();
    if (!trimmed || trimmed.length < 2) return [];

    // Ensure query contains mathematical operators or functions
    if (!/^[\d\s+\-*/^%().,eE]+$/.test(trimmed) && !/^(sqrt|sin|cos|tan|log|abs|pow|pi|e)\b/i.test(trimmed)) {
      return [];
    }

    // Sanitize for safe math evaluation
    const safeExpr = trimmed
      .replace(/×/g, "*")
      .replace(/÷/g, "/")
      .replace(/\^/g, "**")
      .replace(/pi/gi, "Math.PI")
      .replace(/e\b/gi, "Math.E")
      .replace(/sqrt\(/gi, "Math.sqrt(")
      .replace(/sin\(/gi, "Math.sin(")
      .replace(/cos\(/gi, "Math.cos(")
      .replace(/tan\(/gi, "Math.tan(")
      .replace(/log\(/gi, "Math.log10(")
      .replace(/abs\(/gi, "Math.abs(");

    // Disallow dangerous characters or assignments
    if (/[a-zA-Z_$]/.test(safeExpr.replace(/Math\.(PI|E|sqrt|sin|cos|tan|log10|abs)/g, ""))) {
      return [];
    }

    try {
      // Evaluate safe mathematical expression
      const func = new Function(`"use strict"; return (${safeExpr});`);
      const value = func();

      if (typeof value !== "number" || !Number.isFinite(value) || Number.isNaN(value)) {
        return [];
      }

      const formatted = Number.isInteger(value)
        ? value.toLocaleString()
        : parseFloat(value.toFixed(8)).toLocaleString();

      return [
        this.createResult({
          id: `math:${trimmed}`,
          title: `= ${formatted}`,
          subtitle: `Expression: ${trimmed}`,
          badge: "Calculator",
          icon: "bi bi-calculator-fill",
          score: 800,
          actions: [
            { id: "copy", label: "Copy to Clipboard", icon: "bi bi-clipboard" },
            { id: "launch", label: "Open in Calculator", icon: "bi bi-calculator" }
          ],
          payload: {
            action: "clipboard-copy",
            text: String(value),
            expression: trimmed
          }
        })
      ];
    } catch {
      return [];
    }
  }

  async execute(item, actionId = "default") {
    if (actionId === "launch") {
      const registry = await this.appServer.getService("DesktopAppRegistryService");
      if (registry) {
        return registry.launchApp("org.appmage.Calculator", {
          tab: item.payload?.expression || item.rawId?.replace(/^math:/, "") || item.payload?.text
        });
      }
    }

    return {
      success: true,
      action: "clipboard-copy",
      text: item.payload?.text || item.title.replace(/^=\s*/, "")
    };
  }
}
