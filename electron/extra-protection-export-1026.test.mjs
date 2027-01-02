// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H71 (Sean 10-28; design 6.2), the export entry: the real main.mjs "desktop:export-diagnostics" handler (the Export diagnostics
// button) saves a report that carries the Diagnostics card's "Extra protection on this computer" line from the server's answer, and
// nothing while the server is still checking. main.mjs is loaded in a child under an inert Electron stub (as
// perm-open-settings.node-test.mjs does); dialog answers the save dialog with a file in a scratch dir, and a loopback stand-in for
// the server answers on the port main.mjs reads. The desktop secret comes through main.mjs's own dev handshake (/api/desktop-secret).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const electronDir = path.dirname(fileURLToPath(import.meta.url));
const STUBBED = ["app", "ipcMain", "shell", "dialog"];

function electronNamedImports() {
  const names = new Set(STUBBED);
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
import http from "node:http";
import fs from "node:fs";
const exportNames = JSON.parse(process.env.MURAGE_TEST_ELECTRON_EXPORTS);
const stubbed = JSON.parse(process.env.MURAGE_TEST_STUBBED);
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
    const lines = exportNames.filter((name) => !stubbed.includes(name))
      .map((name) => "export const " + name + " = inert(" + JSON.stringify(name) + ");");
    return { format: "module", shortCircuit: true, source: [
      "const record = globalThis.__murageExport;",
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
      "export const shell = { openExternal: async () => {}, openPath: async () => '', showItemInFolder() {} };",
      "export const dialog = { showSaveDialog: async () => ({ canceled: false, filePath: record.reportPath }), showMessageBox: async () => { record.questions++; return { response: record.response }; }, showOpenDialog: async () => ({ canceled: true, filePaths: [] }) };",
      ...lines,
    ].join("\n") };
  },
});
const SECRET = "fixture-surface-proof";
const states = JSON.parse(process.env.MURAGE_TEST_STATES);
const record = globalThis.__murageExport = { handles: new Map(), questions: 0, response: JSON.parse(process.env.MURAGE_TEST_RESPONSE).answer, reportPath: process.env.MURAGE_TEST_REPORT, answer: null, proven: [] };
const server = http.createServer((req, res) => {
  if (req.url === "/api/desktop-secret") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ secret: SECRET })); return; }
  if (req.url === "/api/diagnostics/protection") {
    const proven = req.headers["x-murage-surface"] === "desktop" && req.headers["x-murage-surface-secret"] === SECRET;
    record.proven.push(proven);
    if (!proven) { res.statusCode = 403; res.end("{}"); return; }
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ extraProtection: record.answer })); return;
  }
  res.statusCode = 404; res.end("{}");
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(8799, "127.0.0.1", resolve); });
try {
  await import(process.env.MURAGE_TEST_MAIN_URL);
  // main.mjs's own dev handshake fetches the desktop secret from the server (ensureDesktopSurfaceSecret); any gated handler runs it.
  const handshake = record.handles.get("model-signin:cancel");
  if (typeof handshake !== "function") throw new Error("main.mjs registers no model-signin:cancel handler, so the desktop secret handshake never ran");
  await handshake({}, "fixture").catch(() => {});
  const exportHandler = record.handles.get("desktop:export-diagnostics");
  const reports = {};
  for (const state of states) {
    record.answer = state;
    fs.rmSync(record.reportPath, { force: true });
    const saved = await exportHandler({ sender: {} });
    reports[String(state)] = { saved, text: saved ? fs.readFileSync(saved, "utf8") : null };
  }
  process.stdout.write("MURAGE_EXPORT " + JSON.stringify({ ok: true, reports, proven: record.proven, questions: record.questions }) + "\n");
  server.close(); process.exit(0);
} catch (error) {
  process.stdout.write("MURAGE_EXPORT " + JSON.stringify({ ok: false, error: String(error?.stack ?? error) }) + "\n");
  server.close(); process.exit(1);
}
`;

function exportThroughMain(states, response, dumps = false) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "murage-export-protection-")));
  try {
    const home = path.join(scratch, "home");
    const userData = path.join(scratch, "user-data");
    const dataDir = path.join(scratch, "data");
    for (const directory of [home, userData, dataDir]) fs.mkdirSync(directory, { recursive: true });
    const paths = { home, userData, sessionData: userData, logs: path.join(userData, "logs"), temp: scratch,
      appData: scratch, downloads: scratch, desktop: scratch, documents: scratch, exe: process.execPath, crashDumps: path.join(userData, "dumps") };
    const output = path.join(scratch, "output");
    fs.mkdirSync(output);
    if (dumps) {
      fs.mkdirSync(paths.crashDumps);
      fs.writeFileSync(path.join(paths.crashDumps, "local.dmp"), "private fixture words");
      fs.mkdirSync(paths.logs);
      fs.writeFileSync(path.join(paths.logs, "desktop-crashes.log"), "event=render-process-gone reason=crashed exitCode=7 private fixture words\n");
    }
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
        MURAGE_TEST_STUBBED: JSON.stringify(STUBBED),
        MURAGE_TEST_ELECTRON_PATHS: JSON.stringify(paths),
        MURAGE_TEST_REPORT: path.join(output, "report.txt"), MURAGE_TEST_RESPONSE: JSON.stringify({ answer: response }),
        MURAGE_TEST_STATES: JSON.stringify(states),
      },
    });
    expect(result.error, String(result.error)).toBeUndefined();
    const line = result.stdout.split("\n").find((entry) => entry.startsWith("MURAGE_EXPORT "));
    expect(line, `main.mjs produced no report (status ${result.status}):\n${result.stdout}\n${result.stderr}`).toBeTruthy();
    const report = JSON.parse(line.slice("MURAGE_EXPORT ".length));
    expect(report.error).toBeUndefined();
    if (dumps) expect(fs.readFileSync(path.join(paths.crashDumps, "local.dmp"), "utf8")).toBe("private fixture words");
    return { ...report, files: fs.readdirSync(output), mode: fs.statSync(path.join(output, "report.txt")).mode };
  } finally {
    safeWipeSync(scratch);
  }
}

it("main.mjs Export diagnostics saves the card's extra protection line from the server, nothing while checking, never sandbox", () => {
  const { reports, proven, questions, files } = exportThroughMain(["on", "not-available", "checking"]);
  expect([questions, files]).toEqual([0, ["report.txt"]]);
  const lineOf = (state) => reports[state].text.split("\n").filter((text) => text.startsWith("Extra protection on this computer"));
  for (const state of ["on", "not-available", "checking"]) expect(reports[state].saved, `${state}: the report was saved`).toBeTruthy();
  expect(lineOf("on"), "on: the saved report carries the card's line").toEqual(["Extra protection on this computer: On"]);
  expect(lineOf("not-available"), "not-available: the saved report carries the card's line").toEqual(["Extra protection on this computer: Not available"]);
  expect(lineOf("checking"), "checking: nothing while the server is still checking").toEqual([]);
  expect(proven, "every read of the line carried the desktop surface proof").toEqual([true, true, true]);
  for (const state of ["on", "not-available", "checking"]) expect(reports[state].text).not.toMatch(/sandbox/i);
}, 90_000);

it.each([0, 1, undefined])("CRASHRAW saves only filtered text without a second dialog (answer %s)", response => {
  const { reports, questions, files, mode } = exportThroughMain(["on"], response, true);
  expect([questions, files, reports.on.text.includes("reason=crashed"), reports.on.text.includes("private fixture words")])
    .toEqual([0, ["report.txt"], true, false]);
  if (process.platform !== "win32") expect(mode & 0o777).toBe(0o600);
});
