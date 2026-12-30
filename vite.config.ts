import path from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { murageRenderPlugins } from "./scripts/vite-render-plugin";
import { chatChunkPreload } from "./scripts/chat-chunk-preload";
import { lazyEnglish } from "./scripts/lazy-english";
import { attentionWindowCopy } from "./scripts/attention-window-copy";
import { precompressPlugin } from "./scripts/compress-dist.mjs";
import { buildCommitPlugin } from "./scripts/build-commit-plugin.mjs";
import { resolveBuildCommit } from "./scripts/build-commit.mjs";
import { walTransformPlugin } from "./server/testing/wal-transform-vite.mjs";
import { LINUX_HOME_TESTS } from "./server/testing/linux-home-tests";

// WIN-BACKUP-RT-1018: the real Windows backup round trip runs only as a standard user. No Vitest process collects it
// (full shards, scoped dispatches, a directory such as `server` or `.`, other workflows, local runs) unless it was
// started by scripts/ci-windows-standard-user.ps1, the only place that sets MURAGE_TEST_STANDARD_USER_RT=1. The variable
// only allows collection; the file's own first assertion (a token that is not elevated) still has to pass. This list
// sits outside the test.exclude literal on purpose, so scripts/ci-test-tiers.mjs still classifies the file as a gate test.
// Keep image-only and POSIX crash tests discoverable by the tier inventory.
const MAILTEST_ONLY = "server/mailbox/testing/mail-server.test.ts";
const MAILBOX_CRASH_TEST = "server/mailbox/testing/commit-gate.test.ts";
const STANDARD_USER_ONLY_TESTS = ["server/installation-windows-backup-roundtrip.test.ts"];
const standardUserRun = process.env.MURAGE_TEST_STANDARD_USER_RT === "1";

