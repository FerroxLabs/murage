# Computer use & browser use in Murage

Decision doc, 2026-08-12 (handover section added 2026-11-21). How bots in Murage get local computer use and
browser use. macOS and packaged Ubuntu x64 builds use an out-of-the-box,
release-pinned provider; source/dev Ubuntu may use a separately installed provider. Based
on a survey of OSS chat-app MCP hosts, macOS control servers,
browser-automation stacks, and the local `cua` / `axstream` code on this
machine.

## TL;DR architecture

```text
Electron main process
├── CUA host  ──spawns──▶  cua-driver (bundled on macOS and packaged Ubuntu x64)
│     platform permission boundary               │ unix socket (private)
├── WebContentsView pool (embedded browser, persist: partitions per bot)
│     driven via webContents.debugger (CDP) — zero-install browser use
└── server/ harness (drivers spawn agent CLIs with --mcp-config)
      ├── computer-proxy-local.ts  ──▶ forwards MCP tool calls to driver socket
      └── computer-proxy.ts (existing) ──▶ remote/cloud box
```

- **Plugins = MCP servers over stdio.** The Plugins panel toggles which MCP
  servers get injected into each bot's `--mcp-config`. Same pattern as Claude
  Desktop / Cherry Studio / LibreChat.
- **Local desktop use = `cua-driver`**. Mac, Windows and Linux X11 bundle 0.87.0 and the previous 0.73.7 driver.
  On Mac and Windows, Murage tries the previous driver after startup failure and cleanup.
  On Linux X11, startup failure shows an error. A running driver switches to the
  previous version when an action requires it.
  Murage checks older calls against their original argument lists before translating them.
  For example, pass Shift+Enter as `keys: ["shift", "enter"]` to `hotkey`. A separate
  `modifiers` field or a single key results in an error without pressing anything.
  On Windows, setting a browser field with `set_value` can leave focus in a different
  field. Murage blocks Enter, including shortcuts and typed line breaks, in that window.
  Enter sent to just the process is also blocked while any of its windows has a hold.
  To use a field, left-click it in the same window with `delivery_mode: "foreground"`
  first. The default background click, a refused click, an error
  or a suspected no-op leaves the hold in place. Closing the window or ending the
  turn also clears its hold. To open a web address, use `launch_app` with `urls`
  through the usual screen controls.
  Tools that require the previous version, including zoom and cursor themes, switch back
  for the rest of the run. If another turn uses the same driver, Murage refuses the
  switch so that turn can keep working. Try again when the other turn finishes.
  The Windows Local control card shows the running driver version.
  A restarted driver needs a fresh window read. There is no startup download.
  For computer tools, Murage interprets plain decimal and `true` or `false` text
  according to each tool's numeric and boolean fields. Text fields such as the
  content of `type_text` stay text. If a window ID and process ID do not match an
  open window, call `list_windows` again.
  A screen action that takes an element token can use one from the latest look in
  the same turn and driver connection. If a token sent on its own is out of date,
  use `get_window_state` to look at the window again before acting. Murage checks
  the window and its permissions for every action and checks the title on the
  first input after a look. Typing can change a document title while another token
  from that look still works.
  The first input after taking or regaining control needs a fresh look
  with `screen_view`. Fuigo can find its mounted screen tools with one `search_tool`
  call using query `computer` and limit `40`, then reuse the returned inputs.
  Windows and Linux X11 use the Murage-modified drag implementation. The Windows build
  signs its driver with the app publisher and pins the signed bytes in the application manifest.
  The Linux 0.84.1 compatibility bundle and the managed images remain unchanged.
  Wayland local control remains unavailable.
  NOT Swift — the Swift file everyone remembers
  (`examples/embedded-host-macos/ExampleAgentHarness.swift`) is a 165-line
  reference host showing the embedding pattern, not the driver.
- **Browser use = the app's own Chromium first.** Electron *is* Chromium;
  embed pages in `WebContentsView` and drive them via the built-in
  `webContents.debugger` CDP transport. No Chrome dependency, no 281MB
  Playwright download, and the user watches the bot browse inside the chat.

## Local desktop use: CUA only — Electron owns the driver lifecycle

