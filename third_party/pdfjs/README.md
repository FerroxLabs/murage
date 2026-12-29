# PDF.js

The PDF preview in Files (`src/lib/pdf-document.ts`, `src/components/files/PdfView.tsx`)
draws pages with [PDF.js](https://github.com/mozilla/pdf.js), npm package
`pdfjs-dist`, pinned at exactly `6.5.438`. Licence: Apache-2.0 (see `LICENSE`).
Vite bundles these parts of it, unmodified, into the renderer:

- the reader, its worker and its drawing worker (`legacy/build`)
- the character maps in `cmaps` (`LICENSE_CMAPS`)
- the fonts FoxitSymbol and FoxitDingbats (`LICENSE_FOXIT`)
- the picture decoders `jbig2.wasm` and `openjpeg.wasm` (`LICENSE_JBIG2`,
  `LICENSE_PDFJS_JBIG2`, `LICENSE_OPENJPEG`, `LICENSE_PDFJS_OPENJPEG`)

The scripting part (`pdf.sandbox`, QuickJS), the viewer and the forms are not
bundled. Its optional packages for Node, `@napi-rs/canvas` and
`node-readable-to-web-readable-stream`, are kept out of the lock file by
`pnpm-workspace.yaml`.
