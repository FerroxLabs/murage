# cloudflared release provenance

Murage stages the official `cloudflared` 2026.12.2 executable as a separate
process. The binaries come from Cloudflare's official GitHub release:

<https://github.com/cloudflare/cloudflared/releases/tag/2026.12.2>

`scripts/prepare-cloudflared.mjs` verifies these SHA-256 digests before an
executable can be staged:

| Murage target | Release asset | Release asset SHA-256 | Extracted executable SHA-256 |
| --- | --- | --- | --- |
| macOS arm64 | `cloudflared-darwin-arm64.tgz` | `9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3` | `fc141a98e7ea45a691b9c5b72fde614b1e5f17bf4ae3e499084a8da6d6595082` |
| macOS x64 | `cloudflared-darwin-amd64.tgz` | `f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97` | `9baf2bba0c2d8e7cf4e78e7a452cd69a045d4c02d4b46e2267d2bb8e5230bbe7` |
| Linux x64 | `cloudflared-linux-amd64` | `758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2` | same as release asset |
| Linux arm64 (Cloud homes on Hetzner CAX) | `cloudflared-linux-arm64` | `4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947` | same as release asset |
| Windows x64 | `cloudflared-windows-amd64.exe` | `6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264` | same as release asset |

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
