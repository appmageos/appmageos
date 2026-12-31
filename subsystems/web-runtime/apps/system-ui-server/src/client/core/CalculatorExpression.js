/**
 * Reads and works out what the Calculator's display holds, and a sum typed into the launcher (evaluateTyped): both
 * give the same answer. Its own small grammar, so that a sum means what it means on paper:
 *
 *   sum     = product { (+ | -) product }
 *   product = signed { (× | ÷) signed | power }        2π, 2(3+4) and (1+2)(3+4) multiply
 *   signed  = - signed | power                         -2^2 is -4
 *   power   = value { % } [ ^ signed ]                 2^3^2 is 2^(3^2), 2^-1 is a half, 50% is 0.5
 *   value   = number | π | e | ( sum ) | function ( sum )
 *
 * A number may carry a power of ten with a capital E (1E-7), as results show it; a small e is always Euler's number.
 * Brackets still open at the end are closed.
 *
 * A percentage added or taken away is one of what stands before it, as on a desk calculator: 200+10% is 220,
 * 80-25% is 60. Everywhere else it is a hundredth: 200×10% is 20. sin, cos and tan take degrees unless told "rad".
 */
export const ANGLE_UNITS = Object.freeze(["deg", "rad"]);
/** Does the answer depend on whether angles are degrees or radians? */
export const usesAngles = (text) => /sin|cos|tan/iu.test(String(text ?? ""));

const TRIG = {
  "sin": x => trig(Math.sin, x), "cos": x => trig(Math.cos, x),
  "tan": x => trig(Math.sin, x) / trig(Math.cos, x)
};
const FUNCTIONS = {
  "log": Math.log10, "ln": Math.log, "√": Math.sqrt, "abs": Math.abs
};
const TOKEN = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?)|(sin|cos|tan|log|ln|√|abs)(?=\()|(\*\*|[-+×*÷/^()πe%]))/uy;
const SAME = { "*": "×", "/": "÷", "**": "^" };
const DIGITS = 12;

const fail = (code, message) => Object.assign(new Error(message), { code });
/** sin(π) is 0, not the 1E-16 that a rounded π leaves behind. */
function trig(fn, x) { const y = fn(x); return Math.abs(x) > 1 && Math.abs(y) <= Number.EPSILON * Math.abs(x) ? 0 : y; }
/** A sum keeps the decimals its larger part is exact to, so 0.1+0.2-0.3 is 0 and 1000000.1-1000000 is 0.1. */
function add(a, b) {
  const sum = a + b;
  if (Number.isInteger(a) && Number.isInteger(b)) return sum;
  const decimals = 14 - Math.floor(Math.log10(Math.max(Math.abs(a), Math.abs(b))));
  return decimals >= 0 && decimals <= 100 ? Number(sum.toFixed(decimals)) : sum;
}

function tokens(text) {
  const list = [];
  TOKEN.lastIndex = 0;
  const end = text.trimEnd().length;
  while (TOKEN.lastIndex < end) {
    const match = TOKEN.exec(text);
    if (!match) throw fail("INVALID_EXPRESSION", "Invalid expression");
    const [, number, name, sign] = match;
    list.push(number ? { kind: "number", value: Number(number) } : name ? { kind: "function", value: name } : { kind: SAME[sign] || sign });
  }
  return list;
}

export function evaluateExpression(text, { angle = "deg" } = {}) {
  if (typeof text !== "string" || !text.trim()) throw fail("INVALID_EXPRESSION", "Invalid expression");
  const list = tokens(text);
  let at = 0;
  let percent = false;   // the product just read is one percentage and nothing else
  const kind = () => list[at]?.kind;
  const take = (wanted) => (kind() === wanted ? list[at++] : null);
  const finite = (value) => { if (!Number.isFinite(value)) throw fail("EVALUATION_FAILED", "Invalid result"); return value; };

  const sum = () => {
    let left = product();
    for (;;) {
      const sign = take("+") ? 1 : take("-") ? -1 : 0;
      if (sign) {
        const right = product();
        left = finite(add(left, sign * (percent ? left * right : right)));
      }
      else return left;
    }
  };
  const product = () => {
    let left = signed();
    for (;; percent = false) {
      if (take("×")) left = finite(left * signed());
      else if (take("÷")) left = finite(left / signed());
      else if (["π", "e", "(", "function"].includes(kind()) || (kind() === "number" && list[at - 1].kind === ")")) left = finite(left * power());
      else return left;
    }
  };
  const signed = () => (take("-") ? -signed() : power());
  const power = () => {
    let base = value(), hundredths = false;
    while (take("%")) { base /= 100; hundredths = true; }
    if (take("^")) { base = finite(base ** signed()); hundredths = false; }
    percent = hundredths;
    return base;
  };
  const apply = (name, x) => (TRIG[name] ? TRIG[name](angle === "rad" ? x : (x % 360) * Math.PI / 180) : FUNCTIONS[name](x));
  const value = () => {
    const token = list[at++];
    if (token?.kind === "number") return finite(token.value);
    if (token?.kind === "π") return Math.PI;
    if (token?.kind === "e") return Math.E;
    if (token?.kind === "(") return inside();
    if (token?.kind === "function") { at += 1; return finite(apply(token.value, inside())); }
    throw fail("EVALUATION_FAILED", "Evaluation failed");
  };
  const inside = () => {
    const result = sum();
    if (!take(")") && at < list.length) throw fail("EVALUATION_FAILED", "Evaluation failed");
    return result;
  };

  const result = sum();
  if (at < list.length) throw fail("EVALUATION_FAILED", "Evaluation failed");
  return result;
}

