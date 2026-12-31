import { OmniSearchProvider } from "../OmniSearchProvider.js";

const UNIT_CONVERSIONS = {
  // Length (base: meters)
  m: { factor: 1, type: "length", name: "meters" },
  meter: { factor: 1, type: "length", name: "meters" },
  meters: { factor: 1, type: "length", name: "meters" },
  km: { factor: 1000, type: "length", name: "kilometers" },
  kilometer: { factor: 1000, type: "length", name: "kilometers" },
  kilometers: { factor: 1000, type: "length", name: "kilometers" },
  cm: { factor: 0.01, type: "length", name: "centimeters" },
  centimeter: { factor: 0.01, type: "length", name: "centimeters" },
  centimeters: { factor: 0.01, type: "length", name: "centimeters" },
  mm: { factor: 0.001, type: "length", name: "millimeters" },
  millimeter: { factor: 0.001, type: "length", name: "millimeters" },
  millimeters: { factor: 0.001, type: "length", name: "millimeters" },
  mi: { factor: 1609.344, type: "length", name: "miles" },
  mile: { factor: 1609.344, type: "length", name: "miles" },
  miles: { factor: 1609.344, type: "length", name: "miles" },
  yd: { factor: 0.9144, type: "length", name: "yards" },
  yard: { factor: 0.9144, type: "length", name: "yards" },
  yards: { factor: 0.9144, type: "length", name: "yards" },
  ft: { factor: 0.3048, type: "length", name: "feet" },
  foot: { factor: 0.3048, type: "length", name: "feet" },
  feet: { factor: 0.3048, type: "length", name: "feet" },
  in: { factor: 0.0254, type: "length", name: "inches" },
  inch: { factor: 0.0254, type: "length", name: "inches" },
  inches: { factor: 0.0254, type: "length", name: "inches" },

  // Mass / Weight (base: grams)
  g: { factor: 1, type: "mass", name: "grams" },
  gram: { factor: 1, type: "mass", name: "grams" },
  grams: { factor: 1, type: "mass", name: "grams" },
  kg: { factor: 1000, type: "mass", name: "kilograms" },
  kilogram: { factor: 1000, type: "mass", name: "kilograms" },
  kilograms: { factor: 1000, type: "mass", name: "kilograms" },
  mg: { factor: 0.001, type: "mass", name: "milligrams" },
  milligram: { factor: 0.001, type: "mass", name: "milligrams" },
  milligrams: { factor: 0.001, type: "mass", name: "milligrams" },
  lb: { factor: 453.59237, type: "mass", name: "pounds" },
  lbs: { factor: 453.59237, type: "mass", name: "pounds" },
  pound: { factor: 453.59237, type: "mass", name: "pounds" },
  pounds: { factor: 453.59237, type: "mass", name: "pounds" },
  oz: { factor: 28.349523125, type: "mass", name: "ounces" },
  ounce: { factor: 28.349523125, type: "mass", name: "ounces" },
  ounces: { factor: 28.349523125, type: "mass", name: "ounces" },

  // Digital Storage (base: bytes)
  b: { factor: 1, type: "data", name: "bytes" },
  byte: { factor: 1, type: "data", name: "bytes" },
  bytes: { factor: 1, type: "data", name: "bytes" },
  kb: { factor: 1024, type: "data", name: "KB" },
  mb: { factor: 1024 * 1024, type: "data", name: "MB" },
  gb: { factor: 1024 * 1024 * 1024, type: "data", name: "GB" },
  tb: { factor: 1024 * 1024 * 1024 * 1024, type: "data", name: "TB" }
};

/**
 * UnitsConverterProvider: Handles physical and digital unit conversions.
 */
export class UnitsConverterProvider extends OmniSearchProvider {
  static id = "units";
  static holds = { none: "results are worked out from the query" };
  static label = "Unit Converter";
  static icon = "bi bi-arrow-left-right";
  static priority = 12;
  static defaultEnabled = true;
  static inMemory = true;

  async search(query) {
    const trimmed = query.trim().toLowerCase();
    // Pattern: "<amount> <unitA> in/to <unitB>" or "<amount> <unitA> = <unitB>"
    const match = trimmed.match(/^([\d.,]+)\s*([a-z]+)\s+(?:in|to|=)\s+([a-z]+)$/i);
    if (!match) return [];

    const amount = parseFloat(match[1].replace(/,/g, ""));
    const fromUnitStr = match[2];
    const toUnitStr = match[3];

    if (Number.isNaN(amount)) return [];

    // Temperature Special Case
    if ((fromUnitStr === "c" || fromUnitStr === "celsius") && (toUnitStr === "f" || toUnitStr === "fahrenheit")) {
      const converted = (amount * 9 / 5) + 32;
      return [this._buildResult(amount, "°C", converted, "°F")];
    }
    if ((fromUnitStr === "f" || fromUnitStr === "fahrenheit") && (toUnitStr === "c" || toUnitStr === "celsius")) {
      const converted = (amount - 32) * 5 / 9;
      return [this._buildResult(amount, "°F", converted, "°C")];
    }

    const uFrom = UNIT_CONVERSIONS[fromUnitStr];
    const uTo = UNIT_CONVERSIONS[toUnitStr];

    if (!uFrom || !uTo || uFrom.type !== uTo.type) return [];

    const inBase = amount * uFrom.factor;
    const converted = inBase / uTo.factor;

    return [this._buildResult(amount, uFrom.name, converted, uTo.name)];
  }

  _buildResult(fromVal, fromLabel, toVal, toLabel) {
    const formatted = parseFloat(toVal.toFixed(6)).toLocaleString();
    return this.createResult({
      id: `unit:${fromVal}:${fromLabel}:${toLabel}`,
      title: `= ${formatted} ${toLabel}`,
      subtitle: `${fromVal} ${fromLabel} in ${toLabel}`,
      badge: "Units",
      icon: "bi bi-arrow-left-right",
      score: 780,
      actions: [
        { id: "copy", label: "Copy to Clipboard", icon: "bi bi-clipboard" }
      ],
      payload: {
        action: "clipboard-copy",
        text: `${formatted} ${toLabel}`
      }
    });
  }

  async execute(item) {
    return {
      success: true,
      action: "clipboard-copy",
      text: item.payload?.text || item.title.replace(/^=\s*/, "")
    };
  }
}
