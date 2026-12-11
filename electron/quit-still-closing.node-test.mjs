// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE25: the real main.mjs, loaded under an inert Electron stub (as main-ipc-trust.node-test.mjs does), is
// quit the way a package manager quits it (SIGTERM -> app.quit -> its before-quit handler). app.whenReady never
// resolves, so desktop startup never settles and that cleanup stage times out: the handler's own failure path shows the
// "still closing" dialog. The owner reads plain words, never the stage, and gets Quit again and Open diagnostics.
// The startup site (main.mjs startupSettleDeps.retain) is reached the same way: app.whenReady resolves, the desktop
// window cannot be created (the stub has no displays), and the computer-use driver the owner turned on is still
// answering its version check, so cleanup cannot confirm computer control stopped and the startup retain dialog shows.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const electronDir = path.dirname(fileURLToPath(import.meta.url));
const PLAIN = /^Murage is still finishing startup, so it has not closed yet\. Your data is kept\. Wait about a minute, then choose Quit again\. If it still does not close, you can force quit Murage from your operating system\.$/;

function electronNamedImports() {
  const names = new Set(["app", "dialog", "shell"]);
  for (const name of fs.readdirSync(electronDir).filter(file => file.endsWith(".mjs"))) {
    for (const match of fs.readFileSync(path.join(electronDir, name), "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*["']electron["']/g)) {
      for (const part of match[1].split(",")) { const imported = part.trim().split(/\s+as\s+/)[0]?.trim(); if (imported) names.add(imported); }
    }
  }
  return [...names].sort();
}

