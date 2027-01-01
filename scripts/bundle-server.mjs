import { windowsHideBundlePlugin } from './windows-hide-bundle-plugin.mjs';
import { windowsHideImport } from "../shared/win-hide-child-process.mjs";
import { stagePiWindowsHide } from "./stage-pi-windows-hide.mjs";
// Bundle each harness-server entry point into a self-contained ESM file.
//
// Why this exists: the packaged app ships ZERO node_modules (see the files:
// exclusion in electron-builder.yml), so anything the server imports by bare
// specifier has to be inlined — `tsc` only transpiles, it leaves
// `import { z } from "zod"` verbatim and the packaged server dies at startup
// with ERR_MODULE_NOT_FOUND. That shipped once, in 0.1.24.
//
// Bundling every entry point rather than only index.ts is deliberate: the
// proxies are spawned as their own processes and today import nothing from
// node_modules, but nothing stops the next one from doing so, and the failure
// is invisible until a packaged build is actually launched.
//
// Entry points must keep their exact relative paths under dist-server — the
// server locates each proxy by path (server/index.ts:108,
// container-computer.ts:773, drivers/acp/core.ts:43), preferring the .ts in
// dev and falling back to the sibling .js in the packaged tree. outbase keeps
// drivers/ nested; import.meta.url still resolves to the same location, so
// that lookup is unaffected.
import { build } from "esbuild";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { checkRuntimeSibling } from "./runtime-sibling-mode.mjs";
import { assertSentinelBundles } from "./sentinel-bundle-check.mjs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = join(root, "server");

// yaml's Node export is CommonJS and contains dynamic requires that cannot run
// after it is inlined into our ESM-only packaged server. Its browser export is
// the same pure-JS parser without those Node shims, so resolve only this package
// to that entry while leaving every other dependency on the Node condition.
const yamlEsmPlugin = {
  name: "yaml-esm",
  setup(build) {
    build.onResolve({ filter: /^yaml$/ }, () => ({
      path: join(root, "node_modules", "yaml", "browser", "index.js"),
    }));
  },
};

// Every file run as its own process. Keep in sync with the spawn sites above.
const ENTRY_POINTS = [
  "env-path.ts",
  "wipe-guard/server.ts",
  "consuming-turn-ingress.ts",
  "proxy-turn-release.ts",
  "approval-notification-state.ts",
  "incident-diagnostics.ts",
  "backup-coordinator.ts",
  "backup-run-child.ts",
  "backup-remote-host.ts",
  "backup-restic.ts",
  "windows-backup-resources.ts",
  "installation-windows-backup-transport.ts",
  "memory/worker.ts",
  "io-child-bootstrap.ts",
  "io-proxy-launcher.ts",
  "browser-extension-panel-avatar-encoder.ts",
  "bot-package-guard-worker.ts",
  "engine-history-worker.ts",
  "inbox-fill-worker.ts",
  "transcript-read-worker.ts",
  "private-python-reader.ts",
  "memory/restore.ts",
  // The Cloud launcher runs this as the browser user (modes browser-restore / browser-restore-mark).
  "browser-restore-cli.ts",
  "drivers/memory-proxy.ts",
  "index.ts",
  "host/host-main.ts",
  // The packaged smoke probe imports this manifest directly. Importing the
  // shared avatar contract widens TypeScript's inferred emit root to the repo,
  // so tsc may place its copy under dist-server/server/. Bundle an explicit
  // root sibling to keep the packaged runtime contract stable. The Linux
  // package smoke probe also imports local-computer.js directly.
  "proxy-paths.ts",
  "local-computer.ts",
  "computer-proxy.ts",
  "container-mcp.ts",
  "vps-container-mcp.ts",
  "cloud-home/vps-relay-mcp.ts",
  "permission-proxy.ts",
  "mcp-wipe-proxy.ts",
  "job-launcher.ts",
  "connector-proxy.ts",
  "drivers/agents-proxy.ts",
  "drivers/remote-mcp-proxy.ts",
  "drivers/cli-mount-shim.ts",
  "drivers/dweb-proxy.ts",
  "drivers/phone-proxy.ts",
  "drivers/phone-jobs-proxy.ts",
  "drivers/browser-proxy.ts",
  "drivers/unified-browser-proxy.ts",
  "drivers/host-computer-proxy.ts",
  // 1.0.9 Sentinel: the scanner service entry, run by the installed executable with ELECTRON_RUN_AS_NODE=1 (desktop)
  // or the pinned Node (Cloud/self-host), and the one producer boundary the Electron host imports. Both are checked
  // below (scripts/sentinel-bundle-check.mjs): the scanner never inlines server startup, the database opener, a
  // driver, config, memory, the producers or any package, and imports no network module.
  // q1023-seanclean: the one-time memory clean-up command, started by the packaged app's hidden flag (electron/memory-reset-entry.mjs).
  "memory-reset-hidden-rules.ts",
  "sentinel/cli.ts",
  "health/host-boundary.ts",
];

