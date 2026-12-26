# Bundled bot browser: upstream provenance and notices

The desktop application ships two separate components:

- **agent-browser 0.36.0**, official Vercel release executables (superseded for every shipped target by the omb.2 vendor builds below) from
  <https://github.com/vercel-labs/agent-browser/releases/tag/v0.36.0>.
  Its Apache-2.0 license is included as `agent-browser-LICENSE.txt`.
  The bundled axe-core code's upstream license and third-party notices are
  included as `LICENSE-axe-core.txt` and `LICENSE-axe-core-THIRD-PARTY.txt`.
  These files are copied from the same `v0.36.0` source tag; there is no
  root-level NOTICE in that tag.
- **Engine 0.36.0-omb.2 (macOS and Linux desktop targets), 0.36.0-omb.3 (Windows) and 0.38.1-omb.2 (Cloud home, Linux)** are Ferrox Labs
  vendor builds. The macOS and Linux engine executables are no longer the official Vercel bytes: they are
  built from the exact upstream source (v0.36.0 commit `eb05921bad874cd2a1b4fa5d1149f1ed26576cae`; v0.38.1
  commit `aff6125c023b810ea3f2e5deec5379e9a4270bdc`) plus the reviewed `murage-control-token` patch
  (`patches/murage-control-token.fix1.patch`, and its v0.38.1 port `patches/murage-control-token.v0381.patch`).
  Windows applies `agent-browser-windows-stdio.patch` first, then the control-token patch; the order is
  pinned in `scripts/build-browser-vendor.mjs`. The stdio patch was cut for omb.1, so the build stamps its
  own vendor version (`0.36.0-omb.3` for Windows) over the patch's package version in `Cargo.toml` and
  `Cargo.lock`; the Windows executable therefore prints `agent-browser 0.36.0-omb.3`, which is what Murage's
  launch check requires. The vendor smoke runs that same comparison against the pinned asset version.
  Windows applies a third patch last, `patches/murage-windows-no-console.patch` (revision omb.3): the engine's
  daemon runs without a console, so each console-program child it starts (the browser, ffmpeg, aws, the engine
  itself) opened a console window; the patch passes `CREATE_NO_WINDOW` on those spawns. It modifies
  `cli/src/native/cdp/chrome.rs`, `cli/src/native/cdp/lightpanda.rs`, `cli/src/native/recording.rs`,
  `cli/src/native/providers.rs`, `cli/src/native/stream/dashboard.rs`, `cli/src/native/stream/chat.rs`,
  `cli/src/native/webdriver/appium.rs` and `cli/src/native/mod.rs`, and adds `cli/src/native/no_console.rs`.
  **Modification notice (Apache-2.0 section 4(b))**: the `murage-control-token` patch modifies
  `cli/src/connection.rs`, `cli/src/native/daemon.rs`, `cli/src/native/mod.rs`,
  `cli/src/native/stream/*.rs` and `cli/src/native/actions.rs`, adds `cli/src/native/control_token.rs`, and
  changes `cli/Cargo.toml`/`Cargo.lock` (dependency additions, locked). It makes the engine's local ports
  (the daemon's Windows TCP port and the stream port's `/api/status`, `/api/command` and WebSocket) require a
  per-launch secret from Murage, and bounds every daemon line and deadline. Each patched file carries its
  modification notice; the original Apache and axe notices remain unchanged. The vendor builds pin the
  source archive, every patch digest, Rust 1.97.1 and pnpm 11.1.3, build the real upstream dashboard, and
  publish an executable digest plus `provenance.json` per asset at
  <https://github.com/FerroxLabs/murage/releases> (tags `browser-engine-v0.36.0-omb.2`,
  `browser-engine-v0.36.0-omb.3` (Windows only), `browser-engine-v0.38.1-omb.2`). Vendor bytes are unsigned; Murage packaging verifies the pinned SHA-256
  and then applies Ferrox Labs' Developer ID signature and notarization on macOS. Pin gate:
  `scripts/build-browser-vendor.mjs` refuses to build unless this notice is present.