const buildCommit = resolveBuildCommit();
// The pages main loads into attention windows from a file URL (electron/main.mjs attentionWindowUrl).
const ATTENTION_PAGES = ["src/pill/index.html", "src/float/bubble.html", "src/float/dock.html", "src/tray-panel/index.html"];
export default defineConfig({
  // The commit behind this build, for the About source link (null without git).
  define: { __MURAGE_COMMIT__: JSON.stringify(buildCommit) },
  // murageRenderPlugins: the sandboxed diagram frame page, and the lazy
  // katex/mermaid/dompurify imports that fall back to source when missing.
  // walTransformPlugin (D5, test runs only): re-creates the WAL test seams in the transformed copy of the WAL files; the product build never loads it.
  // precompressPlugin: `.br`/`.gz` copies of hashed assets for the browser
  // door, written after the bundle (build only; inert under vitest and dev).
  plugins: [buildCommitPlugin(buildCommit), react(), tailwindcss(), murageRenderPlugins(), chatChunkPreload(), attentionWindowCopy(), lazyEnglish(), precompressPlugin(), ...(process.env.VITEST ? [walTransformPlugin()] : [])],
  experimental: {
    // The attention pages (pill, bubble, dock, tray panel) load from a packaged
    // file URL, where "/assets/..." is file:///assets/... and the window stays
    // blank. Their HTML gets paths relative to the page itself: in HTML, Vite's
    // { relative: true } still prefixes base "/", so return the path. Chunk and
    // CSS dependencies resolve relative to their emitted files. The app's
    // index.html is served over http on deep routes and keeps root paths.
    renderBuiltUrl(filename, { hostType, hostId, type }) {
      if (hostType === "html" && ATTENTION_PAGES.includes(hostId)) return path.posix.relative(path.posix.dirname(hostId), filename);
      if (type === "asset" && (hostType === "js" || hostType === "css")) return { relative: true };
    },
  },
  build: {
    // dist/.vite/manifest.json: which files the first paint loads, read by
    // scripts/check-bundle-budget.mjs after every CI build (spec §6)
    manifest: true,
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        trayPanel: fileURLToPath(new URL("./src/tray-panel/index.html", import.meta.url)),
        bubble: fileURLToPath(new URL("./src/float/bubble.html", import.meta.url)),
        dock: fileURLToPath(new URL("./src/float/dock.html", import.meta.url)),
        pill: fileURLToPath(new URL("./src/pill/index.html", import.meta.url)),
      },
    },
  },
  test: {
    // Missing snapshots are failures on every runner, including local Hetzner
    // and vt shells without CI. Re-recording requires an explicit --update.
    update: "none",
    environment: "node",
    include: [
      "server/**/*.test.ts",
      "electron/**/*.test.mjs",
      "src/**/*.test.ts",
      "src/components/BotSettingsLazy.test.tsx",
      "src/components/ui/look-kit.dom.test.tsx",
      "src/components/settings/settings-page-parts.dom.test.tsx",
      "src/components/BotFreshStartAction.test.tsx", "src/components/HiddenBotsSettings.test.tsx",
      "src/components/SuggestedNext.test.tsx",
      "src/components/bot-pages/BotVoicePage.suggest.test.tsx",
      "src/components/ChiefTransferRouting.test.tsx",
      "src/components/ChiefTransferSheet.test.tsx",
      "src/components/PhoneAccessCard.test.tsx",
      "src/components/Inbox.disk.test.tsx", "src/components/needs-badge-resolve.test.tsx",
      "src/components/PhoneForBotsRow.test.tsx",
      "src/components/RoomShareCard.test.tsx", "src/components/RoomShareCardMount.test.tsx",
      "src/components/settings/rows/GeneralRows.g9.test.tsx",
      "src/lib/settings-g9-destinations.test.tsx",
      "src/components/settings/models-readout.dom.test.tsx",
      "src/components/PhoneCallsSettings.dom.test.tsx", "src/components/BotCallsSettings.emergency.dom.test.tsx",
      "src/components/PhoneCallsResultCard.dom.test.tsx",
      "src/components/BotReviewSheet.test.tsx",
      "src/attention-ui/AttentionPanel.test.tsx",
      "src/attention-ui/AttentionCard.layout.test.tsx",
      "src/float/*.test.tsx",
      "src/components/PinToEdgeMenuItem.test.tsx",
      "src/components/NotifyMeSettings.test.tsx",
      "src/components/BotsRosterLive.test.tsx",
      "src/pill/Pill.test.tsx",
      "src/components/DataFolderSettings.test.tsx",
      "src/components/data-folder-card-se13.test.tsx",
      "src/components/project-write-failure-se14.test.tsx",
      "src/components/move-grok-card-se15.test.tsx",
      "src/components/ReconnectAppsBanner.panel.test.tsx",
      "src/components/notice-lane.test.tsx",
      "src/components/command-notice-1021.test.tsx",
      "src/hooks/use-warm-intent-presence.test.tsx",
      "src/components/LinuxLocalControl.test.tsx", "src/components/MacLocalControl.test.tsx",
      "shared/**/*.test.ts",
      "tools/**/*.test.ts",
      "companion/**/*.test.ts",
      "scripts/**/*.test.mjs",
      "tests/settings-v10/**/*.test.ts",
    ],
    // electron/signed-fetch.test.mjs is test support (imported by the node:test files), not a test: vitest finds no suite in it.
    // On Windows the Cloud home tests that drive its Linux-only pieces are left out (the reason and the list are in
    // server/testing/linux-home-tests.ts); every other OS runs them.
    exclude: [...configDefaults.exclude, MAILTEST_ONLY, "electron/signed-fetch.test.mjs", "scripts/nolim-replay/j1-availability.test.mjs", "scripts/probes/native-deny/tests/fixture.test.mjs", "scripts/probes/native-deny/tests/helpers.test.mjs", "scripts/probes/native-deny/tests/results.test.mjs", "scripts/probes/native-deny/tests/review-regressions.test.mjs", "scripts/probes/native-deny/tests/runner.test.mjs", ...(process.platform === "win32" ? [...LINUX_HOME_TESTS, MAILBOX_CRASH_TEST] : []), ...(standardUserRun ? [] : STANDARD_USER_ONLY_TESTS)],
    setupFiles: ["server/testing/setup.ts"],
    // the suite spawns fake provider CLIs and a real harness server;
    // parallel files introduce load-sensitive flakes for no win
    fileParallelism: false,
    // A ceiling for a loaded runner (Windows and macOS CI take several times
    // longer than a developer machine); a passing test never waits on it.
    testTimeout: 45_000,
    hookTimeout: 30_000,
    // Where a test runs when it cannot run on every pull request. Neither tag
    // skips a test: CI's Vitest shards leave both out (ci.yml), nightly.yml
    // runs them, and a release needs the latest nightly green
    // (scripts/release-ci-gate.mjs). The rule is in .github/workflows/nightly.yml.
    tags: [
      { name: "nightly", description: "Over 60 s on a hosted runner: runs in nightly.yml on all three OSes, not in the per-push shards (memory-timing-nightly.yml also runs the WebAssembly parity test with the pinned model prepared)." },
      { name: "perf-budget", description: "Asserts a wall-clock budget measured on dedicated hardware: runs on the Hetzner perf job in nightly.yml, not on hosted runners." },
    ],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    // IPv4 explicitly — a bare ::1 bind makes localhost a coin-flip for
    // clients that resolve IPv4 first
    host: "127.0.0.1",
    port: Number(process.env.MURAGE_UI_PORT) || 5199,
    // packager output lands inside the repo — its HTML files must never
    // trigger dev full-page reloads
    watch: {
      ignored: ["**/release/**", "**/build/**", "**/dist/**", "**/electron/resources/**"],
    },
    // the harness server owns every provider process; the app only ever
    // talks to /api — clients hold no transports
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.MURAGE_PORT || process.env.MURAGEBOX_PORT || 8799}`,
        // the streaming voice websocket rides /api in dev
        ws: true,
      },
    },
  },
});
