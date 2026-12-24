// Open System Settings on the Mac card (q1025-macperm): the real main.mjs
// perm:open-settings listener must land on the exact Privacy pane. main.mjs is
// loaded in a child under an inert Electron stub (as main-ipc-trust does) on a
// simulated darwin; only electron's shell records calls, and the owned-window
// gate is passed through because no main window exists before app readiness.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const electronDir = path.dirname(fileURLToPath(import.meta.url));

function electronNamedImports() {
  const names = new Set(["app", "ipcMain", "shell"]);
  for (const name of fs.readdirSync(electronDir).filter((file) => file.endsWith(".mjs"))) {
    const source = fs.readFileSync(path.join(electronDir, name), "utf8");
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']electron["']/g)) {
      for (const part of match[1].split(",")) {
        const imported = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (imported) names.add(imported);
      }
    }
  }
  return [...names].sort();
}

const childSource = String.raw`
import { registerHooks } from "node:module";
const exportNames = JSON.parse(process.env.MURAGE_TEST_ELECTRON_EXPORTS);
const gateUrl = new URL("./main-ipc-trust.mjs", process.env.MURAGE_TEST_MAIN_URL).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") return { url: "murage-test:electron", format: "module", shortCircuit: true };
    if (specifier === "./main-ipc-trust.mjs" && context.parentURL === process.env.MURAGE_TEST_MAIN_URL) {
      return { url: "murage-test:gate", format: "module", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "murage-test:gate") return { format: "module", shortCircuit: true, source:
      "export * from " + JSON.stringify(gateUrl) + "; export function createOwnedMainIpc({ ipcMain }) { return ipcMain; }" };
    if (url !== "murage-test:electron") return nextLoad(url, context);
    const lines = exportNames.filter((name) => !["app", "ipcMain", "shell"].includes(name))
      .map((name) => "export const " + name + " = inert(" + JSON.stringify(name) + ");");
    return { format: "module", shortCircuit: true, source: [
      "const record = globalThis.__murageSettings;",
      "function inert(label) {",
      "  return new Proxy(function () {}, {",
      "    get(_t, key) { if (key === 'then' || key === Symbol.iterator) return undefined; if (key === Symbol.toPrimitive) return () => ''; return inert(label + '.' + String(key)); },",
      "    apply() { return inert(label + '()'); }, construct() { return inert('new ' + label); },",
      "  });",
      "}",
      "const paths = JSON.parse(process.env.MURAGE_TEST_ELECTRON_PATHS);",
      "export const app = new Proxy({ isPackaged: false, getPath: (name) => paths[name] ?? paths.userData, getVersion: () => '0.0.0-test', getName: () => 'Murage',",
      "  requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}) },",
      "  { get(target, key) { return key in target ? target[key] : key === 'then' ? undefined : inert('app.' + String(key)); } });",
      "export const ipcMain = { handle(channel, listener) { record.handles.set(channel, listener); }, on() {}, once() {}, removeHandler() {}, removeListener() {}, removeAllListeners() {} };",
      "export const shell = { openExternal: async (url) => { record.calls.push(url); }, openPath: async (file) => { record.calls.push(file); return ''; }, showItemInFolder() {} };",
      ...lines,
    ].join("\n") };
  },
});
globalThis.__murageSettings = { handles: new Map(), calls: [] };
Object.defineProperty(process, "platform", { value: "darwin" });
try {
  await import(process.env.MURAGE_TEST_MAIN_URL);
  const record = globalThis.__murageSettings;
  const listener = record.handles.get("perm:open-settings");
  const opened = {};
  for (const pane of JSON.parse(process.env.MURAGE_TEST_PANES)) {
    record.calls.length = 0;
    await listener({}, pane);
    opened[String(pane)] = [...record.calls];
  }
  process.stdout.write("MURAGE_SETTINGS " + JSON.stringify({ ok: true, opened }) + "\n");
  process.exit(0);
} catch (error) {
  process.stdout.write("MURAGE_SETTINGS " + JSON.stringify({ ok: false, error: String(error?.stack ?? error) }) + "\n");
  process.exit(1);
}
`;

function openPanesThroughMain(panes) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "murage-perm-settings-")));
  try {
    const home = path.join(scratch, "home");
    const userData = path.join(scratch, "user-data");
    const dataDir = path.join(scratch, "data");
    for (const directory of [home, userData, dataDir]) fs.mkdirSync(directory, { recursive: true });
    const paths = { home, userData, sessionData: userData, logs: path.join(userData, "logs"), temp: scratch,
      appData: scratch, downloads: scratch, desktop: scratch, documents: scratch, exe: process.execPath };
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) {
      if (key.startsWith("MURAGE_") || key.startsWith("ELECTRON_")) delete environment[key];
    }
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", childSource], {
      windowsHide: true, cwd: scratch, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
      env: {
        ...environment, HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: dataDir, MURAGE_USER_DATA: userData,
        MURAGE_TEST_MAIN_URL: pathToFileURL(path.join(electronDir, "main.mjs")).href,
        MURAGE_TEST_ELECTRON_EXPORTS: JSON.stringify(electronNamedImports()),
        MURAGE_TEST_ELECTRON_PATHS: JSON.stringify(paths),
        MURAGE_TEST_PANES: JSON.stringify(panes),
      },
    });
    assert.equal(result.error, undefined, String(result.error));
    const line = result.stdout.split("\n").find((entry) => entry.startsWith("MURAGE_SETTINGS "));
    assert.ok(line, `main.mjs produced no report (status ${result.status}):\n${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(line.slice("MURAGE_SETTINGS ".length));
    assert.equal(report.error, undefined);
    return report.opened;
  } finally {
    safeWipeSync(scratch);
  }
}

test("main.mjs perm:open-settings opens the card's Privacy pane, and System Settings itself for anything else", () => {
  const opened = openPanesThroughMain(["accessibility", "screen", "toString", "x-apple.systempreferences:evil"]);
  assert.deepEqual(opened, {
    accessibility: ["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
    screen: ["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"],
    toString: ["/System/Applications/System Settings.app"],
    "x-apple.systempreferences:evil": ["/System/Applications/System Settings.app"],
  });
});
