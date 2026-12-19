// Reads the installer's "Choose how you'd like to continue" screen in every
// shipped language, then restores English and the welcome view.
// Usage: os-cfg ui eval /tmp/installer-options-text.js --surface install --uid <uid>
const root = app.rootComponent;
const out = {};
for (const lang of ["en", "es", "ar", "ta", "hi"]) {
  await app.tx.setLanguage(lang, false);
  root.view = "options";
  root.render();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const actions = document.querySelector(".installer-secondary-actions");
  out[lang] = { dir: document.documentElement.dir || "ltr", text: actions ? actions.innerText.replace(/\s+/g, " ").trim() : null };
}
await app.tx.setLanguage("en", false);
root.view = "welcome";
root.render();
return out;
