// The installer's plain modules (disk list, coexistence panel, showcase, sizes, error sentences)
// reach the page's own TranslationManager here, so whole sentences with placeholders are
// translated the same way as this.t() in OsInstallerApp. Without a page (unit tests) the English
// key is returned with its placeholders filled.
export function t(key, replacements = null) {
  const manager = globalThis.translationManager || globalThis.desktopApp?.translationManager;
  if (manager?.t) return manager.t(key, replacements);
  if (!replacements) return key;
  return String(key).replace(/\{\{?(\w+)\}?\}/g, (match, name) => (name in replacements ? String(replacements[name]) : match));
}