Stop answers the owner immediately. On macOS, Windows and Linux, the host
broker keeps a cancelled action's connection and exclusive input claim for
150 ms after the driver answers so it can release keys and mouse buttons.
Quit and updates drain the same work. A driver restart waits for any time
left in that interval.

**Decision (Milind, 2026-08-12): CUA is the ONLY local desktop-control provider.
No cliclick, no robotjs/nut.js, no Python computer-server, no fallbacks.**
All local desktop-control and input actions go through the validated
`cua-driver` binary. Linux screen preview uses the supported Xorg or
user-initiated XDG portal capture path and is not a control provider. This rule
does not replace remote/cloud boxes or the isolated Local VM provider. Local
alternatives evaluated and rejected:

On local X11, Stop returns immediately. A private display connection
pairs background button and key events from the supervised driver.
On cancellation or driver exit Murage sends any missing release to the
original window. It never uses the physical keyboard or pointer state
for this cleanup. Foreground and Wayland input stay with the driver.

The Linux build compiles a small display adapter for the driver only.
It keeps the original display environment for apps the driver launches.
The private connection uses regular X11 image transfers instead of shared
memory. Remote displays and installations without the adapter retain the
driver's normal behavior.

The Ubuntu GNOME beta uses the same official CUA provider with the Phase 5
supply-chain contract tracked in [#113](https://github.com/milind-soni/Murage/issues/113): pinned archive
and inner hashes, exact archive allowlist, outside-ASAR resources, full notices/SBOM, no runtime download/update,
and fail-closed packaged discovery. Electron still owns a private embedded daemon/socket, and the harness only
receives the validated MCP proxy contract. Xorg is tracked in [#79](https://github.com/milind-soni/Murage/issues/79);
GNOME/Wayland additionally requires WinRects v8 plus the exact Cua health-report contract tracked in
[#109](https://github.com/milind-soni/Murage/issues/109).

| Option | Verdict |
| --- | --- |
| cua `computer-server` (Python/FastAPI) | ✗ 200MB+ frozen Python, second TCC prompt under wrong identity |
| axstream / cliclick / robotjs-class | ✗ rejected — CUA-only policy |
| **cua-driver binary, embedded mode** | ✓ THE provider: one contract, 20+ tools, its own stdio MCP proxy + socket daemon + TS SDK (`@trycua/cua-driver`), agent-cursor overlay, permission tooling |

### Sharing the local screen

Murage takes the shared screen lock when a bot first sends input or changes an app or window.
Lists and read-only views leave the screen free. Other Murage bots wait their turn.
On every handoff, even without a wait, Murage discards input chosen before the bot took
control. Select the window with `bring_to_front`, then call `get_window_state`. In a new
model reply, copy the returned `screen_view` into the first input, even when opening a URL
with `launch_app`. Window and keyboard actions must target the window you just read.
If the app has several windows, include `window_id` with the key press. Both the text and
`structuredContent.screen_view` carry the same value. Murage rejects stale input before
its per-action approval card and removes the field before sending input to the driver.
When a refused input names a window, Murage reads it under the lock if the look needs no approval.
The reply says what happened and includes the current window and a new `screen_view`.
Check that the action still fits before repeating it in a new reply. Murage never replays it.
If there is no view, call `get_window_state` before acting.
Later actions on that lease work as usual. After Continue, read the window you want to use.
Then every first input needs that `screen_view`, also `bring_to_front` and opening an app by name.
If the sign-in dialog closed, read the main window and use its new `screen_view`.
A new title on the same window is fine once read. On Windows, a browser value write
still requires a foreground click before Enter, even across a pause.
If Fuigo or Take the Wheel already has control, the chat tells you who is using the screen.
Try again after the other program finishes. Taking control back pauses input. Handing it
back checks the lock again. Stop and turn completion return control after any action in progress ends.
The lock is per system account and requires a local home folder. Linux needs util-linux (flock).
Leave the lock file in place, even after a crash. Only an open handle holds the lock.

### The rules (from `cua/libs/cua-driver/rust/Skills/cua-driver/EMBEDDING.md` — read it end to end)

1. **Spawn from the Electron main process, never from the server/gateway
   layer.** macOS TCC attributes a spawned child to its "responsible process".
   Spawned from Electron main → the grant is Murage's, users see ONE
   prompt named Murage, and the bundled driver inherits it. Spawned from
   a Node gateway/daemon → the identity silently becomes the gateway's and
   `check_permissions` cannot detect the misattribution. The harness must ask
   Electron main for the driver socket path over IPC, not spawn the driver.
2. Use `EmbeddedCuaDriverHost` from `@trycua/cua-driver`
   (`libs/cua-driver/typescript/src/embedded.ts`, Electron helpers in
   `src/electron.ts`: `requestMacOSPermissions`, `hasRequiredMacOSPermissions`,
   `openMacOSScreenRecordingSettings`). Working reference:
   `typescript/test/electron-main-fixture.mjs`.
3. Env: `CUA_DRIVER_EMBEDDED=1` (exact value) + `CUA_DRIVER_HOST_BUNDLE_ID`.
   Permission mode `standard`.
4. Lifecycle: defer `before-quit` until `await embedded.stop()`; after a TCC
   grant change, destroy clients → `restart()` → reconnect (macOS caches TCC
   per process).

### macOS packaging target

- Ship the binary at `Murage.app/Contents/Resources/cua-driver`,
  **outside the ASAR**, executable bit preserved (electron-builder
  `extraResources`).
- **Re-sign it with our Team ID** before signing + notarizing the app (the
  installed copy is signed by trycua `YCK386LBJ7`). Biggest new build step.
- Info.plist: `NSAccessibilityUsageDescription`,
  `NSScreenCaptureUsageDescription` (mirror `/Applications/CuaDriver.app`'s
  strings).
- Onboarding: check → explain in-app → deep-link Settings panes
  (`x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`
  and `?Privacy_ScreenCapture`). Expect macOS 15's ~monthly screen-recording
  re-prompt; the `persistent-content-capture` entitlement is Apple-gated and
  not realistically available to us.

### MCP exposure: the official `cua-driver mcp` proxy (no custom proxy)

Do NOT hand-roll a socket proxy. The driver ships its own stdio MCP proxy:

```
cua-driver mcp --socket ~/Library/Caches/cua-driver/cua-driver.sock  # standalone (attaches to running daemon)
cua-driver mcp --embedded --socket <path>   # embedded (host-owned daemon)
```

It speaks line-delimited JSON-RPC 2.0 on stdin/stdout, executes nothing
itself, and forwards to the host-owned daemon. Verified round-trip against the
installed `CuaDriver.app` binary:
`tools/call get_screen_size` → `{"width":1512,"height":982,"scale_factor":1}`.

So the harness just adds one entry to a bot's `--mcp-config`:

```jsonc
{ "mcpServers": { "computer": {
    "command": "<cua-driver binary>",
    "args": ["mcp", "--embedded", "--socket", "<socketPath>"],
    "env": { "CUA_DRIVER_EMBEDDED": "1", "CUA_DRIVER_HOST_BUNDLE_ID": "com.opengrokbot.app" }
} } }
```

Electron main writes that descriptor to
`<userData>/cua-connection.json` (see `electron/cua.mjs`); the harness reads
it and injects the block. The driver's own non-idempotent-action safety and
the `ax → ax_fg → cgevent → cgevent_fg → cgevent_hid` delivery ladder
(background pid-addressed input first — does not steal the user's cursor) are
handled inside the binary; the host adds nothing.

Driver tool surface (per `cua-driver list-tools`): start_session, click,
double_click, right_click, drag, scroll, type_text, press_key, hotkey,
move_cursor, get_window_state, get_desktop_state,
list_windows, list_apps, launch_app, bring_to_front, check_permissions,
get_screen_size, zoom. There is no screenshot tool: get_desktop_state
returns the screenshot. AX element paths are preferred over pixel
coordinates and work on backgrounded/hidden windows.

### Policy: CUA is the only computer-use path

No axstream, no cliclick, no robotjs/nut.js, no Python computer-server. If a
capability is missing (e.g. OCR-anchored clicking, macro record/replay), it is
added to cua-driver upstream or requested as a driver tool — never bolted on
beside it. This keeps one TCC identity, one binary to sign/notarize, and one
behavior contract.

## Browser use: three tiers

1. **Default, zero setup: embedded browser.** `WebContentsView` inside the
   chat UI, `persist:bot-<id>` session partitions (logins survive restarts,
   per-bot isolation), normalized Chrome UA. Drive via `webContents.debugger`
   (built-in CDP: `Input.*`, `Runtime.*`, `Page.*`,
   `Accessibility.getFullAXTree` for playwright-mcp-style snapshot refs) +
   `capturePage()` for vision. User can grab the mouse mid-task for logins /
   CAPTCHAs, then hand back. Known limit: Google OAuth blocks embedded
   webviews — route Google-account flows to tier 2/3.
2. **Opt-in "use my real Chrome": extension bridge.** Chrome 136+ killed
   `--remote-debugging-port` on the default profile (do NOT build the old
   CDP-relaunch flow). The surviving path is playwright-mcp `--extension`
   mode (or Browser MCP) + the Web Store "Playwright Extension" — drives the
   user's logged-in tabs via `chrome.debugger`. Requires an extension install,
   so opt-in only.
3. **Opt-in power tier: bundled `@playwright/mcp`** launching system Chrome
   (`--browser chrome`, its default — no download when Chrome exists),
   persistent profile dir so logins stick. Optionally chrome-devtools-mcp for
   perf/Lighthouse/network tasks.

Skip browser-use (Python; wants to own the agent loop; even their own desktop
app doesn't embed it).

## Screen use during browser turns

The selected browser handles web pages. When a site blocks automation or a
browser tool reports a missing tab twice, the bot stops and asks the owner to
complete the step in that browser. The Browser panel uses Take over. The
Murage for Chrome extension uses Pause in its side panel. A disconnected
owner browser shows its Connect or Authorize card on the first browser call.
A failed built-in browser check offers the existing browser retry.

The screen is the fallback. While the turn's browser works, browser windows are
closed to the screen tools and hidden from their lists. They open for the rest
of the turn when the turn has no working browser: none selected, not connected,
waiting for Allow in Chrome, stopped, or a browser that broke down under a call:
it did not start, lost its connection, never answered, or its tab or element is
gone. That is a short list in `opensScreen`; every other answer of a browser tool
keeps them closed, also one Murage does not know: the owner's own No, a card
still waiting for them, a paused task, a site set to Never, a page they hold. At No limits browser
windows are open. The owner's Stop of a chat's browser work closes them at every
level, for the running turn and for routines and hand-offs from that chat, until
the owner writes there again or presses Start again. Turning a browser off or on or
changing its mode does not end it. A browser's file dialog counts as
that browser. Murage's own window, a browser window that shows Murage's page and
a window that cannot be identified stay closed at every level (`server/screen-bind.ts`, `screenVerdict`).
Window lists put normal windows on the current screen first. If only a small browser bar appears, open or enlarge a browser window and list the windows again.
Screen steps in a browser use the same consent and approvals as in any app.
On Auto, Murage asks for consent before the first screen action
when the bot needs that consent. The stored answer applies to later actions.

## Chat during a routine

An owner chat in a separate folder can start while a routine uses the bot’s own browser.
A browser step says when the browser is busy. Try it again once the routine finishes.
A computer, the owner’s Chrome, extra project folders and earlier waiters keep the usual order.
If the routine is waiting for you, answer its card so it can finish and the chat can start.

## Rollout order

1. `computer-proxy-local.ts` + spawn `cua-driver mcp` directly from Electron
   main in dev (unsigned dev builds inherit the terminal/Electron grant).
2. Permission onboarding UI (Plugins panel → "Computer" plugin card: status,
   grant buttons, deep links).
3. Embedded browser pane + a minimal CDP toolset (navigate / snapshot /
   click-ref / type / screenshot) exposed as the "Browser" plugin.
4. Packaging: extraResources + re-sign + notarize; wire
   `EmbeddedCuaDriverHost` for production.
5. Later: axstream-style macro teach/replay, extension bridge, playwright-mcp
   tier.