// The owner's clicks, in order: Open diagnostics, then Quit again.
const childSource = String.raw`
import { registerHooks } from "node:module";
const exportNames = JSON.parse(process.env.MURAGE_TEST_ELECTRON_EXPORTS);
const stubUrl = "murage-test:electron";
registerHooks({
  resolve(specifier, context, nextResolve) { return specifier === "electron" ? { url: stubUrl, format: "module", shortCircuit: true } : nextResolve(specifier, context); },
  load(url, context, nextLoad) {
    if (url !== stubUrl) return nextLoad(url, context);
    const own = ["app", "dialog", "shell", "Menu", "MenuItem"];
    const lines = exportNames.filter(name => !own.includes(name)).map(name => "export const " + name + " = inert(" + JSON.stringify(name) + ");");
    return { format: "module", shortCircuit: true, source: [
      "const seen = globalThis.__se25;",
      "function inert(label) { const target = function () {}; return new Proxy(target, { get(_t, key) { if (key === 'then') return undefined; if (key === Symbol.toPrimitive) return () => ''; if (key === Symbol.iterator) return undefined; return inert(label + '.' + String(key)); }, apply() { return inert(label + '()'); }, construct() { return inert('new ' + label); } }); }",
      "const paths = JSON.parse(process.env.MURAGE_TEST_ELECTRON_PATHS);",
      "export const app = new Proxy({ isPackaged: false, getPath: name => paths[name] ?? paths.userData, getVersion: () => '0.0.0-test', getName: () => 'Murage',",
      "  requestSingleInstanceLock: () => true, whenReady: () => process.env.MURAGE_TEST_READY === '1' ? Promise.resolve() : new Promise(() => {}),",
      "  on(event, listener) { (seen.listeners[event] ??= []).push(listener); return app; }, once(event, listener) { return app.on(event, listener); },",
      "  quit() { seen.quits += 1; if (seen.quits === 1) for (const listener of seen.listeners['before-quit'] ?? []) listener({ preventDefault() {} }); },",
      "  exit(code) { seen.exits.push(code); } },",
      "  { get(target, key) { return key in target ? target[key] : key === 'then' ? undefined : inert('app.' + String(key)); } });",
      "export const dialog = { showErrorBox(title, message) { seen.dialogs.push({ kind: 'showErrorBox', title, message }); },",
      "  async showMessageBox(options) { seen.dialogs.push({ kind: 'showMessageBox', title: options.title, message: options.message, buttons: options.buttons }); if (options.title === 'Murage could not open this installation') return { response: 1 }; const response = seen.clicks.shift() ?? 0; if (response === 0 && process.env.MURAGE_TEST_RELEASE) process.getBuiltinModule('node:fs').writeFileSync(process.env.MURAGE_TEST_RELEASE, ''); return { response }; },",
      "  showMessageBoxSync() { return 0; }, async showOpenDialog() { return { canceled: true, filePaths: [] }; }, async showSaveDialog() { return { canceled: true }; } };",
      "export const shell = new Proxy({ async openPath(file) { seen.opened.push(file); return ''; } }, { get(target, key) { return key in target ? target[key] : inert('shell.' + String(key)); } });",
      "export class MenuItem { constructor(options) { Object.assign(this, options); } }",
      "export class Menu { constructor() { this.items = []; } append(item) { this.items.push(item); } static getApplicationMenu() { return null; }",
      "  static buildFromTemplate(template) { const menu = new Menu(); for (const item of template) menu.append(new MenuItem(item)); return menu; } static setApplicationMenu() {} }",
      ...lines,
      "export default { app, dialog, shell, Menu, MenuItem, " + exportNames.filter(name => !own.includes(name)).join(", ") + " };",
    ].join("\n") };
  },
});
// clicks answer the still-closing dialogs only; the SE24 startup failure box (Open log folder / Quit) is answered Quit, so the logs open once, from Open diagnostics
globalThis.__se25 = { listeners: {}, quits: 0, exits: [], dialogs: [], opened: [], clicks: [1, 0] };
const seen = globalThis.__se25;
// Electron's main process logs an unhandled rejection and keeps running; plain node would exit on it.
process.on("unhandledRejection", error => process.stderr.write("unhandled rejection: " + String(error?.message ?? error) + "\n"));
try {
  await import(process.env.MURAGE_TEST_MAIN_URL);
  const startup = process.env.MURAGE_TEST_READY === "1";
  if (!startup) process.emit("SIGTERM");
  const until = Date.now() + 40_000;
  while (Date.now() < until && (startup ? seen.exits.length === 0 : seen.quits < 2)) await new Promise(resolve => setTimeout(resolve, 100));
  process.stdout.write("SE25 " + JSON.stringify({ ok: true, quits: seen.quits, exits: seen.exits, dialogs: seen.dialogs, opened: seen.opened }) + "\n");
  process.exit(0);
} catch (error) {
  process.stdout.write("SE25 " + JSON.stringify({ ok: false, error: String(error?.stack ?? error) }) + "\n");
  process.exit(1);
}
`;

function runRealMain(extraEnvironment = {}, prepare = () => {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "murage-se25-")));
  try {
    const home = path.join(scratch, "home"), userData = path.join(scratch, "user-data"), dataDir = path.join(scratch, "data");
    for (const directory of [home, userData, dataDir]) fs.mkdirSync(directory, { recursive: true });
    const paths = { home, userData, sessionData: userData, logs: path.join(userData, "logs"), temp: scratch, appData: scratch, downloads: scratch,
      desktop: scratch, documents: scratch, exe: process.execPath };
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) if (key.startsWith("MURAGE_") || key.startsWith("ELECTRON_") || key.startsWith("CUA_")) delete environment[key];
    Object.assign(environment, extraEnvironment, prepare({ scratch, userData }));
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", childSource], { windowsHide: true, cwd: scratch, encoding: "utf8",
      timeout: 90_000, maxBuffer: 16 * 1024 * 1024, env: { ...environment, HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: dataDir, MURAGE_USER_DATA: userData,
        MURAGE_TEST_MAIN_URL: pathToFileURL(path.join(electronDir, "main.mjs")).href, MURAGE_TEST_ELECTRON_EXPORTS: JSON.stringify(electronNamedImports()),
        MURAGE_TEST_ELECTRON_PATHS: JSON.stringify(paths) } });
    const line = String(result.stdout).split("\n").find(entry => entry.startsWith("SE25 "));
    assert.ok(line, `main.mjs did not report: status ${result.status} ${String(result.stderr).slice(-2000)}`);
    const report = JSON.parse(line.slice(5));
    assert.equal(report.ok, true, report.error);
    return { ...report, logs: paths.logs };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

