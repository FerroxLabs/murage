# Baileys

Murage links a local WhatsApp Web multi-device session through
[Baileys](https://github.com/WhiskeySockets/Baileys), npm package `baileys`,
pinned at exactly `7.3.0`. Advisory review is a release gate; see
`ADVISORY.md` and `advisory.json`. Licence: MIT, Copyright (c) 2025 Rajeh Taher /
WhiskeySockets (see `LICENSE`).

Baileys depends on `libsignal` 7.0.1 and `baileys-core` 0.6.1 (WebAssembly), both
MIT. Up to 1.0.27 Murage shipped `libsignal` 6.0.0, which was GPL-3.0.

Baileys is staged unmodified into `server/node_modules` by
`scripts/stage-whatsapp-runtime.mjs`. Upstream disclaimer, quoted:

> This project is not affiliated, associated, authorized, endorsed by, or in
> any way officially connected with WhatsApp or any of its subsidiaries or its
> affiliates.
