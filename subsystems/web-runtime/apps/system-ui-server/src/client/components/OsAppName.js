// The name of an app, the same wherever it is shown: the system's own apps have a name in every language; an
// installed app or web app is called what its maker or the person called it, whatever the language.

export const isSystemApp = (app) => /^org\.appmage\./u.test(app?.id || app?.appId || "");

export function appName(app, t) {
  const name = app?.name || app?.id || app?.appId || "";
  return isSystemApp(app) && name ? t(name) : name;
}

/** The attribute for the element around it: a language change leaves the name of an installed app alone. */
export const appNameMark = (app) => (isSystemApp(app) ? "" : "data-i18n-skip");
