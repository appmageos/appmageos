// Test preload: the test suites must never spend money. Any real request to a paid AI
// provider fails the test immediately instead of going out. Tests that need provider
// behavior replace fetch / fetchWithRetry with a fake, which this guard leaves alone.
const PAID_AI_HOSTS = [
  "api.openai.com",
  "generativelanguage.googleapis.com",
  "aiplatform.googleapis.com",
  "api.deepgram.com",
  "api.anthropic.com",
  "api.elevenlabs.io",
  "api.deepseek.com",
  "api.runwayml.com",
  "api.bfl.ml",
];

export function isPaidAiUrl(url) {
  try {
    const host = new URL(String(url?.url ?? url)).hostname.toLowerCase();
    return PAID_AI_HOSTS.some(h => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

const refuse = (url) => { throw new Error(`Tests must not call paid AI APIs (${new URL(String(url?.url ?? url)).hostname}); use a fake fetch instead.`); };

const realFetch = globalThis.fetch;
globalThis.fetch = function guardedFetch(input, init) {
  if (isPaidAiUrl(input)) return Promise.reject(Object.assign(new Error("blocked"), { message: (() => { try { refuse(input); } catch (e) { return e.message; } })() }));
  return realFetch.call(this, input, init);
};

if (typeof globalThis.WebSocket === "function") {
  const RealWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class GuardedWebSocket extends RealWebSocket {
    constructor(url, ...rest) {
      if (isPaidAiUrl(url)) refuse(url);
      super(url, ...rest);
    }
  };
}
