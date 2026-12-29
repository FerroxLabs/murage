# Inter

`src/assets/fonts/inter-latin-variable.woff2` is Inter 4.001 (variable: weight
100 to 900 and optical size), from https://github.com/rsms/inter, cut down to
the Latin letters, punctuation, arrows and symbols the font has for them, with
its default features and tabular figures. Other scripts use the system's font.

Made with fonttools (`pyftsubset`, WOFF2) from
`scripts/sidepanel-mock/fonts/Inter-Variable.ttf`.

SHA-256: a20da8f8018340b480d0c106065fdda146c89b26e62ed2ee424dc4aa02dd1905

The interface font of the app (`@font-face` in `src/styles.css`). Bundled
rather than loaded at runtime, because the desktop app has to work offline.

Copyright 2020 The Inter Project Authors. Licensed under the SIL Open Font
License, Version 1.1; see OFL.txt in this directory.
