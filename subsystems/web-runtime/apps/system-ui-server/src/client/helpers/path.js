/**
 * Client-side POSIX path utilities
 */
export const path = {
  dirname(p) {
    if (!p) return '.';
    // Remove trailing slashes
    let normalized = p.replace(/\/+$/, '');
    if (normalized === '') return '/';
    const lastIdx = normalized.lastIndexOf('/');
    if (lastIdx === -1) return '.';
    if (lastIdx === 0) return '/';
    return normalized.substring(0, lastIdx);
  },

  basename(p, ext) {
    if (!p) return '';
    let normalized = p.replace(/\/+$/, '');
    const lastIdx = normalized.lastIndexOf('/');
    let base = lastIdx === -1 ? normalized : normalized.substring(lastIdx + 1);
    if (ext && base.endsWith(ext)) {
      base = base.substring(0, base.length - ext.length);
    }
    return base;
  },

  extname(p) {
    if (!p) return '';
    const base = this.basename(p);
    const idx = base.lastIndexOf('.');
    if (idx === -1 || idx === 0) return '';
    return base.substring(idx);
  },

  join(...parts) {
    if (parts.length === 0) return '.';
    const joined = parts
      .map(part => {
        if (typeof part !== 'string') {
          throw new TypeError('Path segments must be strings');
        }
        return part;
      })
      .filter(part => part.length > 0)
      .join('/');

    return this.normalize(joined);
  },

  normalize(p) {
    if (!p) return '.';
    const isAbsolute = p.startsWith('/');
    const trailingSlash = p.endsWith('/');

    const segments = p.split('/').filter(Boolean);
    const resolved = [];

    for (const segment of segments) {
      if (segment === '.') continue;
      if (segment === '..') {
        if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
          resolved.pop();
        } else if (!isAbsolute) {
          resolved.push('..');
        }
      } else {
        resolved.push(segment);
      }
    }

    let result = resolved.join('/');
    if (isAbsolute) {
      result = '/' + result;
    }
    if (trailingSlash && result !== '/' && result !== '') {
      // Avoid doubling or adding slash if not appropriate
      if (!result.endsWith('/')) {
        result += '/';
      }
    }
    return result || '.';
  }
};