- **Engine 0.45.0-omb.1 (every desktop target and the Cloud home, one revision)** is the same Ferrox Labs vendor build
  moved to upstream v0.45.0 (commit `f0a98351ec920bd826b22c98dacf8414f04b9832`). Every target applies
  `patches/murage-control-token.v0450.patch` (the fix1 control-token patch rebased: it keeps upstream's
  sent/outcome-unknown retry split and the #2134 close ordering, and moves the token gate into `bind_listener`);
  Windows then applies `patches/murage-windows-no-console.v0450.patch`, which also passes `CREATE_NO_WINDOW` on
  upstream's own Chrome spawn (`cli/src/native/cdp/windows_process.rs`, `CreateProcessW`). The stdio patch is
  dropped: v0.45.0 carries the same fix upstream (`prevent_stdio_handle_inheritance` in `cli/src/connection.rs`).
  Every target then applies `patches/murage-no-chrome-advisory.v0450.patch`: upstream 0.45 fetches a Google
  Chrome-release feed on every browser launch (`cli/src/browser_security.rs`); the patch makes that request opt-in
  (`AGENT_BROWSER_CHROME_ADVISORY=1`), so the engine makes no network request of its own.
  Nothing stamps the package version, so every target prints `agent-browser 0.45.0`. The linux-x64 asset builds
  in the glibc 2.28 floor image, where the static upstream dashboard is built with `next build --webpack`
  (Next 16 ships no native swc for that glibc). Assets: tag `browser-engine-v0.45.0-omb.1`.
- **Engine 0.45.1-omb.2 is prepared, not shipped.** The `0.45.1` set in `scripts/build-browser-vendor.mjs` is upstream
  v0.45.1 (commit `d0f06133e8e30f699c6ac7d435e4dd04c899beea`) with the same three changes rebased:
  `patches/murage-control-token.v0451.patch`, `patches/murage-windows-no-console.v0451.patch` (Windows) and
  `patches/murage-no-chrome-advisory.v0451.patch`. Every target then applies
  `patches/murage-session-file-name.v0451.patch` (`cli/src/native/state.rs` and one help line in `cli/src/output.rs`):
  upstream 0.45.1 saves a session as `v2@.<name>.<id>` and skips a 0.45.0 file whose name holds a hyphen, which every
  Murage session name does; the patch keeps 0.45.0's `<name>-<id>`, so either engine finds what the other saved.
  Upstream made the change because `--restore auth` also took a file saved for `auth-admin`. Murage's session names
  have fixed lengths and none is another one followed by a hyphen, so that cannot happen here
  (`server/browser-restore-store.test.ts`). `state clear <name>` stays as strict as upstream's. The 0.45.1-omb.1 files
  were built without this patch and were never published.
- **Windows exception: agent-browser 0.36.0-omb.1** is an OpenMausBot vendor
  build, not an official or unmodified Vercel executable. It starts from exact
  v0.36.0 commit `eb05921bad874cd2a1b4fa5d1149f1ed26576cae` and carries only
  the Windows handle-inheritance fix contributed by `holny` in upstream
  [PR1781](https://github.com/vercel-labs/agent-browser/pull/1781), commit
  `81a98c349d04195396ffae6898bd375ad64280de`. The separate MCP output-reader
  rewrite is deliberately excluded. `agent-browser-windows-stdio.patch`
  includes the exact changes and modification notices, plus package-version
  metadata; dependency versions remain locked. The original Apache and axe
  notices remain unchanged. `scripts/build-windows-browser-vendor.mjs` pins
  the source archive, patch, Rust 1.97.1, pnpm 11.1.3 and Windows GNU target,
  builds the real upstream dashboard, and emits executable and build-input
  digests in `provenance.json`. Native Windows cold-start and close/reopen
  checks are required before those executable bytes are published and pinned.
- **Chromium Headless Shell 158.0.8127.107**, Google's official
  `chrome-headless-shell` assets published through Chrome for Testing:
  <https://googlechromelabs.github.io/chrome-for-testing/158.0.8127.107.json>.
  The complete archive tree is retained, including `ABOUT` and
  `LICENSE.headless_shell`. The latter includes the Chromium BSD notice
  (including its binary-redistribution conditions) and the complete
  target-specific third-party license texts generated by Chromium's build.
  Source and license-generation rule:
  <https://github.com/chromium/chromium/blob/158.0.8127.107/headless/BUILD.gn>.

The bundled browser is the headless automation build, **not the full Google
Chrome distribution**. In particular, it does not bundle the proprietary
Widevine content-decryption module. The Apache-2.0 license in the
Chrome-for-Testing dashboard repository does not license Chrome executables;
we do not use it as the browser's license. Upstream's ABOUT notice and its
Chrome terms reference are retained without modification:
<https://www.google.com/chrome/terms/>.

All four archive sizes and SHA-256 digests were calculated from the vendor
downloads on 2026-09-07 and pinned in `server/browser-bundle-release.ts`.
Engine asset pins are reused from `server/browser-engine-release.ts`.
Preparation checks the exact archive bytes on every run, including cached
downloads, then records a complete file/symlink inventory. Missing, modified,
or incomplete staged resources fail the pre-signing package check.

Archives and extracted binaries are generated build output, not git content.
Set `MURAGE_BROWSER_ARCHIVE_DIR` (or the older `OMB_BROWSER_ARCHIVE_DIR`) to a directory of reviewed vendor assets for an
offline build; cached bytes are still verified. Browser dependencies are
updated through reviewed OpenMausBot releases, not a silent browser updater.

On macOS, release signing applies OpenMausBot's Developer ID to native
executables and libraries after validating the upstream bytes. The original
notices remain intact. Packaged browser profiles, cookies and downloads are
never included here; those belong in the user's isolated bot data directory.

Google, Chromium and Vercel are their owners' names; their inclusion does not
imply endorsement of OpenMausBot. This provenance record is not legal advice
or a replacement for the included upstream licenses.

## OMB4 ownership source candidate

`patches/murage-window-ownership.patch` adds mandatory launch ownership, close-only maintenance, and held-child shutdown on top of the omb.3 patch stack. Its modification notices identify the changed Rust files. It is a review candidate: executable versions, release tags, build sets and asset pins remain unchanged until the native proofs and promotion in S2 section 15.5 pass. See [OMB4 verification](OMB4-VERIFICATION.md) for the ownership references and outstanding native rows.
