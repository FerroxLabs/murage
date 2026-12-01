# cloudflared release provenance

Murage stages the official `cloudflared` 2026.11.2 executable as a separate
process. The binaries come from Cloudflare's official GitHub release:

<https://github.com/cloudflare/cloudflared/releases/tag/2026.11.2>

`scripts/prepare-cloudflared.mjs` verifies these SHA-256 digests before an
executable can be staged:

| Murage target | Release asset | Release asset SHA-256 | Extracted executable SHA-256 |
| --- | --- | --- | --- |
| macOS arm64 | `cloudflared-darwin-arm64.tgz` | `f6d58eeec91ad1ec5fd1f7e4a587303772929b2625be5d24068033851c36ff55` | `8654fbdc9057f3e13e95f7892f417f8643113bee1b91ee2388fd0acb05210d55` |
| macOS x64 | `cloudflared-darwin-amd64.tgz` | `6153d9ec629174882a3adbff2f7dc5a24b4f3bdd7ccc38eaa84fba26eb890311` | `870dc2094f98befdd993c455234562be4eee51f8fca6e2e356df4579fa7e6766` |
| Linux x64 | `cloudflared-linux-amd64` | `56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf` | same as release asset |
| Linux arm64 (Cloud homes on Hetzner CAX) | `cloudflared-linux-arm64` | `04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281` | same as release asset |
| Windows x64 | `cloudflared-windows-amd64.exe` | `555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113` | same as release asset |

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
