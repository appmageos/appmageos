// framework/client/core/Logger.js

const LOG_LEVELS = Object.freeze({
    DEBUG: 10,
    INFO: 20,
    WARN: 30,
    ERROR: 40,
    NONE: 50,
});

export class Logger {
  get log() { return (typeof window !== "undefined" && window.Logger) ? new window.Logger("Logger") : console; }
    static _sinks = new Set();
    static _telemetryForwarder = null;

    /**
     * Register a global client-side log sink: (record) => void
     * @param {Function} sink
     */
    static addSink(sink) {
        if (typeof sink === "function") {
            Logger._sinks.add(sink);
            return () => Logger.removeSink(sink);
        }
        return () => {};
    }

    /**
     * Remove a registered client log sink
     * @param {Function} sink
     */
    static removeSink(sink) {
        Logger._sinks.delete(sink);
    }

    /**
     * Set a telemetry forwarder function to dispatch client events/errors to server
     * @param {Function|null} forwarder
     */
    static setTelemetryForwarder(forwarder) {
        Logger._telemetryForwarder = typeof forwarder === "function" ? forwarder : null;
    }

    constructor(moduleName, appClient) {
        this.moduleName = moduleName;
        this.appClient = appClient; // Store the ApplicationClient instance
        this.localStorageKey = "logLevel";
        this.logLevel = this.getLogLevel(); // Get initial log level
        this.colorStyles = this.getColorStyles(); // Get color styles

        // Create a proxy to intercept method calls
        return new Proxy(this, {
            get(target, propKey, receiver) {
                if (['info', 'warn', 'error', 'debug'].includes(propKey)) {
                    const level = propKey.toUpperCase();
                    if (LOG_LEVELS[level] >= LOG_LEVELS[target.logLevel]) {
                        // Return the actual bound method
                        return Reflect.get(target, `_${propKey}`, receiver).bind(target);
                    } else {
                        return () => { }; // Return a no-op function
                    }
                }
                // For other properties, return them directly
                return Reflect.get(target, propKey, receiver);
            }
        });
    }

    getLogLevel() {
        try {
            if (typeof localStorage !== "undefined") {
                const storedLevel = localStorage.getItem(this.localStorageKey);
                if (storedLevel && LOG_LEVELS[storedLevel.toUpperCase()] !== undefined) {
                    return storedLevel.toUpperCase();
                }
            }
        } catch (error) {
            // Fallback gracefully
        }
        return 'INFO'; // Default log level
    }

    setLogLevel(level) {
        const upperLevel = level.toUpperCase();
        if (LOG_LEVELS[upperLevel] !== undefined) {
            this.logLevel = upperLevel;
            try {
                if (typeof localStorage !== "undefined") {
                    localStorage.setItem(this.localStorageKey, this.logLevel);
                }
            } catch (error) {}
            this._info(`Log level set to ${this.logLevel}`);
        }
    }

    getColorStyles() {
        if (typeof document !== "undefined" && document.documentElement) {
            const rootStyles = getComputedStyle(document.documentElement);
            return {
                info: `color: ${rootStyles.getPropertyValue('--bs-info')?.trim() || '#0dcaf0'};`,
                warn: `color: ${rootStyles.getPropertyValue('--bs-warning')?.trim() || '#ffc107'};`,
                error: `color: ${rootStyles.getPropertyValue('--bs-danger')?.trim() || '#dc3545'};`,
                debug: `color: ${rootStyles.getPropertyValue('--bs-secondary')?.trim() || '#6c757d'};`,
            };
        }
        return {
            info: 'color: #0dcaf0;',
            warn: 'color: var(--os-warning);',
            error: 'color: var(--os-danger);',
            debug: 'color: #6c757d;',
        };
    }

    _dispatch(level, args) {
        const record = {
            timestamp: new Date().toISOString(),
            level,
            moduleName: this.moduleName,
            component: this.moduleName,
            args: args.map(a => (a instanceof Error ? { message: a.message, stack: a.stack } : a))
        };

        for (const sink of Logger._sinks) {
            try { sink(record); } catch {}
        }

        if (Logger._telemetryForwarder && (level === "error" || level === "warn")) {
            try { Logger._telemetryForwarder(record); } catch {}
        }
    }

    static getLogger(moduleName = "Client") {
        return new Logger(moduleName);
    }

    _info(...args) {
        console.log(`%c[INFO] [${this.moduleName}]`, this.colorStyles.info, ...args);
        this._dispatch("info", args);
    }

    _warn(...args) {
        console.warn(`%c[WARN] [${this.moduleName}]`, this.colorStyles.warn, ...args);
        this._dispatch("warn", args);
    }

    _error(...args) {
        console.error(`%c[ERROR] [${this.moduleName}]`, this.colorStyles.error, ...args);
        this._dispatch("error", args);
    }

    _debug(...args) {
        console.debug(`%c[DEBUG] [${this.moduleName}]`, this.colorStyles.debug, ...args);
        this._dispatch("debug", args);
    }
}

if (typeof window !== "undefined") {
    window.Logger = Logger;
}