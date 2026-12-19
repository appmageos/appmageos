try {
  const mod = await import('/components/OsMachinesApp.js?t=' + Date.now());
  const cls = mod.OsMachinesApp;
  return { ok: true, hasClass: Boolean(cls), keys: Object.keys(mod) };
} catch (err) {
  return { ok: false, error: err.message, stack: err.stack };
}
