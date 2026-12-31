// framework/client/core/TranslationManager.js
import { isolated } from "./TextDirection.js";

export class TranslationManager {
    constructor(appClient) {
        this.appClient = appClient;
        this.translations = {};
        this.currentLanguage = null;
        this.defaultLanguage = 'en';  // Default language
        this.availableLanguages = []; // Populated from config
        this.translationFiles = []; // Populated from config
        this.localStorageKey = "userLanguage";
        // Keys requested through t() that no dictionary has: logged once each.
        this.missingKeys = new Set();
        // Developer pseudo-locale ("en-XA" brackets every translated string,
        // "ar-XB" also switches to RTL). Never offered to users, never saved:
        // text on screen without brackets did not go through translation.
        this.pseudoLocale = null;
        // What t() returned last, by the text itself: on a language change the text on screen is
        // traced back to its key (retranslateShownText).
        this._given = new Map();
        this._observer = null;
        this._pendingRoots = new Set();
        this.translationSelectors = null; // Initialize
        this.log = new this.appClient.Logger(this.constructor.name);
        this.isInitialized = false;
        // Dictionaries fetched once per window, keyed by language. English is
        // always needed, so its fetch starts here and overlaps the session
        // handshake instead of waiting for it.
        this._dictionaryRequests = new Map();
        if (typeof fetch === "function") this.requestDictionary("en");


    }
    async initialize() {
        let clientConfig = this.appClient.sessionTokenHandler
            ? await this.appClient.sessionTokenHandler.getClientConfig()
            : this.appClient.config;
        if (!clientConfig) {
            clientConfig = {};
        }

        this.availableLanguages = clientConfig.translations?.supportedLanguages || [
            { code: "en", name: "English (US)", dir: "ltr" },
            { code: "es", name: "Español", dir: "ltr" },
            { code: "ar", name: "العربية", dir: "rtl" },
            { code: "ta", name: "தமிழ்", dir: "ltr" },
            { code: "hi", name: "हिन्दी", dir: "ltr" }
        ];
        this.appClient.events.fireLocal('languagesInitialized'); // Fire event after languages are loaded
        // Translations come from /i18n/<lang>.json. Extra legacy files load
        // only when the config names them (the old default,
        // /public-files/app-translations.js, no longer exists and cost every
        // window a failed request).
        this.translationFiles = clientConfig.translations?.translationFiles || [];
        this.forceTranslate = clientConfig.translations?.forceTranslate !== false;


        this.loadUserLanguage();  // Load and set currentLanguage *before* loading translations
        // Developer flag (see setPseudoLocale): windows opened while it is set
        // render in the pseudo-locale from their first paint.
        try {
            const pseudo = typeof localStorage !== "undefined" ? localStorage.getItem(TranslationManager.PSEUDO_STORAGE_KEY) : null;
            if (pseudo === "en-XA" || pseudo === "ar-XB") {
                this.pseudoLocale = pseudo;
                if (pseudo === "ar-XB" && typeof document !== "undefined") document.documentElement.setAttribute("dir", "rtl");
            }
        } catch {}
        await this.loadTranslations(this.currentLanguage);
        this.initializeSelectors(clientConfig); // Initialize selectors
        this.appClient.events.local.on('displayLanguageChanged', async ({ language }) => {
            await this.loadTranslations(language); //when language changes
            this.applyTranslations();
        });
        // Listen for ALL_MODULES_INITIALIZED
        this.appClient.events.local.on('ALL_MODULES_INITIALIZED', async () => {
            if (!this.isInitialized) { //for safety
                await this.loadTranslations(this.currentLanguage); // Initial load
                this.applyTranslations();
                this.isInitialized = true;
            }
        });

        const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
        if (socket) {
            // The interface language is the locale setting's language (Settings, Quick Settings,
            // or the Assistant's setting:locale.language): every window redraws in it at once.
            socket.on("SETTINGS_CHANGED", async (data) => {
                await this.onLocaleSettings(data);
            });
            socket.on("connect", () => {
                this.syncWithServer().catch(() => {});
            });
            if (socket.connected) {
                this.syncWithServer().catch(() => {});
            }
        }

        this.observeRenderedContent();

        if (typeof document !== "undefined" && document.addEventListener) {
            document.addEventListener("show.bs.modal", (event) => {
                this.log.info("Modal shown, applying translation...");
                this.applyTranslations(event.target);
            });
        }

        if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
            try {
                this.broadcastChannel = new BroadcastChannel("appmage-system-i18n");
                this.broadcastChannel.onmessage = async (event) => {
                    const { language, dir } = event.data || {};
                    if (language && language !== this.currentLanguage) {
                        await this.setLanguage(language, false);
                    }
                };
            } catch {}
        }