test("SE25 a Quit that cannot finish cleanup shows plain words with Quit again and Open diagnostics (real main.mjs quit handler)", { timeout: 120_000 }, () => {
  const { dialogs, opened, quits, logs } = runRealMain();
  assert.ok(dialogs.length >= 1, "the quit handler showed no dialog");
  assert.deepEqual({ ...dialogs[0], message: PLAIN.test(dialogs[0].message) ? "<plain>" : dialogs[0].message },
    { kind: "showMessageBox", title: "Murage is still closing", message: "<plain>", buttons: ["Quit again", "Open diagnostics"] });
  assert.doesNotMatch(dialogs[0].message, /desktop startup|Cleanup is waiting|Installation ownership|harness|lease/);
  assert.deepEqual(opened, [logs]);
  assert.equal(dialogs.length, 2);
  assert.equal(quits, 2);
});

// Linux X11, local control turned on, unpackaged with its own dev data folder. The driver is a real process that answers
// --version (and fails it) only once the owner chooses Quit again, so computer-use startup is still running when the window
// fails and cleanup's 2.5 s computer-use deadline (main.mjs CUA_STOP_TIMEOUT_MS) passes: the startup retain dialog. After
// Quit again the driver has answered, cleanup completes and the app exits 1. No timing race either way.
const STARTUP_PLAIN = /^Murage is still stopping computer control, so it has not closed yet\. Your data is kept\. Wait about a minute, then choose Quit again\. If it still does not close, you can force quit Murage from your operating system\.$/;

test("SE25 a failed startup whose cleanup cannot finish shows plain words with Quit again and Open diagnostics (real main.mjs startup settle)", { skip: process.platform !== "linux", timeout: 120_000 }, () => {
  const { dialogs, opened, exits, quits, logs } = runRealMain({ MURAGE_TEST_READY: "1", DISPLAY: ":99", XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "" }, ({ scratch, userData }) => {
    const bin = path.join(scratch, "driver");
    fs.mkdirSync(bin, { mode: 0o700 });
    fs.writeFileSync(path.join(bin, "cua-driver"), `#!/bin/sh\nfor i in $(seq 300); do [ -e '${path.join(scratch, "released")}' ] && exit 3; sleep 0.1; done\nexit 3\n`, { mode: 0o700 });
    fs.writeFileSync(path.join(userData, "cua-local-control.json"), JSON.stringify({ schemaVersion: 2, linuxLocalControlEnabled: true }), { mode: 0o600 });
    return { CUA_DRIVER_PATH: path.join(bin, "cua-driver"), MURAGE_DEV_DATA_DIR: path.join(scratch, "dev-data"), MURAGE_TEST_RELEASE: path.join(scratch, "released") };
  });
  assert.equal(dialogs[0]?.title, "Murage could not open this installation", "desktop startup did not fail");
  const still = dialogs.filter(dialog => dialog.title === "Murage is still closing");
  assert.ok(still.length >= 1, "startup cleanup showed no still-closing dialog");
  assert.deepEqual({ ...still[0], message: STARTUP_PLAIN.test(still[0].message) ? "<plain>" : still[0].message },
    { kind: "showMessageBox", title: "Murage is still closing", message: "<plain>", buttons: ["Quit again", "Open diagnostics"] });
  assert.doesNotMatch(still[0].message, /computer-use|Cleanup is waiting|Installation ownership|lease/);
  assert.deepEqual(opened, [logs]);
  assert.equal(still.length, 2);
  assert.deepEqual(exits, [1]);
  assert.equal(quits, 0, "the dialog came from the quit handler, not the startup site");
});
