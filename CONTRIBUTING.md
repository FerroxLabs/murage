# Contributing to Murage

Thanks for wanting to help — community PRs have already shipped in this repo, and more are welcome.
This file tells you how to get a working dev setup, what the codebase expects from a change, and what
makes a PR easy to merge. Read it once before opening anything; it's short on purpose.

## Ground rules

- **Small, focused PRs.** One concern per PR. A PR that ports a platform *and* adds a feature *and*
  refactors will be asked to split. Big changes: open an issue first and agree on the approach.
- **Match the altitude.** This codebase is deliberately small and direct — plain Node, no frameworks
  on the server, one store, one event bus. Don't introduce a dependency where thirty lines of code
  will do. New runtime dependencies need a reason in the PR description.
- **Keep it green.** `pnpm typecheck && pnpm test` must pass. Server changes need tests (see below).
- **UI changes need screenshots.** Before/after images in the PR body; video for anything animated.
  Match the existing palette and tone in [`src/styles.css`](src/styles.css).

## Dev setup

Requirements: **Node 24+**, **pnpm**, and for actually chatting with a bot, at least one agent CLI
([`claude`](https://claude.com/claude-code) or [`codex`](https://github.com/openai/codex)) installed
and logged in. macOS is the primary release platform and Ubuntu 24.04 x64 is the Linux desktop beta;
the harness server itself is portable Node and the test suite runs on macOS, Linux, and Windows.

```sh
git clone https://github.com/FerroxLabs/murage && cd Murage
pnpm install

pnpm dev:server    # harness server → 127.0.0.1:8799
pnpm dev           # app → http://127.0.0.1:5199
pnpm dev:desktop   # Electron shell (macOS/Ubuntu; keep server + Vite running)

pnpm typecheck     # app + server
pnpm test          # vitest suite (server unit + driver contract + API smoke)
pnpm test:watch    # same, in watch mode
pnpm check:electron # syntax-check the plain JS Electron entrypoints

pnpm package:mac   # DMG + ZIP; requires Swift/Xcode tools
pnpm package:linux # Ubuntu x64 .deb + AppImage; no Swift required
```

The Linux cage build needs Docker access, a C compiler (`build-essential`),
`pkg-config`, `libseccomp-dev` (2.5.5), `binutils` and `xz-utils` on the host.
Bubblewrap and static libcap build in the pinned AlmaLinux 8 container with a
glibc 2.28 floor; both seccomp filter generators still build on the host.
Set `MURAGE_CAGE_TARBALL` and `MURAGE_CAGE_LIBCAP_TARBALL` to use local source
archives; the container image and RPMs must still be available to Docker.

`pnpm dev:desktop` downloads and verifies the pinned Cloudflare Tunnel connector for the current
platform and architecture before Electron starts. Later launches re-verify and reuse the staged
binary. Packaging continues to use `pnpm build:cloudflared`, which stages every architecture the
host's desktop package build requires. To stage only the current development target without
launching Electron, run `node scripts/prepare-cloudflared.mjs --current`.

For Ubuntu installation and real desktop checks, see [`docs/linux-desktop.md`](docs/linux-desktop.md).

## Ubuntu release checklist

Ubuntu release packages must come from the manual **Package Ubuntu** workflow on an exact release commit or tag,
not from a developer workstation. The Ubuntu 24.04 runner builds and verifies both formats, launches the unpacked
app and AppImage, routes `click` and `type_text` through the overlay-free bundled Cua runtime on Xorg, runs the
fail-closed Wayland CUA smoke,
and produces one release artifact containing:

- the versioned `.deb` and AppImage;
- stable `Murage-amd64.deb` and `Murage.AppImage` copies used by the latest-download links;
- `SHA256SUMS-ubuntu-x64.txt` covering both versioned and stable names.

Before publishing, confirm that `package.json` has the release version and dispatch the workflow against the same
commit used for the other platforms. Attach all five Ubuntu files to the matching release in the separate
[`murage-releases`](https://github.com/FerroxLabs/murage-releases) repository. Then verify the checksum
file and install the `.deb` plus launch the AppImage in a clean Ubuntu 24.04 x86_64 GNOME environment. Never combine
packages built from different commits under one version.

## Repo map

| Path | What lives there |
|---|---|
| `server/contracts.ts` | The driver SPI and canonical runtime event types. The whole architecture in one file — read it first. |
| `server/drivers/` | One file per provider (Claude, Codex, Grok, cloud computer). Adding a provider = one file + one registration line in `builtIn.ts`. |
| `server/harness/` | Registry (configs → live instances, unknown → shadow) and the fan-in event bus. |
| `server/index.ts` | The HTTP + SSE API the app talks to. |
| `server/testing/` | Test fakes: an in-memory driver, plus scripted fake `claude` / `codex` CLIs. |
| `src/` | The React chat app. No transports of its own — HTTP commands out, one SSE stream in. |
| `electron/` | Desktop shell: dictation, screen capture, local computer-use daemon. macOS-specific code lives here, gated. |
| `dist-server/` | **Build output.** Never hand-edit, never include in PRs — it's regenerated by `pnpm build:server` at release time. |

Data lives in `~/.murage/` (bots, transcripts, per-thread NDJSON event logs, config with keys).

## Tests

The suite is colocated (`server/**/*.test.ts`) and runs with `pnpm test`. Four layers:

- **Unit** — registry, bus, store. Pure in-process, use the fake driver in
  [`server/testing/fake-driver.ts`](server/testing/fake-driver.ts).
- **Driver contract** — [`claude.test.ts`](server/drivers/claude.test.ts) and
  [`codex.test.ts`](server/drivers/codex.test.ts) spawn the scripted fake CLIs in `server/testing/`
  and assert the canonical event stream, argv/env hygiene, interrupts, and the permission broker.
  Failure modes are toggled by env var (`FAKE_CLAUDE_MODE=exit-early`, etc.) — extend those fakes
  rather than mocking `child_process`.
- **API smoke** — [`index.test.ts`](server/index.test.ts) boots the real server against a throwaway
  home directory and exercises the HTTP surface.
- **Human specs** — `pnpm test:human` runs the Playwright specs in `src/e2e/*.human.spec.ts`
  (root [`playwright.config.ts`](playwright.config.ts)) against a scratch harness on its own ports
  (see [`src/e2e/rig.ts`](src/e2e/rig.ts)). It refuses to load without `MURAGE_E2E_DATA_DIR`: the
  harness data and every screenshot, trace and report land there, so browser evidence never lands
  inside the checkout. Point it at a directory outside the repository, for example
  `MURAGE_E2E_DATA_DIR=/tmp/murage-e2e pnpm test:human`. The per-spec configs
  (`src/e2e/*.config.ts`) read the same variable.

House rules for tests:

- **No sleeps.** Wait on the event that proves the behavior (see `server/testing/events.ts`'s
  `recordEvents(...).until(...)`). A test that needs a timeout to pass is wrong.
- **Never touch the real `~/.murage`.** The setup file points `HOME` at a temp dir; keep it
  that way.
- Fake CLI shebang scripts must be launched through `spawnCli`/`execCli`, which resolve them through
  Node on Windows. Only gate a test when the behavior itself is genuinely platform-specific.

### GATE and EXTENDED tests

A release is blocked only by the tests that protect users. Every Vitest file is in exactly one of two lists,
and CI fails on a file that is in neither (`node scripts/ci-test-tiers.mjs check`):

- **GATE** — [`ci/gate-tests.txt`](ci/gate-tests.txt). CI's Vitest shards run these, and a red one blocks the
  run and the release. Each line is `path<TAB>OSes<TAB>the user failure it prevents`.
- **EXTENDED** — [`ci/extended-tests.txt`](ci/extended-tests.txt). The "extended (non-blocking)" job runs these
  on Linux. Their failures show on the run but never block it; fix them as follow-up work.

The GATE rule: a new GATE test must name the **user failure it prevents** (what a user would lose or see go
wrong, not what the code does) and the **OSes where that behaviour exists**: `all`, or `linux`, `mac`,
`windows` joined by `+`. Cloud home and anything that spawns Linux-only binaries is `linux`; a test whose
behaviour exists on every desktop is `all`. When unsure, use `all`. If you cannot name a user failure, the
test is EXTENDED. On macOS, per-change CI runs only the Mac-specific GATE files in
[`ci/mac-tests.txt`](ci/mac-tests.txt); the full Mac Vitest gate runs once per release candidate
([`docs/testing.md`](docs/testing.md)).

Tests over 60 s on a hosted runner, or with a wall-clock budget, also carry the `nightly` or `perf-budget`
tag (`vite.config.ts`): CI's shards leave them out and [`nightly.yml`](.github/workflows/nightly.yml) runs
them. Human specs, the control-plane tests and the package smoke are real user flows and always block.

## Adding a provider driver

The SPI in [`server/contracts.ts`](server/contracts.ts) is deliberately small. A driver PR should:

1. Add `server/drivers/<name>.ts` implementing `ProviderDriver` and register it in
   [`builtIn.ts`](server/drivers/builtIn.ts).
2. `decodeConfig` **throws** on invalid config; `create` **rejects** (never throws synchronously) on
   failure — the registry downgrades both to an unavailable shadow instead of crashing the fleet.
   Do not remove or work around that behavior; it's what makes configs forward/backward compatible.
3. Emit only canonical `RuntimeEvent`s carrying your own `driverKind` — the bus drops cross-driver
   events on the floor.
4. A missing/broken CLI must surface as `snapshot() → { state: "unavailable", reason }`, and a
   failed spawn as a failed turn — never a hang, never a crash.
5. Bring a contract test following the fake-CLI pattern (scripted fake process + `recordEvents`).

## Agent-facing control CLIs

Before claiming a server or conversation change works, use the isolated flow
in [`docs/verification/README.md`](docs/verification/README.md). For new CLIs
intended for automation:

- Reuse an existing MCP or API operation; keep the CLI to argument parsing and
  result formatting.
- Mutating commands require an explicit target or an isolated launcher. Never
  silently target the user's live app.
- Return JSON for success and failure, use non-zero exit codes for failure, and
  provide `--help`.
- Errors name the failed action and the next valid step.
- Commands that delete or overwrite data provide `--dry-run`; test that it
  leaves state unchanged.
- Prefer task-level subcommands and add one smoke test for the main workflow.

The verification feature map is intentionally incomplete. Add an entry only
when the shared control surface can exercise it and a permanent test proves it.

## MCP tool schemas

Tool `inputSchema`s travel through every engine's own MCP-to-provider conversion before a model
sees them, and those converters are lossy: composition keywords get flattened, dropped, or pruned
by size-compaction passes (codex only began preserving `oneOf` in mid-2026; others simplify
harder). A model that never saw your schema's branches guesses shapes forever — that is exactly
how chat routine proposals failed in the field hours after 0.1.38 shipped (#544).

- **Never use `oneOf`, `anyOf`, `allOf`, `const`, or `format` in a tool `inputSchema`.** Advertise
  one flat object; put per-variant rules in `description`s. `enum` on plain strings is fine.
- **Coerce before you reject.** Models stringify nested objects, shorten enum values, and vary
  case. If an input has one obvious meaning, accept it and normalize on the wire.
- **Errors must teach.** When you refuse an input, the message states the supported shapes with a
  literal example the model can copy. "Invalid discriminator value" burns a turn; an example
  fixes the next call.
- A schema test should assert the tool surface stays flat
  (see `server/drivers/agents-proxy.test.ts` — it regexp-guards the serialized schema).

## Adding a language

The renderer's strings live in JSON catalogs under `src/locales/`. English
(`src/locales/en.json`) is the source of truth (typing still flows from it). A
language is one file plus a one-line registration, exactly like a provider
driver:

1. Copy `src/locales/en.json` to `src/locales/<code>.json`. Filenames use a
   lowercase BCP-47 tag (`de.json`, `pt-br.json`). Translate the values; keys
   you leave out fall back to English, so partial community packs are fine.
2. Register it in `src/locales/index.ts`.
3. Run `pnpm i18n:check`, then select the language in **Settings → General**.

An authenticated local Claude CLI can produce a first draft; it never runs in
CI and its output still needs human review:

```sh
# Uses the locally logged-in Claude CLI
node scripts/generate-locale.mjs it "Italian"
```

The helper runs the model without repository access, custom instructions, or
write-capable tools. It accepts only one complete JSON object and tracks the
English source hash for each reviewed translation. See
[`docs/localization.md`](docs/localization.md) for the workflow and safety rules.

Only a slice of the UI is extracted so far. Move strings into the catalog
with `t("…")` as you touch components — never in big sweeps, which conflict
with everything.

## Platform rules

- The harness (`server/`) must stay portable Node. Anything macOS-only (TCC, Swift helpers,
  `~/Library` paths) belongs in `electron/` behind a `process.platform === "darwin"` gate.
- Renderer code must consume the desktop capability contract rather than infer support from Electron,
  the user agent, or the presence of a preload bridge. Screen preview, dictation, and local control are
  independent capabilities.
- Test Ubuntu platform claims on a real GNOME session. Xvfb proves packaging and fake-driver orchestration, not
  Wayland portal behavior or real CUA inspection/input delivery.
- Linux local control is enabled only on GNOME/Xorg after explicit opt-in. The owned daemon must start with
  `--no-overlay`: the decorative full-screen Cua cursor surface is not part of the product contract and must never
  sit between the person and their desktop. GNOME/Wayland must clear a legacy durable opt-in, report
  `linux-wayland-seat-safety-blocked`, and never start Cua until it independently passes the real-seat matrix in
  #345. Xvfb proves the overlay-free arguments, lifecycle, and input routing; it does not waive real-seat evidence.
  An unrelated app must remain clickable/typeable before any approved action. Global opt-in plus per-bot
  **This computer** remains mandatory; Linux Auto, full-auto/bypass modes, remembered grants, and cloud approvals
  must never authorize the user's desktop.
- Keep CUA discovery shell-free and pin accepted archive, inner-file, manifest, and driver contracts. Packaged Linux
  builds must prefer their reviewed outside-ASAR runtime and fail closed instead of executing ambient PATH code;
  source/dev builds may use the validated explicit/user-local paths. Never add a runtime downloader/self-updater or
  silently install GNOME extensions. GNOME/Wayland readiness must require its exact compositor/helper/portal health
  contract; never infer it from `WAYLAND_DISPLAY` or XWayland.
- Native release changes must update the checked-in Cua license report/SBOM, preserve MIT/OFL/MPL notices, pass the
  malicious-archive tests, and prove identical hashes in `linux-unpacked`, `.deb`, and AppImage artifacts. AppImage
  must additionally prove post-copy hashing in its private `0700` execution stage; never weaken the general path
  validator to accept a root-owned group-writable SquashFS path when its toolchain emits `0775` rather than `0755`.
- **Never build command strings for a shell.** No `shell: true`, no spawning through `cmd.exe` with
  quoted strings — model names, personas, and MCP config JSON travel through argv, and cmd.exe
  metacharacter expansion is a real injection class. On Windows, resolve `.cmd` shims to their JS
  entry and spawn `process.execPath` instead.
- POSIX-only calls (`process.kill(-pid)`, unix sockets) need a gated Windows equivalent
  (`taskkill /T`, named pipes) — not a silent failure.

## Secrets

API keys are write-only: they land in `~/.murage/config.json` via `PUT /api/config` and the API
only ever reports `configured` booleans. Keep it that way — no logging keys, no echoing them in
responses or events, no baking them into argv where another local process could read them.

## Before you open the PR

- [ ] `pnpm typecheck` and `pnpm test` pass
- [ ] Locale changes pass `pnpm i18n:check` and have been reviewed by a speaker
- [ ] `pnpm check:electron` passes for desktop-shell changes
- [ ] Ubuntu packaging changes pass `pnpm package:linux` and `node scripts/verify-linux-package.mjs`
- [ ] New server behavior has a test; driver changes keep the contract tests green
- [ ] No `dist-server/` churn, no lockfile churn beyond your actual dependency change
- [ ] macOS-only code is platform-gated; nothing breaks the packaged app
- [ ] UI changes include before/after screenshots

## Contributor License Agreement

Murage is released under the [GNU Affero General Public License v3.0 or
later](LICENSE). Before we can merge a pull request, its author signs the
[Contributor License Agreement](CLA.md) once, by posting the comment the CLA
bot asks for on the first pull request. You keep the copyright in your
contribution. The agreement grants Ferrox Labs, LLC a perpetual license to
use it and to relicense it, so Murage can stay under the AGPL and, if Ferrox
Labs chooses, be offered under other terms later. Contributions are not
accepted as "inbound equals outbound" under the AGPL alone.

The agreement text is currently a draft awaiting review by counsel. The CLA
check runs on every pull request; it never checks out or runs the pull
request's code.
