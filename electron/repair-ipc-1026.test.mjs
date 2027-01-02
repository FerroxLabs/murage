// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE04 + SE06 (1.0.26), the main-process half. The renderer's Open log (stopped banner) and the computer-limit list with
// Remove call the desktop bridge; before, the bridge had no such members and main no such handlers, so the banner could only name a
// path and the limit card could only say "remove an old computer". Entry point: the real preload.cjs bridge (run as the renderer gets
// it) -> the real owned-main gate (createOwnedMainIpc, main window sender) -> the handlers main registers (repair-ipc.mjs) -> the real
// os-shell and the real companion account service. Only Electron's transport, its shell.openPath and the control plane are fakes; the
// real main.mjs registration is read with the IPC inventory harness (main.mjs under an inert Electron).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";
import { createOwnedMainIpc } from "./main-ipc-trust.mjs";
import { isOwnedMainSender } from "./main-trust.mjs";
import { createOsShell } from "./os-shell.mjs";
import { ControlPlaneError } from "./control-plane-client.mjs";
import { createCompanionAccountService } from "./companion-account-service.mjs";
import { loadIpcInventory } from "./ipc-inventory-harness.mjs";

const electronDir = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = "http://127.0.0.1:8799";
const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "se04-logs-"));
afterAll(() => fs.rmSync(logsDir, { recursive: true, force: true }));

// the main window as main's gate sees it, and the bridge the renderer in that window gets
const frame = { url: `${ORIGIN}/`, parent: null, detached: false };
const sender = { mainFrame: frame, isDestroyed: () => false };
const mainWindow = { webContents: sender, isDestroyed: () => false };
const handlers = new Map();
const gate = createOwnedMainIpc({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on: (channel, fn) => handlers.set(channel, fn) },
  isTrusted: (event) => isOwnedMainSender(event, { window: mainWindow, origin: ORIGIN }),
  popout: { windowFor: () => undefined, origin: () => ORIGIN } });
function bridge() {
  let exposed = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (_key, value) => { exposed = value; } },
    ipcRenderer: { send() {}, sendSync: () => "", on() {}, removeListener() {},
      invoke: async (channel, ...args) => { const fn = handlers.get(channel); if (!fn) throw new Error(`No handler registered for '${channel}'`); return fn({ sender, senderFrame: frame }, ...args); } },
    webUtils: { getPathForFile: () => "" },
  };
  vm.runInNewContext(fs.readFileSync(path.join(electronDir, "preload.cjs"), "utf8"), { require: () => electron, process: { platform: "win32", argv: ["electron", `--murage-renderer-origin=${ORIGIN}`] },
    location: { origin: ORIGIN }, URL, queueMicrotask, setTimeout, console });
  return exposed;
}

const THIS_COMPUTER = "11111111-1111-4111-8111-111111111111";
const OLD_COMPUTER = { id: "44444444-4444-4444-8444-444444444444", clientInstanceId: "55555555-5555-4555-8555-555555555555", name: "Old laptop", platform: "win32" };
function limitedAccount() {
  const installations = [{ ...OLD_COMPUTER }];
  const client = {
    health: vi.fn(async () => true), requestOTP: vi.fn(async (email) => ({ email })),
    verifyOTP: vi.fn(async (email) => ({ accountToken: `signed.${"a".repeat(80)}`, user: { id: "user-1", email } })),
    ensureInstallation: vi.fn(async ({ clientInstanceId }) => {
      if (installations.some((installation) => installation.clientInstanceId !== clientInstanceId)) throw new ControlPlaneError("installation_limit_reached", 409);
      installations.push({ id: "22222222-2222-4222-8222-222222222222", clientInstanceId, name: "New computer", platform: "win32" });
      return { installation: installations.at(-1), credential: `murage_install_${"b".repeat(22)}.${"c".repeat(43)}`, credentialExpiresAt: Date.now() + 10_000 };
    }),
    ensureEndpoint: vi.fn(async () => ({ endpoint: { url: "https://c-opaque.murage.ai" }, connectorToken: `eyJ${"d".repeat(100)}` })),
    listInstallations: vi.fn(async () => installations.map((installation) => ({ ...installation }))),
    revokeInstallation: vi.fn(async (_token, id) => { installations.splice(installations.findIndex((installation) => installation.id === id), 1); }),
    deleteEndpoint: vi.fn(async () => {}), signOut: vi.fn(async () => {}),
  };
  let document = {};
  const service = createCompanionAccountService({ client, readCredentials: () => structuredClone(document),
    updateCredentials: async (derive) => (document = structuredClone(await derive(structuredClone(document)))),
    identity: { name: "New computer", platform: "win32", appVersion: "1.0.26" }, newClientInstanceId: () => THIS_COMPUTER,
    activatePersistedEndpoint: vi.fn(async () => ({ status: "ready", ready: true })), stopManagedEndpoint: vi.fn(async () => {}),
    managedConnectionState: () => ({ status: "ready", ready: true }), companionIsOn: () => true });
  return { client, service };
}