// Files a bundled module reads at run time from beside itself (`join(dirname(fileURLToPath(import.meta.url)), name)`),
// which esbuild cannot see. Once a module is inlined, import.meta.url is the OUTPUT file it landed in (index.ts's copy
// is dist-server/index.js), so each file is copied next to every output that inlines its reader, mode kept. The
// guard test scripts/bundle-server-runtime-files.test.mjs keeps this list in step with the readers in server/.
const RUNTIME_SIBLINGS = [
  { reader: "host/host-main.ts", file: "host/exec-gate.mjs", mode: 0o644 },
  // server/drivers/murage-exec.ts reads the shell wrapper at module load: missing, the packaged server dies at boot.
  { reader: "drivers/murage-exec.ts", file: "drivers/murage-exec", mode: 0o755 },
  // X3: and its W5 shape list, installed beside the wrapper (installMurageExec)
  { reader: "drivers/murage-exec.ts", file: "drivers/murage-exec.shapes", mode: 0o644 },
];

const main = await build({
  metafile: true,
  entryPoints: ENTRY_POINTS.map((entry) => join(server, entry)),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outbase: server,
  outdir: join(root, "dist-server"),
  // Bundled CommonJS ZIP dependencies still require Node built-ins.
  banner: { js: windowsHideImport + 'import { createRequire as __harnessRequire } from "node:module"; const require = __harnessRequire(import.meta.url);' },
  // Written after tsc, replacing its output for these entry points.
  allowOverwrite: true,
  logLevel: "info",
  plugins: [yamlEsmPlugin, windowsHideBundlePlugin()],
  external: ["@huggingface/transformers"],
});

assertSentinelBundles(main.metafile);
const hostBundle = main.metafile.outputs["dist-server/host/host-main.js"];
assert.ok(hostBundle, "the packaged build includes the standalone Fuigo host");
assert.equal(hostBundle.imports.some(entry => entry.path === "node:sqlite"), false, "the Fuigo host bundle imports SQLite");

for (const { reader, file, mode } of RUNTIME_SIBLINGS) {
  const readerPath = relative(process.cwd(), join(server, reader)).split("\\").join("/");
  const source = join(server, file);
  const outputs = Object.entries(main.metafile.outputs).filter(([out, meta]) => out.endsWith(".js") && meta.inputs[readerPath]);
  if (!outputs.length) throw new Error(`bundle-server: no bundle inlines ${readerPath}; update RUNTIME_SIBLINGS`);
  for (const [out] of outputs) {
    const target = join(process.cwd(), dirname(out), file.split("/").at(-1));
    copyFileSync(source, target);
    chmodSync(target, mode);
    checkRuntimeSibling(target, mode); // the mode on macOS and Linux; presence only on Windows (NTFS has no exec bit)
  }
}

// Owners: wipe-guard-bundle owns packaging; wg-shim owns the shim tree;
// wg-callback owns the standalone callback/client.
// env-path resolves these relative to its bundle, so nested entry points need
// the same sibling tree as index.js. Copy individual files: directory cpSync
// can recreate tool aliases with build-machine absolute targets. Regular
// executable bytes work in extraResources on POSIX and in Windows Git Bash.
const WIPE_GUARD_RUNTIME = ["wipe-guard/shim", "wipe-guard/client.mjs"];
function copyWipeGuardRuntime(source, target) {
  if (statSync(source).isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(source)) copyWipeGuardRuntime(join(source, name), join(target, name));
  } else {
    copyFileSync(source, target);
    chmodSync(target, 0o755);
    checkRuntimeSibling(target, 0o755);
  }
}
const guardOutputs = Object.entries(main.metafile.outputs).filter(([out, meta]) => out.endsWith(".js")
  && Object.keys(meta.inputs).some(input => {
    const path = input.replaceAll(String.fromCharCode(92), "/");
    return path.endsWith("server/env-path.ts") || path.endsWith("server/drivers/murage-exec-wipe.ts");
  }));
for (const [out] of guardOutputs) {
  const base = join(process.cwd(), dirname(out));
  for (const file of WIPE_GUARD_RUNTIME) {
    const target = join(base, file);
    mkdirSync(dirname(target), { recursive: true });
    // Remove stale links before copyFileSync, which otherwise writes through
    // an old alias into the build checkout instead of replacing the alias.
    rmSync(target, { recursive: true, force: true });
    copyWipeGuardRuntime(join(server, file), target);
    if (file.endsWith("/shim")) for (const name of readdirSync(target)) {
      chmodSync(join(target, name), 0o755);
      checkRuntimeSibling(join(target, name), 0o755);
    }
  }
  const callback = join(root, "dist-server", "wipe-guard", "server.js");
  const target = join(base, "wipe-guard", "server.js");
  if (callback !== target) copyFileSync(callback, target);
}

