# Electron 43.8.1 -> 45.5.0 (1.0.24 RC14 bump); electron-builder 26.15.3 -> 26.18.0

Owner: q1024-bumpelectron (pins, code changes, witnesses). Packaged per-OS proof and release: MAIN.
Owner of the electron-builder 26.18.0 bump and its adapter fix: q1024-bumpbuilder. Owner of the elevate-helper/SAC policy:
win-sac-sign (scripts/windows-build-adapters.mjs); packaged Windows proof: MAIN.
electron-updater stays 6.8.11 (current).

## electron-builder 26.18.0 (q1024-bumpbuilder, on top of the 45.5.0 bump)
26.18.0 rewrites the NSIS elevate helper (app-builder-lib out/targets/nsis/nsisUtil.js CopyElevateHelper): `copied`/`copy()`
are gone. NsisTarget.buildAppPackage now archives appOutDir first, then elevateHelper.addToArchive stages elevate.exe, signs
it with signIf, 7za-appends it to the app package and queues a win-unpacked copy as a build-finalize task. The old adapter
read `helper.copied` and threw (TypeError at windows-build-adapters.mjs:67) on every Windows NSIS package.
Fix (scripts/windows-build-adapters.mjs prepareAppResources, the dormant controller-admitted driver path; see "Release path"
below for the shipped installer): when prepared, the pinned, verified elevate.exe is copied into
appOutDir/resources before afterPack (whose common policy signs it before the app freeze), so it is archived with the app
exactly as on 26.15.3. addToArchive is skipped for appOutDirs the adapter prepared; any other appOutDir keeps the builder's
own path, as the `copied` map did. A second prepare, or one after the builder already staged that appOutDir, is refused; a
builder without addToArchive/stagedUnpackedCopies fails closed. The SAC allowlist and win-sac-sign policy are unchanged
(on that path resources/elevate.exe stays the one enrolled upstream copy and the zip target packs it, as before).
Witness: windows-build-adapters.test.mjs "copies the enrolled elevation helper..." (real AppPackageHelper.packArch ->
NsisTarget.buildAppPackage -> addToArchive) and "leaves the builder's elevation helper path..." (unprepared appOutDir).
Release path (Option A, c02a2adc9c): release.yml/package-win.yml run `pnpm package:win` (stock electron-builder with
azureSignOptions + scripts/after-pack.mjs); they never load windows-signing-driver.mjs, and prepareAppResources has had no
caller since c02a2adc9c (same on base f56126ba3c). So in the shipped installer 26.18.0's stock path applies: elevate.exe
is staged, signed by the same azureSignOptions signIf as 26.15.3's copy() did, appended to the NSIS payload and copied into
win-unpacked after all targets. Differences vs 26.15.3: the zip artifact no longer carries resources/elevate.exe (only
used by the updater for per-machine installs; nsis is perMachine: false), and elevate.exe is not in
scripts/windows-sac-allowlist.json, so the SAC allowlist is unaffected. The adapter fix keeps the dormant driver path
correct for when controller-admitted signing is rewired (owner win-sac-sign/MAIN); wiring it is out of this lane's scope.
Other reviewed 26.15.3..26.18.0 diffs: windowsCodeSign/windowsSignToolManager move one log line; NsisTarget adds an
app-package cache key and pins installer-decodable 7z filters (#9983); the hooked executeMakensis,
computeScriptAndSignUninstaller, WineVmManager.exec, editWindowsResources and getNsisPluginsPath keep their signatures
(winPackager, resEdit, WineVm, toolsets/windows unchanged); LinuxTargetHelper stops quoting executableArgs (we set none).
The rewritten pnpm node-module collector packs the same 564 production modules for this project; only the hoisted pngjs
major flips (pixelmatch ^6 at the top, @jimp/js-png's ^7 nested), and nothing of ours imports pngjs directly.

## Pin sites moved
- package.json `electron` ^45.5.0, `electron-builder` pinned exactly "26.18.0" (the dispatch contract re-checks its digests).
- scripts/engine-versions.json: electron 45.5.0, electron-builder 26.18.0 row (engine-versions.test.mjs checks both).
- scripts/windows-builder-contract.mjs: 26.18.0 digests, re-checked against the published app-builder-lib 26.18.0 and
  builder-util 26.16.0 tarballs.
- scripts/windows-sac-allowlist.json: Electron rows from electron-v45.5.0-win32-x64.zip (SHA-256 20155c8b...9c69bd, matches
  the npm package's checksums.json). libEGL.dll, libGLESv2.dll (ANGLE is static from 44) and dxil.dll are no longer shipped and
  their rows are gone; electron_wer.dll is new (unsigned upstream, like ffmpeg/vulkan/swiftshader).
- scripts/release-gate/test-image.Dockerfile, scripts/fixtures/windows-builder-config.mjs, comments/docs naming the old pin.

## Breaking changes in 44 and 45 that touch our code
- 45 clipboard is Promise-based; availableFormats/readImage are gone (read() returns ClipboardItems).
  - electron/paste-menu-item.mjs used both (base lines 6-8) (TypeError, swallowed: file/image Paste never enabled). Now awaits read() (line 10).
  - electron/cloud-home-ipc.mjs:138 String(readText()) was "[object Promise]" (Use copied link broke). Now awaited.
  - electron/clipboard-write.mjs:25, electron/updater.mjs:75, electron/main.mjs (context menu, Copy Link, engine terminals):
    writes are awaited/caught so a rejected write is not reported as success or left unhandled.
- 45 getDisplayMedia is requested as "display-capture" with mediaTypes, not "media" with []:
  electron/app-permissions.mjs now admits display-capture for video only (same origin/top-frame rules; the intent guard still
  decides) and no longer treats "media" [] as screen capture.
- 45 sync safeStorage (isEncryptionAvailable/encryptString/decryptString) is deprecated, removed in 46. Still works in 45; used
  in browser-proxy-settings.mjs, cloud-home-store.mjs, cloud-link-handoff.mjs. Must move to the async API before Electron 46.
- 44 (so 45): app "select-client-certificate" now also fires for main-process `net` requests (webContents null) and, unhandled,
  presents the first matching platform client certificate (43 failed them). An earlier revision of this file wrongly marked it
  not applicable: having no app-level handler is the triggering condition (n4:11597). The updater (electron/updater.mjs) and
  Cloud Home (cloud-home-window.mjs) use net.fetch. electron/net-client-certificate.mjs (ported unchanged from
  q1024-bumpelectron44 67dbb42c28/78ca4798c9/8d5f25db83), a side-effect import at main.mjs start, continues those requests
  without a certificate; WebContents requests keep their own handlers. Witnessed on the real 45.5.0 runtime with a scratch NSS
  store (electron/electron44-client-cert.node-test.mjs; base behaviour sends the certificate).
- 45 download redirects: a download that gets a redirect from the Cloud session's protocol handler is never followed;
  will-download sees only the first URL and an empty MIME type and the item fails after the save dialog (43 followed it and
  showed the whole chain). cloud-home-window.mjs cloudDownloadAllowed refuses an item with no answer (n4:11597), witnessed on
  real 45.5.0 by cloud-home-real-electron.node-test.mjs (redirect-out row).
- 45 Menu has no clear() (never documented; 43/44 still had it). main.mjs ownerQuitMenu emptied the default application menu with
  menu.clear() to swap the Quit item for the owner-quit one, so every start on 45 threw "menu.clear is not a function" and took the
  startup-failure path (error box unpackaged, recovery screen packaged). The menu is now rebuilt with new Menu()/new MenuItem().
  Witnessed by starting the app from package.json main on real 45.5.0 (electron/electron44-client-cert.node-test.mjs, app row).
- Not applicable (checked): sandboxed preloads use no Buffer/setImmediate/events/timers/url; no isUnityRunning, contentTracing,
  Sec-Fetch-Dest on net.request, requestStorageAccessFor, nodeIntegrationInWorker/SubFrames
  (browser-surface.cjs:877 listens on webContents, never null), no ia32/armv7l targets, no libEGL/libGLESv2 swapping.
- 44 drops macOS 12. Native addons still build with -mmacosx-version-min=12.0, which loads on 13+.

## Native modules
All shipped addons are N-API (NAPI_VERSION 9); Electron 45.5.0 is Node 24.22.3, NODE_MODULE_VERSION 150, N-API 10.
No better-sqlite3; the server uses node:sqlite, which moves from SQLite 3.53.4 to 3.54.1 in the packaged app.

## Known gaps (Medium, not closed here)
- getUserMedia with chromeMediaSource "desktop" also arrives as display-capture ["video"] and does not pass the display intent
  guard; base had the same gap through media []. main.mjs context-menu/Copy Link/terminal clipboard wiring has no witness
  (helpers are witnessed). Sync safeStorage must move to the async API before Electron 46.

## Risks owed on real hosts
- macOS 12 users: electron-builder never writes minimumSystemVersion into latest-mac.yml, so 1.0.23 on macOS 12 would
  download 1.0.24 (Electron 45 needs macOS 13), which macOS refuses to launch. electron-builder.yml now names
  mac.minimumSystemVersion "13.0", and scripts/offline-update-metadata.mjs writes the Darwin form "22.0.0" into latest-mac.yml:
  the vendored electron-updater compares it with os.release(), the Darwin version on a Mac, so the macOS form "13.0" would not
  be valid semver and would let every Mac through. A Mac feed without a floor is refused; a zip is filed under latest-mac.yml
  only when the build made Mac targets, so the sealed Windows nsis+zip build writes latest.yml only (n4:11688).
  Witnesses: scripts/mac-update-floor.node-test.mjs, scripts/windows-zip-feed.node-test.mjs (ported from q1024-bumpelectron44).
- Packaged launch on macOS/Windows/Linux, Windows SAC signing with the new DLL set, NSIS install, the updater, notifications,
  the cloud-home window, and macOS file-paste via text/uri-list.
