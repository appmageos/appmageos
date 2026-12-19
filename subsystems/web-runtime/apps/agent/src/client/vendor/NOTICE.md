# Private highlighting resources

`highlight.js` and its theme are the existing unmodified AppMageOS vendor inputs,
relocated with their sole application consumer. The bundle header records
highlight.js 11.12.0, copyright Ivan Sagalaev and BSD-3-Clause licensing, plus
its original local bundling provenance. Preserve that header and the existing
license notices when updating. Upstream: https://github.com/highlightjs/highlight.js.
License reference: https://github.com/highlightjs/highlight.js/blob/main/LICENSE.

No vendor version or runtime dependency was upgraded during relocation. The
JavaScript bundle is byte-identical; the CSS gained only a final newline.