// The WhatsApp bridge runs as its own forked process and imports Baileys, which is an ESM package
// ("type":"module") with a wasm dependency and must not be inlined. It gets its own ESM build with `baileys`
// and `jimp` external (the mcp-server build below is the pattern); it is deliberately NOT in ENTRY_POINTS,
// whose build has only @huggingface/transformers external and would inline Baileys. The staged runtime below
// ships the installed packages under dist-server/node_modules and records this bundle's sha256
// (WHATSAPP-DESIGN.md 0a W1.1, 1.3).
const WHATSAPP_ENTRY_POINTS = ["channels/whatsapp/bridge.ts", "channels/whatsapp/bridge-host.ts"].filter((entry) => existsSync(join(server, entry)));
if (WHATSAPP_ENTRY_POINTS.length > 0) {
  await build({
    entryPoints: WHATSAPP_ENTRY_POINTS.map((entry) => join(server, entry)),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outbase: server,
    outdir: join(root, "dist-server"),
    banner: { js: windowsHideImport + 'import { createRequire as __harnessRequire } from "node:module"; const require = __harnessRequire(import.meta.url);' },
    plugins: [windowsHideBundlePlugin()],
    allowOverwrite: true,
    logLevel: "info",
    external: ["baileys", "jimp"],
  });
}
await import("./stage-whatsapp-runtime.mjs");

// Both the desktop export and the server adapter launch this worker outside the app archive.
await build({entryPoints:[join(root,"electron","backup-archive.mjs")],bundle:true,platform:"node",format:"esm",outfile:join(root,"dist-server","backup-archive.mjs"),
  banner: { js: windowsHideImport }, plugins: [windowsHideBundlePlugin()]});
copyFileSync(join(root,"shared","memory-model-manifest.json"),join(root,"dist-server","memory-model-manifest.json"));
await import("./stage-memory-runtime.mjs");

// Both stagers share one hoisted tree. Verify it resolves exactly as staged before anything is packaged.
{
  const { checkStagedTree } = await import("./staged-tree-check.mjs");
  const checked = checkStagedTree(join(root, "dist-server"));
  console.log(`staged tree: ${checked.packages} packages, ${checked.files} files, longest path ${checked.longest.length}`);
  if (checked.problems.length) throw Error(`staged runtime tree is inconsistent:\n${checked.problems.join("\n")}`);
}

// External MCP clients launch this as an independent stdio process. Keep its
// source under scripts for a pleasant checkout command (`pnpm mcp`), but ship
// the bundled output beside the packaged harness so release users do not need
// the repository, TypeScript, pnpm, or node_modules.
await build({
  entryPoints: [join(root, "scripts", "mcp-server.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: join(root, "dist-server", "mcp-server.js"),
  banner: { js: windowsHideImport },
  plugins: [windowsHideBundlePlugin()],
  allowOverwrite: true,
  logLevel: "info",
});

// Offline installation backup/inspection must remain usable when the harness
// cannot boot. ZIP libraries are CommonJS and use built-in Node requires.
await build({
  entryPoints: [join(root, "scripts", "installation-recovery.ts"), join(root, "scripts", "installation-recovery-worker.ts"), join(root,"scripts","backup-schedule-trigger.ts")],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outdir: join(root, "dist-server"),
  banner: { js: windowsHideImport + 'import { createRequire as __recoveryRequire } from "node:module"; const require = __recoveryRequire(import.meta.url);' },
  plugins: [windowsHideBundlePlugin()],
  allowOverwrite: true,
  logLevel: "info",
});

// pi-mcp-extension.ts is NOT an Murage entry point: it is loaded by the
// external `pi` process (pi's own jiti), which resolves its
// @earendil-works/pi-coding-agent and typebox imports from pi's install. Ship
// it as .ts with only the installer path relocated — never bundle it, or
// esbuild would inline pi's packages and the extension would stop loading.
stagePiWindowsHide(root);
copyFileSync(join(server, "proxy-turn-release.ts"), join(root, "dist-server", "proxy-turn-release.ts"));
copyFileSync(join(server, "ledger-refusal.ts"), join(root, "dist-server", "ledger-refusal.ts"));
copyFileSync(join(server, "drivers", "hook-control.ts"), join(root, "dist-server", "drivers", "hook-control.ts"));
copyFileSync(join(server, "drivers", "ask-stop.ts"), join(root, "dist-server", "drivers", "ask-stop.ts"));