/** Thousands with commas (1,000 and 1,00,000); a comma anywhere else is not one of them. */
const GROUPED = /(?<![\d.,])\d{1,3}(?:,\d{2,3})*,\d{3}(?![\d,])/gu;

/**
 * A sum as people type it on a keyboard: sqrt(9), 2*pi, 3e5, 1,000*2. Returns what the Calculator's display would hold
 * for it and its value. Throws like evaluateExpression when it is not a sum; "5%3" is none (a remainder to some).
 */
export function evaluateTyped(text, options) {
  const expression = String(text ?? "").trim()
    .replace(GROUPED, (number) => number.replaceAll(",", ""))
    .replace(/(\d\.?)e(?=[+-]?\d)/giu, "$1E")
    .replace(/sqrt(?=\()/giu, "√")
    .replace(/\bpi\b|(?<=\d)pi\b/giu, "π")
    .replace(/(?:sin|cos|tan|log|ln|abs)(?=\()/giu, (name) => name.toLowerCase());
  return { expression, value: evaluateExpression(expression, options) };
}

const SAID_SIGNS = [[/(?<=[\d)])\s*(?:times|multiplied by)\s*(?=[\d(.-])/giu, "*"], [/(?<=[\d)])\s*divided by\s*(?=[\d(.-])/giu, "/"], [/(?<=[\d)])\s*plus\s*(?=[\d(.-])/giu, "+"], [/(?<=[\d)])\s*minus\s*(?=[\d(.-])/giu, "-"]];
/** "What is 12 times 14?" as it is typed: 12*14. Anything else comes back as it was. */
export function typedSum(text) {
  const sum = SAID_SIGNS.reduce((said, [words, sign]) => said.replace(words, sign), String(text ?? "").trim().replace(/^(?:what is|what['\u2019]?s|how much is|calculate)\s+(?=[\d(.-])/iu, "").replace(/(?<=[\d)])\s*(?:\?|=)+$/u, ""));
  return sum;
}

/** A result to 12 significant digits, whole numbers exactly while they are exact. Very large and small ones use E. */
export function formatNumber(value) {
  const shown = Number.isSafeInteger(value) ? value : Number(value.toPrecision(DIGITS));
  if (shown === 0) return "0";
  const text = Math.abs(shown) > Number.MAX_SAFE_INTEGER ? shown.toExponential() : String(shown);
  return text.replace(/e\+?/u, "E");
}

const opensValue = (char) => char === undefined || "(+-×÷*/^".includes(char);

/**
 * Change the sign of the last number or bracket of an unfinished sum: 5+3 becomes 5-3, 5×3 becomes 5×-3, and back.
 * A value written as a product without a sign (2π, 2(3+4)) is one value. Nothing changes when there is no value yet (5+).
 */
export function negateLast(text) {
  let start = text.length, depth = 0;
  for (; start > 0; start--) {
    const char = text[start - 1];
    if (char === ")") depth += 1;
    else if (char === "(") { if (depth === 0) break; depth -= 1; }
    else if (depth === 0 && "+-×÷*/^".includes(char) && text[start - 2] !== "E") break;
  }
  const before = text.slice(0, start), last = text.slice(start);
  if (!last) return text;
  if (before.endsWith("-")) return before.slice(0, -1) + (opensValue(before.at(-2)) ? "" : "+") + last;
  if (before.endsWith("+")) return `${before.slice(0, -1)}-${last}`;
  return `${before}-${last}`;
}
