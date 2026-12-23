// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 browserfix (owner report 12-09): opening the bot's own browser panel before the bot has taken a step showed
// "Live" over a blank "Waiting for the page..." forever. agent-browser 0.45 answers `stream status` without starting
// Chrome, and the panel's connect only asked `stream status`, so no page and no frame ever came.
// Entry point: browserOwnerSessionRequest, the function GET /api/bots/:id/browser and /browser/frame call
// (server/index.ts, route /^\/api\/bots\/([^/]+)\/browser(\/frame)?$/). The REAL controller (UnifiedBrowserController)
// and the REAL relay (createNativeBrowser). Declared fakes: the engine command line (0.45's launch rule, as in
// browser-legacy-close-native.test.ts), its stream port (a screencast that has frames only once Chrome runs), the Linux
// sandbox preparation and the maintenance close.
// Owners: fix + witness = q1026-browserfix (r3); ruling = MAIN.
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

vi.mock("./browser-sandbox.ts", () => ({ ensureBrowserSandboxAccess: async () => {} }));
import { UnifiedBrowserController } from "./browser-control.ts";
import { createNativeBrowser } from "./browser-native-relay.ts";
import { ownedCloseCli } from "./browser-owned-close.ts";
import { browserOwnerSessionRequest } from "./browser-owner-session.ts";

const scratch: string[] = [];
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const witness = it.skipIf(process.platform === "win32");

/** The engine's screencast: it sends frames only while Chrome runs (a page exists), as agent-browser's stream does. */
async function screencast(launched: () => boolean) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  let seq = 0;
  const tick = setInterval(() => {
    if (!launched()) return;
    for (const client of wss.clients) client.send(JSON.stringify({ type: "frame", seq: ++seq, data: "iVBORw0KGgo=", metadata: { deviceWidth: 1280, deviceHeight: 800 } }));
  }, 25);
  closers.push(() => new Promise<void>((resolve) => { clearInterval(tick); for (const client of wss.clients) client.terminate(); wss.close(() => resolve()); }));
  return (wss.address() as { port: number }).port;
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "murage-panelframe-")); scratch.push(dir);
  const state = join(dir, "launched"), cliLog = join(dir, "cli.log"), cli = join(dir, "cli.mjs");
  const port = await screencast(() => existsSync(state));
  writeFileSync(cli, `import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2).filter((arg) => arg !== "--json"), verb = args.slice(0, 2).join(" ");
appendFileSync(${JSON.stringify(cliLog)}, verb + "\\n");
// 0.45: these answer from the daemon without starting Chrome; every other command starts it first.
const skipsLaunch = verb === "get cdp-url" || args[0] === "close" || args[0] === "stream";
if (!skipsLaunch) writeFileSync(${JSON.stringify(state)}, "1");
const response = args[0] === "stream" ? { success: true, data: { port: ${port} }, error: null } : { success: true, data: { url: "about:blank" }, error: null };
process.stdout.write(JSON.stringify(response));`);
  vi.spyOn(ownedCloseCli, "run").mockResolvedValue({ code: 0, stdout: JSON.stringify({ launchId: null, closed: true, path: "not_running", groupExhausted: true, treeExhausted: false, outsideSeen: 0, unconfirmed: null }) });
  // The bot's own browser (no AGENT_BROWSER_CDP), fresh profile, engine idle: nothing has started Chrome yet.
  const spec = { command: process.execPath, args: [cli], env: { PATH: process.env.PATH ?? "", HOME: dir, AGENT_BROWSER_SOCKET_DIR: dir, AGENT_BROWSER_SESSION: "panelframe", AGENT_BROWSER_RESTORE_SAVE: "never" } };
  const controller = new UnifiedBrowserController({ stateFile: join(dir, "control.json"), createNative: (given) => { const native = createNativeBrowser(given, { cliPrefix: [cli] }); closers.push(() => native.close().catch(() => {})); return native; } });
  const key = "bot-panel";
  await controller.register(key, spec, "bot-panel");
  const bot = { id: "bot-panel", name: "Sable", selectionRevision: 0 };
  const request = (frameGeneration?: number) => browserOwnerSessionRequest({
    controller, lifecycle: {} as never, bot: () => bot, currentKey: () => key, bind: async () => ({ key }),
    owner: "owner-desktop", canReclaim: true, active: () => true, afterHoldEnded: () => {},
  }, "GET", {}, frameGeneration);
  return { request, launched: () => existsSync(state), cli: () => (existsSync(cliLog) ? readFileSync(cliLog, "utf8") : "").split("\n").filter(Boolean) };
}

witness("BF1026-P1: the panel's GET on a bot browser nothing has started yet gets a page frame, not a blank 'Waiting for the page' forever", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  const panel = await fixture();
  expect(panel.launched()).toBe(false);
  // The panel polls the status, then the frame, as UnifiedBrowserPanel does.
  let frame: unknown = null, status: { connected?: boolean; generation?: number } = {};
  for (let i = 0; i < 80 && !frame; i++) {
    status = await panel.request() as typeof status;
    if (status.connected && Number.isSafeInteger(status.generation)) frame = await panel.request(status.generation);
    if (!frame) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(status.connected).toBe(true);
  expect(frame).toMatchObject({ width: 1280, height: 800 });
  // The cause, not just the symptom: a command that needs Chrome ran before the first stream status.
  const log = panel.cli();
  const launching = log.findIndex((verb) => !["stream status", "get cdp-url"].includes(verb) && !verb.startsWith("close"));
  expect(launching).toBeGreaterThanOrEqual(0);
  expect(launching).toBeLessThan(log.indexOf("stream status"));
}, 30_000);
