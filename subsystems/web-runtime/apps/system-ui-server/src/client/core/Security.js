const secLog = (typeof window !== "undefined" && window.Logger) ? new window.Logger("Security") : (console || { error() {}, warn() {} });
// framework/src/client/core/Security.js

/**
 * Wrapper class to mark a string as safe (trusted HTML).
 * Content inside this will NOT be escaped by the html`` tag.
 */
export class SafeHtml {
    constructor(content) {
        this.content = content;
    }
    toString() {
        return this.content;
    }
}

/**
 * Standard HTML Entity Escaping for text content.
 * Handles: &, <, >, ", '
 * Safe to use for text content and DOUBLE-QUOTED attributes.
 */
export function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/[&<>"']/g, function (m) {
        return {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#039;'
        }[m];
    });
}

/**
 * Attribute-specific escaping (stricter than content escaping).
 * Use this when you want extra safety for attribute values, especially
 * if you are unsure about quoting (though you should always quote).
 */
export function escapeAttr(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '&#10;')
        .replace(/\r/g, '&#13;')
        .replace(/\t/g, '&#9;');
}

/**
 * Validates if a URL is safe (blocks javascript:, data:, vbscript: protocols).
 * Returns true if safe, false otherwise.
 */
export function isSafeUrl(url) {
    if (!url) return true;
    const str = String(url).trim().toLowerCase();
    // Block dangerous protocols
    return !str.match(/^(javascript|data|vbscript|file):/i);
}

/**
 * Sanitizes a URL by returning it if safe, or '#' if dangerous.
 */
export function sanitizeUrl(url) {
    if (!url) return '';
    return isSafeUrl(url) ? url : '#';
}

/**
 * Tagged Template Literal function for safe HTML construction.
 * Usage: html`<div>${unsafeVar}</div>`
 * 
 * - Strings are automatically escaped via escapeHtml.
 * - Arrays are joined and each element is processed.
 * - SafeHtml instances are injected raw.
 * - Null/Undefined become empty strings.
 */
export function html(strings, ...values) {
    let result = "";
    strings.forEach((string, i) => {
        result += string;
        if (i < values.length) {
            const val = values[i];
            if (val instanceof SafeHtml) {
                result += val.toString();
            } else if (Array.isArray(val)) {
                result += val.map(v => (v instanceof SafeHtml ? v.toString() : escapeHtml(v))).join('');
            } else {
                result += escapeHtml(val);
            }
        }
    });
    return new SafeHtml(result);
}

/**
 * Sanitizes raw HTML (e.g. from Markdown or user input) using DOMPurify.
 * Returns a SafeHtml object ready for injection.
 */
export function sanitize(dirtyHtml, config = {}) {
    if (!window.DOMPurify) {
        secLog.error("Security Error: DOMPurify is not loaded. Returning escaped HTML for safety.");
        return new SafeHtml(escapeHtml(dirtyHtml));
    }

    const defaultConfig = {
        ALLOWED_TAGS: [
            'b', 'i', 'em', 'strong', 'a', 'p', 'br', 'hr',
            'ul', 'ol', 'li', 'code', 'pre', 'blockquote',
            'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
            'span', 'div', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
            'img', 'video', 'source' // Added media tags
        ],
        ALLOWED_ATTR: [
            'href', 'target', 'class', 'id', 'rel', 'src', 'alt', 'title', 'width', 'height', 'controls'
        ],
        ALLOW_DATA_ATTR: false,
        FORCE_BODY: true, 
        ADD_ATTR: ['target'], // Ensures target is allowed if present
        ...config
    };

    const clean = window.DOMPurify.sanitize(dirtyHtml, defaultConfig);
    return new SafeHtml(clean);
}

/**
 * Helper to mark a string as trusted manually.
 * ⚠️ USE WITH EXTREME CAUTION.
 */
export function trust(str) {
    return new SafeHtml(str);
}

/**
 * Validates and sanitizes CSS for inline styles.
 */
export function sanitizeStyle(cssText) {
    if (!cssText) return '';
    const str = String(cssText).toLowerCase();
    
    const dangerousPatterns = [
        /javascript:/i,
        /expression\s*\(/i,
        /import/i,
        /@import/i,
        /behavior:/i,
        /binding:/i,
        /-moz-binding:/i
    ];
    
    for (const pattern of dangerousPatterns) {
        if (pattern.test(str)) {
            secLog.warn('Potentially unsafe CSS detected:', cssText);
            return '';
        }
    }
    
    return cssText;
}

/**
 * Safely constructs a data URL for images.
 */
export function createSafeImageDataUrl(base64Data, mimeType = 'image/png') {
    const allowedTypes = ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/svg+xml'];
    
    if (!allowedTypes.includes(mimeType.toLowerCase())) {
        secLog.error('Invalid image MIME type:', mimeType);
        return '';
    }
    
    if (!/^[A-Za-z0-9+/=]+$/.test(base64Data)) {
        secLog.error('Invalid base64 data');
        return '';
    }
    
    return `data:${mimeType};base64,${base64Data}`;
}

export const Security = {
    SafeHtml,
    escapeHtml,
    escapeAttr,
    isSafeUrl,
    sanitizeUrl,
    html,
    sanitize,
    trust,
    sanitizeStyle,
    createSafeImageDataUrl
};

export default Security;