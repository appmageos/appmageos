// When a call of an operation that reaches others stays on this computer: a link that isn't put on the network, a source of
// apps that is no longer trusted, a microphone that is switched off.
//
// Its definition says with which inputs (rpcMethod and command metadata), next to `risk: "outward"`:
//   localWhen: { allowed: false }   this input is given, and is false
//   localWhen: { muted: true }     this input is given, and is true
//   localWhen: { lan: "not on" }    false, or left out (the operation itself then leaves it off)
// Such a call is an everyday change here and asks no question. Anything unclear, such as a text where yes or no belongs,
// counts as the ordinary case and asks. The catalogue generator refuses it on any other class and on other inputs.

/** @param {Record<string, boolean|"not on">|null} declared */
export function staysHere(declared, params) {
  if (!declared || typeof declared !== "object" || !Object.keys(declared).length) return false;
  const given = params && typeof params === "object" ? params : {};
  return Object.entries(declared).every(([name, value]) => (typeof value === "boolean" ? given[name] === value : value === "not on" && (given[name] === false || given[name] === undefined)));
}
