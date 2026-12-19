// Persist the en-XA pseudo-locale for windows opened from now on (developer flag).
(app?.tx || window.translationManager).setPseudoLocale("en-XA", { persist: true });
return { pseudoLocale: "en-XA" };
