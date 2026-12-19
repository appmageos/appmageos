// Evaluated in a dedicated script world on disposable benchmark pages.
(() => {
  const nav = performance.getEntriesByType("navigation")[0];
  if (!nav?.loadEventEnd) return "null";
  if (PerformanceObserver.supportedEntryTypes.includes("largest-contentful-paint") &&
      !globalThis.phaseObserver) {
    globalThis.phaseObserver = new PerformanceObserver(list => {
      globalThis.phaseLCP = list.getEntries().at(-1)?.startTime;
    });
    globalThis.phaseObserver.observe({type: "largest-contentful-paint", buffered: true});
  }
  const resources = performance.getEntriesByType("resource").map(r => ({
    sameOrigin: new URL(r.name).origin === location.origin,
    kind: r.initiatorType, protocol: r.nextHopProtocol || null,
    start: r.startTime, requestStart: r.requestStart || null,
    responseStart: r.responseStart || null, responseEnd: r.responseEnd || null,
  }));
  return JSON.stringify({
    viewport: [innerWidth, innerHeight, devicePixelRatio],
    hidden: document.hidden, status: nav.responseStatus, type: nav.type, protocol: nav.nextHopProtocol,
    blocked: !!document.querySelector('iframe[src*="captcha"],#challenge-running') ||
      /just a moment|access denied|captcha|robot check|unusual traffic|security check/i.test(document.title),
    responseStart: nav.responseStart, responseEnd: nav.responseEnd,
    interactive: nav.domInteractive, dcl: nav.domContentLoadedEventStart,
    dclEnd: nav.domContentLoadedEventEnd, load: nav.loadEventEnd,
    fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null,
    lcp: globalThis.phaseLCP ?? null, resources,
  });
})()
