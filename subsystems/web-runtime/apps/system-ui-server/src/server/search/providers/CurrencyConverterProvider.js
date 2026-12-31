import { OmniSearchProvider } from "../OmniSearchProvider.js";

// Standard ISO currency map with baseline conversion rates against USD
const CURRENCY_RATES = {
  usd: 1.0,
  eur: 0.92,
  gbp: 0.79,
  jpy: 154.5,
  inr: 86.8,
  cad: 1.36,
  aud: 1.52,
  chf: 0.90,
  cny: 7.24,
  sgd: 1.35,
  aed: 3.67,
  sar: 3.75,
  btc: 0.000015,
  eth: 0.00038
};

const CURRENCY_SYMBOLS = {
  usd: "$", eur: "€", gbp: "£", inr: "₹", jpy: "¥", cny: "¥", btc: "₿"
};

/**
 * CurrencyConverterProvider: Evaluates currency exchange conversions.
 */
export class CurrencyConverterProvider extends OmniSearchProvider {
  static id = "currency";
  static holds = { none: "results are worked out from the query and public rates" };
  static label = "Currency";
  static icon = "bi bi-currency-exchange";
  static priority = 13;
  static defaultEnabled = true;
  static inMemory = true;

  async search(query) {
    const trimmed = query.trim().toLowerCase();
    // Pattern: "<amount> <CUR1> in/to <CUR2>" or "$50 in eur" or "100 eur to usd"
    let amount = 1;
    let fromCur = "";
    let toCur = "";

    const symbolMatch = trimmed.match(/^([$€£₹¥])\s*([\d.,]+)\s+(?:in|to|=)\s+([a-z]{3})$/i);
    if (symbolMatch) {
      const sym = symbolMatch[1];
      amount = parseFloat(symbolMatch[2].replace(/,/g, ""));
      const symToCur = { "$": "usd", "€": "eur", "£": "gbp", "₹": "inr", "¥": "jpy" };
      fromCur = symToCur[sym] || "usd";
      toCur = symbolMatch[3].toLowerCase();
    } else {
      const standardMatch = trimmed.match(/^([\d.,]+)\s*([a-z]{3})\s+(?:in|to|=)\s+([a-z]{3})$/i);
      if (!standardMatch) return [];
      amount = parseFloat(standardMatch[1].replace(/,/g, ""));
      fromCur = standardMatch[2].toLowerCase();
      toCur = standardMatch[3].toLowerCase();
    }

    if (Number.isNaN(amount) || !CURRENCY_RATES[fromCur] || !CURRENCY_RATES[toCur]) {
      return [];
    }

    const inUsd = amount / CURRENCY_RATES[fromCur];
    const converted = inUsd * CURRENCY_RATES[toCur];

    const toSymbol = CURRENCY_SYMBOLS[toCur] ? `${CURRENCY_SYMBOLS[toCur]} ` : "";
    const formatted = parseFloat(converted.toFixed(2)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });

    return [
      this.createResult({
        id: `currency:${amount}:${fromCur}:${toCur}`,
        title: `= ${toSymbol}${formatted} ${toCur.toUpperCase()}`,
        subtitle: `${amount} ${fromCur.toUpperCase()} to ${toCur.toUpperCase()} (approx. market rate)`,
        badge: "Currency",
        icon: "bi bi-currency-exchange",
        score: 770,
        actions: [
          { id: "copy", label: "Copy to Clipboard", icon: "bi bi-clipboard" }
        ],
        payload: {
          action: "clipboard-copy",
          text: `${formatted} ${toCur.toUpperCase()}`
        }
      })
    ];
  }

  async execute(item) {
    return {
      success: true,
      action: "clipboard-copy",
      text: item.payload?.text || item.title.replace(/^=\s*/, "")
    };
  }
}