// main's handlers, registered once through the gate with the real os-shell and the real account service (fake control plane)
const opened = [];
let repair;
async function mainSide() {
  if (repair) return repair;
  const { registerRepairIpc, serverLogFile } = await import("./repair-ipc.mjs");
  const shell = createOsShell({ openExternal: async () => {}, showItemInFolder: () => {}, openPath: async (file) => { opened.push(file); return ""; } }, {});
  const account = limitedAccount();
  registerRepairIpc(gate, { logsDir, openPath: (file) => shell.openPath(file), accountService: () => account.service });
  return (repair = { serverLogFile, ...account });
}
const registeredByMain = (channels) => loadIpcInventory({ electronDir }).handles.filter((channel) => channels.includes(channel)).sort();

it("SE04 the stopped banner's Open log reaches main's handler through the main window's gate and opens this computer's server log", async () => {
  const api = bridge();
  // the bridge member the banner calls (base: none, so the banner could only name a path)
  expect(typeof api?.openServerLog, "the stopped banner's Open log").toBe("function");
  // the real main.mjs registers the channel (through its owned gate)
  expect(registeredByMain(["desktop:open-server-log"]), "main.mjs registers Open log").toEqual(["desktop:open-server-log"]);
  const { serverLogFile } = await mainSide();
  // Open log opens THIS computer's server.log, the same file the banner names (publishServerLifecycle: serverLogFile(logs))
  expect(await api.openServerLog()).toBe(true);
  expect(opened, "Open log opens this computer's server log").toEqual([path.join(logsDir, "server.log")]);
  expect(serverLogFile(logsDir), "the banner's path is the opened file").toBe(opened[0]);
  // another frame (not the main window's top frame) is refused before the handler runs
  await expect(handlers.get("desktop:open-server-log")({ sender, senderFrame: { ...frame, parent: frame } })).rejects.toThrow();
  expect(opened).toHaveLength(1);
}, 120_000);

it("SE06 at the computer limit the bridge lists the account's other computer and Remove frees the slot, through main's handlers", async () => {
  const api = bridge();
  // the bridge members the limit card calls (base: none, so "remove an old computer" named a step that did not exist)
  expect(typeof api?.companionAccount?.computers, "the computer-limit list").toBe("function");
  expect(typeof api?.companionAccount?.removeComputer, "the computer-limit Remove").toBe("function");
  expect(registeredByMain(["companion-account:computers", "companion-account:remove-computer"]), "main.mjs registers the list and Remove")
    .toEqual(["companion-account:computers", "companion-account:remove-computer"]);
  const { client, service } = await mainSide();
  await service.requestCode("owner@example.com");
  expect(await service.verifyCode("owner@example.com", "12345678")).toMatchObject({ status: "error", computerLimit: true });
  expect(await api.companionAccount.computers(), "the limit card lists the other computer").toEqual([{ id: OLD_COMPUTER.id, name: "Old laptop", platform: "win32" }]);
  expect(await api.companionAccount.removeComputer(OLD_COMPUTER.id), "Remove frees the slot").toEqual([]);
  expect(client.revokeInstallation, "Remove revokes the chosen computer").toHaveBeenCalledWith(`signed.${"a".repeat(80)}`, OLD_COMPUTER.id);
  expect(await service.retry()).toMatchObject({ status: "ready" });
}, 120_000);

// SE04, the banner's path: publishServerLifecycle (main.mjs) runs only with a main window, which the inert-Electron harness never
// makes, so its real source is run here with a fake window and app (the approval-notification-state.node-test.mjs pattern). The state
// main pushes to the banner names the same file Open log opens, under THIS computer's logs folder, never a macOS path elsewhere.
it("SE04 the stopped state main pushes to the banner names this computer's server log, the file Open log opens", async () => {
  const source = fs.readFileSync(path.join(electronDir, "main.mjs"), "utf8");
  const start = source.indexOf("function publishServerLifecycle(");
  expect(start, "main.mjs publishServerLifecycle").toBeGreaterThan(0);
  let depth = 0, end = start;
  for (let i = source.indexOf("{", start); i < source.length; i++) { if (source[i] === "{") depth++; else if (source[i] === "}" && --depth === 0) { end = i + 1; break; } }
  const { serverLogFile } = await import("./repair-ipc.mjs").catch(() => ({ serverLogFile: (dir) => path.join(dir, "server.log") }));
  const sent = [];
  const context = { path, serverLogFile, app: { getPath: (name) => name === "logs" ? logsDir : path.join(logsDir, "not-logs", name) }, loadFailureRecoveries: new WeakMap(),
    mainWindow: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, state) => sent.push({ channel, state }) } }, serverLifecycleState: null };
  vm.runInNewContext(`${source.slice(start, end)}; publishServerLifecycle({ state: "failed", since: 1, attempt: 3 });`, context);
  expect(sent.map((entry) => entry.channel)).toEqual(["server-lifecycle:state"]);
  expect(sent[0].state.logPath, "the banner names this computer's server log").toBe(path.join(logsDir, "server.log"));
});


it("the macOS payment return opens a closed window, raises an existing one and ignores other actions", () => {
  const links = [
    { ready: false, link: "murage://open" },
    { ready: true, link: "murage://elsewhere" },
    { ready: true, link: "murage://open/other" },
    { ready: true, link: "murage://open" },
    { ready: true, window: true, link: "murage://open?ignored#ignored" },
  ];
  const { openActions } = loadIpcInventory({ electronDir, env: { MURAGE_TEST_OPEN_URLS: JSON.stringify(links) } });
  expect(openActions).toEqual(["handled", "handled", "open", "handled", "restore", "show", "focus"]);
});
