# cloudflared release provenance

Murage stages the official `cloudflared` 2026.12.0 executable as a separate
process. The binaries come from Cloudflare's official GitHub release:

<https://github.com/cloudflare/cloudflared/releases/tag/2026.12.0>

`scripts/prepare-cloudflared.mjs` verifies these SHA-256 digests before an
executable can be staged:

| Murage target | Release asset | Release asset SHA-256 | Extracted executable SHA-256 |
| --- | --- | --- | --- |
| macOS arm64 | `cloudflared-darwin-arm64.tgz` | `898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60` | `95b34a85e06aa1d11e3b62fc305fa41078f33db0774f9c6ef5a298f52b1ba9dc` |
| macOS x64 | `cloudflared-darwin-amd64.tgz` | `09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7` | `0a36e20797f48bf8db09baa95a99a5f1293ebdc027b46ad9bc82b3166e0d791b` |
| Linux x64 | `cloudflared-linux-amd64` | `55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef` | same as release asset |
| Linux arm64 (Cloud homes on Hetzner CAX) | `cloudflared-linux-arm64` | `113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373` | same as release asset |
| Windows x64 | `cloudflared-windows-amd64.exe` | `d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba` | same as release asset |

The staged executables are generated build output and are intentionally not
checked into git. Set `MURAGE_CLOUDFLARED_ARCHIVE_DIR` to a directory containing
the exact official release assets to prepare a package from a reviewed local
download. Otherwise the preparation script downloads them from the release URL
above.

The macOS release process applies Murage's Developer ID signature to the
staged executable as part of signing the app bundle. It verifies the unsigned
upstream digest before that necessary packaging change, then verifies the
nested signature, signing team, and architecture before notarization. Linux
and Windows packages retain the exact reviewed upstream executable bytes.

cloudflared is licensed under Apache License 2.0. The distribution includes a
separately named copy of the complete Apache 2.0 text at
`resources/licenses/cloudflared-LICENSE.txt`.
