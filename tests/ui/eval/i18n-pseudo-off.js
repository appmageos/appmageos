// Clear the persisted pseudo-locale developer flag.
(app?.tx || window.translationManager).setPseudoLocale(null, { persist: true });
return { pseudoLocale: null };
