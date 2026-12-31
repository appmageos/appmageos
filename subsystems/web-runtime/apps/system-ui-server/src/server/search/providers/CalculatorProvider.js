import { OmniSearchProvider } from "../OmniSearchProvider.js";
import { evaluateTyped, formatNumber, typedSum, usesAngles } from "../../../client/core/CalculatorExpression.js";

/**
 * CalculatorProvider: works out a sum typed into the launcher, with the Calculator's own parser (same answer in both).
 */
export class CalculatorProvider extends OmniSearchProvider {
  static id = "calculator";
  static holds = { none: "results are worked out from the query" };
  static label = "Calculator";
  static icon = "bi bi-calculator";
  static priority = 10;
  static defaultEnabled = true;
  static inMemory = true;

  async search(query) {
    const trimmed = typedSum(query);
    if (!trimmed || trimmed.length < 2) return [];

    // Only what looks like a sum; everything else is a search for something else.
    if (!/^[\d(.√π-]/u.test(trimmed) && !/^(?:sqrt|sin|cos|tan|log|ln|abs)\(|^(?:pi|e)\b/iu.test(trimmed)) return [];

    try {
      const { expression, value } = evaluateTyped(trimmed);
      const text = formatNumber(value);
      const [, whole, rest] = /^(-?\d+)(.*)$/u.exec(text);

      return [
        this.createResult({
          id: `math:${trimmed}`,
          title: `= ${whole.replace(/\B(?=(?:\d{3})+$)/gu, ",")}${rest}`,
          subtitle: `Expression: ${trimmed}${usesAngles(expression) ? " (angles in degrees)" : ""}`,
          badge: "Calculator",
          icon: "bi bi-calculator-fill",
          score: 800,
          actions: [
            { id: "copy", label: "Copy to Clipboard", icon: "bi bi-clipboard" },
            { id: "launch", label: "Open in Calculator", icon: "bi bi-calculator" }
          ],
          payload: {
            action: "clipboard-copy",
            text,
            expression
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