        if (typeof window !== "undefined" && window.addEventListener) {
            window.addEventListener("storage", async (e) => {
                if (e.key === "appmage.language.change" && e.newValue) {
                    try {
                        const data = JSON.parse(e.newValue);
                        if (data.language && data.language !== this.currentLanguage) {
                            await this.setLanguage(data.language, false);
                        }
                    } catch {}
                }
            });

            window.addEventListener("desktop-language-changed", async (event) => {
                const newLang = event.detail?.language;
                if (newLang && newLang !== this.currentLanguage) {
                    await this.setLanguage(newLang, false);
                }
            });
        }

    }


    initializeSelectors(clientConfig) {
        const defaultTranslationSelectors = {
            attributeSelectors: [
                { selector: '[data-i18n]', keyAttribute: 'data-i18n' },
                { selector: '[data-i18n-placeholder]', keyAttribute: 'data-i18n-placeholder', targetAttr: 'placeholder' },
                { selector: '[data-i18n-title]', keyAttribute: 'data-i18n-title', targetAttr: 'title' },
                { selector: '[data-i18n-aria-label]', keyAttribute: 'data-i18n-aria-label', targetAttr: 'aria-label' },
                { selector: 'button[title]', keyAttribute: 'title' },
                { selector: 'span[title]', keyAttribute: 'title' },
                { selector: 'div[title]', keyAttribute: 'title' },
                { selector: 'a[title]', keyAttribute: 'title' },
                { selector: 'input[placeholder]', keyAttribute: 'placeholder' },
                { selector: 'textarea[placeholder]', keyAttribute: 'placeholder' },
                { selector: 'button[aria-label]', keyAttribute: 'aria-label' },
                { selector: 'input[aria-label]', keyAttribute: 'aria-label' },
            ],
            elementSelectors: [
                { selector: 'label', keyFromContent: true },
                { selector: 'th', keyFromContent: true },
                { selector: 'h1', keyFromContent: true },
                { selector: 'h2', keyFromContent: true },
                { selector: 'h3', keyFromContent: true },
                { selector: 'h4', keyFromContent: true },
                { selector: 'h5', keyFromContent: true },
                { selector: 'h6', keyFromContent: true },
                { selector: 'p', keyFromContent: true },
                { selector: 'button', keyFromContent: true },
                { selector: '.settings-btn', keyFromContent: true },
                { selector: '.sidebar-btn', keyFromContent: true },
                { selector: '.badge', keyFromContent: true },
                { selector: '.sd-badge', keyFromContent: true },
                { selector: '.btn-text', keyFromContent: true },
                { selector: '.dialog-title', keyFromContent: true },
                { selector: '.dialog-body', keyFromContent: true },
                { selector: '.dialog-btn', keyFromContent: true },
                { selector: '.empty-title', keyFromContent: true },
                { selector: '.empty-desc', keyFromContent: true },
                { selector: '.field-title', keyFromContent: true },
                { selector: '.status-text', keyFromContent: true },
                { selector: '.section-title', keyFromContent: true },
                { selector: '.tab-btn', keyFromContent: true },
            ],
            customSelectors: [],
        };

        // Use client config, or defaults if not provided
        this.translationSelectors = clientConfig.translations?.selectors || defaultTranslationSelectors;
    }

    // Components render after startup (and re-render constantly); translation
    // used to run only at startup and on language change, so anything rendered
    // later kept its raw English titles, placeholders and data-i18n text.
    // Translate each newly inserted subtree once per frame. English needs no
    // work unless a pseudo-locale is active.
    observeRenderedContent() {
        if (this._observer || typeof MutationObserver === "undefined" || typeof document === "undefined") return;
        this._observer = new MutationObserver(records => {
            if (this.currentLanguage === this.defaultLanguage && !this.pseudoLocale) return;
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (node.nodeType === 1) this._pendingRoots.add(node);
                }
            }
            if (this._pendingRoots.size && !this._flushScheduled) {
                this._flushScheduled = true;
                const flush = () => {
                    this._flushScheduled = false;
                    const roots = [...this._pendingRoots].filter(node => node.isConnected);
                    this._pendingRoots.clear();
                    for (const root of roots) {
                        // A root inside another pending root is covered by it.
                        if (roots.some(other => other !== root && other.contains(root))) continue;
                        this.applyTranslations(root, { includeRoot: true });
                    }
                };
                (typeof requestAnimationFrame === "function" ? requestAnimationFrame : queueMicrotask)(flush);
            }
        });
        this._observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    // Content that is never UI text: user documents, terminals, code. A text area is not among them: what somebody
    // wrote in it is left alone (see the steps for texts), but its placeholder and labels are ours.
    static SKIP_SELECTOR = '[contenteditable="true"], [data-i18n-skip], .xterm, pre, code, script, style';

    isSkipped(element) {
        return Boolean(element?.closest?.(TranslationManager.SKIP_SELECTOR));
    }

    hasKey(key) {
        const entry = this.translations?.[key];
        return Boolean(entry && (entry[this.defaultLanguage] || entry[this.currentLanguage]));
    }

    static PSEUDO_STORAGE_KEY = "appmage.dev.pseudoLocale";

    // Developer-only: see the class constructor. mode: "en-XA" | "ar-XB" | null.
    // persist: also apply it to windows opened later (same origin), until cleared.
    setPseudoLocale(mode, { persist = false } = {}) {
        if (mode !== null && mode !== "en-XA" && mode !== "ar-XB") throw new Error("UNSUPPORTED_PSEUDO_LOCALE");
        this.pseudoLocale = mode;
        if (persist && typeof localStorage !== "undefined") {
            if (mode) localStorage.setItem(TranslationManager.PSEUDO_STORAGE_KEY, mode);
            else localStorage.removeItem(TranslationManager.PSEUDO_STORAGE_KEY);
        }
        if (typeof document !== "undefined" && document.documentElement) {
            const dir = mode === "ar-XB" ? "rtl" : (this.availableLanguages.find(lang => lang.code === this.currentLanguage)?.dir || "ltr");
            document.documentElement.setAttribute("dir", dir);
        }
        this.retranslateShownText();
        this.applyTranslations();
        // The same events as a real language switch, so components re-render.
        const dir = mode === "ar-XB" ? "rtl" : (this.availableLanguages.find(lang => lang.code === this.currentLanguage)?.dir || "ltr");
        this.appClient?.events?.local?.emit?.('displayLanguageChanged', { language: this.currentLanguage });
        if (typeof window !== "undefined" && window.dispatchEvent) {
            window.dispatchEvent(new CustomEvent("languageChanged", { detail: { language: this.currentLanguage, dir, pseudoLocale: mode } }));
            window.dispatchEvent(new CustomEvent("desktop-language-changed", { detail: { language: this.currentLanguage, dir } }));
        }
    }

    getMissingKeys() {
        return [...this.missingKeys].sort();
    }

    getAvailableLanguages() {
        return this.availableLanguages;
    }

    getCurrentLanguage() {
        return this.currentLanguage;
    }

    async syncWithServer() {
        if (!this.appClient?.rpcClient) return;
        try {
            const settings = await this.appClient.rpcClient.call("OSConfigurationRpc.getSettings", { name: "locale" });
            await this.onLocaleSettings({ name: "locale", settings });
        } catch (err) {
            // Ignore offline/fallback
        }
    }

    /**
     * A locale settings change (SETTINGS_CHANGED, or the settings read at connect): switch to its
     * language when that differs from the one on screen. Other locale changes (the clock) leave
     * the translations alone. Returns the language switched to, or null.
     */
    async onLocaleSettings(data) {
        if (data?.name !== "locale" || !data.settings?.language) return null;
        const code = this.resolveLanguage(data.settings.language);
        if (!code || code === this.currentLanguage) return null;
        await this.setLanguage(code);
        return code;
    }

    /**
     * The supported language a setting names: "ta" itself, or the language of a full locale
     * ("en_US.UTF-8" is en, the default before the setting held a short code). null when none.
     */
    resolveLanguage(languageCode) {
        const value = String(languageCode || "").trim();
        if (!value) return null;
        if (this.availableLanguages.some(lang => lang.code === value)) return value;
        const base = value.toLowerCase().split(/[-_.@]/u)[0];
        return this.availableLanguages.some(lang => lang.code === base) ? base : null;
    }

    async setLanguage(languageCode, broadcast = true) {
        const resolved = this.resolveLanguage(languageCode);
        const selectedLanguage = this.availableLanguages.find(lang => lang.code === resolved);
        if (!selectedLanguage) {
            this.log.error(`Language ${languageCode} not found.`);
            return;
        }
        languageCode = selectedLanguage.code;

        const previousLang = this.currentLanguage;
        this.currentLanguage = languageCode;
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(this.localStorageKey, languageCode);
            localStorage.setItem("appmage.language.change", JSON.stringify({ language: languageCode, timestamp: Date.now() }));
        }
        if (typeof document !== "undefined" && document.documentElement) {
            document.documentElement.setAttribute('lang', languageCode);
            document.documentElement.setAttribute('dir', selectedLanguage.dir || 'ltr');
        }
        if (broadcast && this.broadcastChannel) {
            try {
                this.broadcastChannel.postMessage({ language: languageCode, dir: selectedLanguage.dir || 'ltr' });
            } catch {}
        }
        await this.loadTranslations(languageCode);
        this.retranslateShownText();
        this.applyTranslations();
        this.appClient?.events?.local?.emit('displayLanguageChanged', { language: languageCode });
        if (typeof window !== "undefined" && window.dispatchEvent) {
            window.dispatchEvent(new CustomEvent("languageChanged", { detail: { language: languageCode, dir: selectedLanguage.dir || "ltr", previous: previousLang } }));
            window.dispatchEvent(new CustomEvent("desktop-language-changed", { detail: { language: languageCode, dir: selectedLanguage.dir || "ltr" } }));
        }
    }

    // One fetch per language per window; a failed fetch is forgotten so a
    // later call can try again.
    requestDictionary(lang) {
        let request = this._dictionaryRequests?.get(lang);
        if (!request) {
            request = fetch(`/i18n/${lang}.json`)
                .then(response => (response.ok ? response.json() : null))
                .catch(() => null);
            request.then(dict => { if (!dict) this._dictionaryRequests?.delete(lang); });
            if (!this._dictionaryRequests) this._dictionaryRequests = new Map();
            this._dictionaryRequests.set(lang, request);
        }
        return request;
    }

    async loadTranslations(selectedLanguage, applyTranslations = true) {
        if (!this.translations) {
            this.translations = {};
        }
        const activeLang = selectedLanguage || this.currentLanguage || this.defaultLanguage || 'en';

        // Load base English and target language on demand
        const languagesToLoad = activeLang === 'en' ? ['en'] : ['en', activeLang];
        for (const lang of languagesToLoad) {
            try {
                const dict = await this.requestDictionary(lang);
                if (dict) this.mergeLanguageDictionary(dict, lang);
            } catch (error) {
                // Ignore missing file, fallback continues
            }
        }

        // Backward compatibility for legacy translationFiles
        for (const file of this.translationFiles) {
            try {
                const filePath = `${file}`;
                let module;
                if (filePath.endsWith('.js')) {
                    module = await import(filePath);
                }
                else {
                    const response = await fetch(filePath);
                    if (response.ok) {
                        module = await response.json();
                    }
                }
                if (module) {
                    this.mergeTranslations(module.default || module);
                }
            } catch (error) {
                // Ignore legacy load errors
            }
        }
    }

    mergeLanguageDictionary(dict, lang) {
        if (!dict || typeof dict !== 'object') return;
        for (const key in dict) {
            if (Object.hasOwn(dict, key)) {
                if (!this.translations[key]) {
                    this.translations[key] = {};
                }
                this.translations[key][lang] = dict[key];
            }
        }
    }

    mergeTranslations(newTranslations) {
        for (const key in newTranslations) {
            if (Object.hasOwn(newTranslations, key)) {
                if (!this.translations[key]) {
                    this.translations[key] = {};
                }
                // Merge translations for each language
                for (const lang in newTranslations[key]) {
                    if (Object.hasOwn(newTranslations[key], lang)) {
                        this.translations[key][lang] = newTranslations[key][lang];
                    }
                }
            }
        }
    }

    applyTranslations(rootElement = (typeof document !== "undefined" ? document : null), { includeRoot = false } = {}) {
        const root = rootElement;
        if (!root || typeof root.querySelectorAll !== "function") return;
        if (root.nodeType === 1 && this.isSkipped(root)) return;
        // querySelectorAll never matches the root itself; a freshly inserted
        // <button title="..."> must be translated too.
        const select = selector => {
            const found = [...root.querySelectorAll(selector)];
            if (includeRoot && root.matches?.(selector)) found.unshift(root);
            return found.filter(element => !this.isSkipped(element));
        };

        // 1. Input and Textarea placeholders
        const placeholderElements = select('input[placeholder], textarea[placeholder], [data-i18n-placeholder], input[data-i18n], textarea[data-i18n]');
        placeholderElements.forEach(element => {
            let key = element.getAttribute("data-i18n-placeholder") || element.getAttribute("data-i18n");
            if (!key) {
                key = element.getAttribute("placeholder");
                // Adopt the raw value as a key only if it is one: it may be
                // user content or text this method already translated.
                if (!this.hasKey(key)) key = null;
                if (key) element.setAttribute("data-i18n-placeholder", key);
            }
            if (key) {
                element.setAttribute("placeholder", this.t(key));
            }
        });

        // 2. Tooltips (title, data-bs-title, and data-tooltip)
        const tooltipElements = select('[title], [data-i18n-title], [data-bs-title], [data-tooltip], [data-i18n-tooltip]');
        tooltipElements.forEach(element => {
            let key = element.getAttribute("data-i18n-title") || element.getAttribute("data-i18n-tooltip") || element.getAttribute("data-raw-label");
            if (!key) {
                key = element.getAttribute("data-tooltip") || element.getAttribute("title") || element.getAttribute("data-bs-title");
                if (!this.hasKey(key)) key = null;
                if (key && !key.startsWith("bi bi-")) {
                    element.setAttribute("data-i18n-title", key);
                }
            }
            if (key) {
                const translatedText = this.t(key);
                if (element.hasAttribute("title")) {
                    element.setAttribute("title", translatedText);
                }
                if (element.hasAttribute("data-bs-title")) {
                    element.setAttribute("data-bs-title", translatedText);
                }
                if (element.hasAttribute("data-tooltip")) {
                    element.setAttribute("data-tooltip", translatedText);
                }
            }
        });

        // 3. Accessibility labels (aria-label)
        const ariaElements = select('[aria-label], [data-i18n-aria-label]');
        ariaElements.forEach(element => {
            let key = element.getAttribute("data-i18n-aria-label");
            if (!key) {
                key = element.getAttribute("aria-label");
                if (!this.hasKey(key)) key = null;
                if (key && !key.startsWith("bi bi-")) {
                    element.setAttribute("data-i18n-aria-label", key);
                }
            }
            if (key) {
                element.setAttribute("aria-label", this.t(key));
            }
        });

        // 4. Elements with explicit data-i18n attributes
        const i18nElements = select('[data-i18n]');
        i18nElements.forEach(element => {
            if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") return;
            const key = element.getAttribute("data-i18n");
            if (!key) return;

            const translated = this.t(key);
            // Check if element has child elements like icons (<i>, <svg>)
            const hasChildren = element.children && element.children.length > 0;
            if (!hasChildren) {
                element.textContent = translated;
            } else {
                // Find a direct text node or an inner span to update
                let updated = false;
                for (let i = 0; i < element.childNodes.length; i++) {
                    const node = element.childNodes[i];
                    if (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim().length > 0) {
                        node.nodeValue = " " + translated.trim() + " ";
                        updated = true;
                        break;
                    }
                }
                if (!updated) {
                    const innerSpan = element.querySelector('span:not([class*="bi"])');
                    if (innerSpan) {
                        innerSpan.textContent = translated;
                    }
                }
            }
        });

        // 5. Semantic element selectors (labels, headers, table headers, options, buttons, etc.)
        if (this.forceTranslate && this.translationSelectors?.elementSelectors) {
            this.translationSelectors.elementSelectors.forEach(({ selector }) => {
                let nodes;
                try {
                    nodes = select(selector);
                } catch {
                    return;
                }
                nodes.forEach(element => {
                    if (element.hasAttribute("data-i18n")) return;
                    if (element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.tagName === "SCRIPT" || element.tagName === "STYLE") return;

                    const rawText = element.textContent.trim();
                    if (!rawText || !/[A-Za-z]{2,}/.test(rawText)) return;
                    // Only text that is a known key. Otherwise this adopted
                    // already-translated text (or user content) as the key,
                    // and the next language switch could not translate it.

                    const hasChildElements = element.children && element.children.length > 0;
                    if (!hasChildElements) {
                        if (!this.hasKey(rawText)) return;
                        element.setAttribute("data-i18n", rawText);
                        element.textContent = this.t(rawText);
                    } else {
                        // Check child text nodes (e.g. <button><i class="bi ..."></i> Sync now</button>)
                        for (let i = 0; i < element.childNodes.length; i++) {
                            const node = element.childNodes[i];
                            if (node.nodeType === Node.TEXT_NODE) {
                                const textVal = node.nodeValue.trim();
                                if (textVal.length >= 2 && /[A-Za-z]{2,}/.test(textVal) && this.hasKey(textVal)) {
                                    element.setAttribute("data-i18n", textVal);
                                    node.nodeValue = " " + this.t(textVal).trim() + " ";
                                    break;
                                }
                            }
                        }
                    }
                });
            });
        }

        // 6. Custom selectors
        if (this.translationSelectors?.customSelectors) {
            this.translationSelectors.customSelectors.forEach(({ selector, getKey, update }) => {
                const customElements = select(selector);
                customElements.forEach(element => {
                    const key = getKey(element);
                    if (key) {
                        const translatedText = this.t(key);
                        update(element, translatedText);
                    }
                });
            });
        }
    }





    loadUserLanguage() {
        let storedLanguage = localStorage.getItem(this.localStorageKey);

        // Validate stored language
        if (storedLanguage && !this.availableLanguages.some(lang => lang.code === storedLanguage)) {
            this.log.warn(`Stored language "${storedLanguage}" is invalid.  Trying user's default or system default.`);
            storedLanguage = null; // Invalidate if not in availableLanguages
        }

        // 1. Use stored language (if valid)
        if (storedLanguage) {
            this.currentLanguage = storedLanguage;
        } else {
            // 2. Use user's preferred language (from browser) if supported
            const userPreferredLanguage = typeof navigator !== "undefined" ? (navigator.language || navigator.userLanguage || "") : "";
            const supportedUserLanguage = this.availableLanguages.find(lang => userPreferredLanguage && (lang.code === userPreferredLanguage || userPreferredLanguage.startsWith(lang.code)));

            if (supportedUserLanguage) {
                this.currentLanguage = supportedUserLanguage.code;
            } else {
                // 3. Fallback to default language
                this.currentLanguage = this.defaultLanguage;
            }
        }


        // Set the language and direction (important for initial load)
        const languageInfo = this.availableLanguages.find(lang => lang.code === this.currentLanguage);
        if (languageInfo) { // Always check, even for the default language
            document.documentElement.setAttribute('lang', this.currentLanguage);
            document.documentElement.setAttribute('dir', languageInfo.dir);
        }

    }

    static GIVEN_LIMIT = 5000;
    // Attributes with text for people, and the marker of the ones applyTranslations() does itself.
    static TEXT_ATTRIBUTES = { title: "data-i18n-title", placeholder: "data-i18n-placeholder", "aria-label": "data-i18n-aria-label", alt: null };

    _remember(text, key, replacements) {
        // A finished text that goes through t() again (an app's title in the title bar) is not a key: its first key stays.
        const first = text === key && !this.hasKey(key) ? this._given.get(text) : null;
        this._given.delete(text);
        this._given.set(text, first || { key, replacements });   // at the end: the newest is forgotten last
        if (this._given.size > TranslationManager.GIVEN_LIMIT) this._given.delete(this._given.keys().next().value);
    }

    /**
     * Text a component wrote with t() carries no key, so after a language change it stayed in the
     * old language until the component drew itself again, and a window showed two languages. Every
     * text on screen that t() returned in this window is replaced by the same text in the new
     * language. Runs before applyTranslations(), whose marked elements are left to it.
     */
    retranslateShownText(root = (typeof document !== "undefined" ? document.body : null)) {
        const before = this._given;
        this._given = new Map();
        const now = new Map();
        const translated = text => {
            if (!now.has(text)) {
                const { key, replacements } = before.get(text);
                now.set(text, text);   // a value that contains itself ends here
                const values = replacements && typeof replacements === "object"
                    ? Object.fromEntries(Object.entries(replacements).map(([name, value]) => [name, before.has(value) ? translated(value) : value]))
                    : replacements;
                now.set(text, this.t(key, values));
            }
            return now.get(text);
        };
        // All of them, so that text which is not on screen now is still known at the next change.
        for (const text of before.keys()) translated(text);
        if (!root) return;
        const visit = node => {
            if (node.nodeType === 3) {
                const text = node.nodeValue.trim();
                if (before.has(text) && translated(text) !== text) node.nodeValue = node.nodeValue.replace(text, () => translated(text));
                return;
            }
            if (node.nodeType !== 1 || node.matches?.(TranslationManager.SKIP_SELECTOR)) return;
            for (const [name, marker] of Object.entries(TranslationManager.TEXT_ATTRIBUTES)) {
                const text = node.getAttribute(name);
                if (text && before.has(text) && !(marker && node.hasAttribute(marker))) node.setAttribute(name, translated(text));
            }
            const marked = node.hasAttribute("data-i18n") || node.tagName === "TEXTAREA"; // what somebody wrote is theirs
            for (const child of node.childNodes) if (!(marked && child.nodeType === 3)) visit(child);
        };
        visit(root);
    }

    isRightToLeft() {
        return this.pseudoLocale === "ar-XB" || this.availableLanguages?.find(lang => lang.code === this.currentLanguage)?.dir === "rtl";
    }

    // Alias some components use.
    translate(key, replacements = null) { return this.t(key, replacements); }

    t(key, replacements = null) {
        if (!key) return '';

        const entry = this.translations[key];
        // An empty dictionary value is a missing translation, not "".
        let translatedString = entry?.[this.currentLanguage] || entry?.[this.defaultLanguage] || key;
        if (!entry?.[this.defaultLanguage] && !this.missingKeys.has(key)) {
            this.missingKeys.add(key);
            this.log.warn("translation.missing", { key });
        }

        if (replacements && typeof replacements === 'object') {
            // {variable} and {{variable}}; unknown placeholders are kept.
            const rtl = this.isRightToLeft();
            translatedString = translatedString.replace(/\{{1,2}\s*(\w+)\s*\}{1,2}/g, (match, variableName) =>
                Object.prototype.hasOwnProperty.call(replacements, variableName) ? isolated(replacements[variableName], rtl) : match);
        }

        const text = this.pseudoLocale ? `⟦ ${translatedString} ⟧` : translatedString;
        this._remember(text, key, replacements);
        return text;
    }
}
