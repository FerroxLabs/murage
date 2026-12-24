// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 browserlaunch: the bot's first browser step on a fresh profile starts the browser. agent-browser 0.45 (shipped since
// 1.0.24) answers `get cdp-url` with "Browser not launched" until some other command has started Chrome (0.36 started it
// itself; EC2 gate Mac probe of the public 1.0.24 bundle). Murage's page check asks `get cdp-url` before the bot's first step,
// so every first step failed with browser_not_running and the step itself was never sent.
// The REAL controller (UnifiedBrowserController), the REAL relay (createNativeBrowser) and the REAL page check
// (BrowserDocumentGuard). Declared fakes, none of them the thing under test: the engine command line (0.45's launch rule),
// the engine's MCP process, a DevTools endpoint standing in for Chrome, the Linux sandbox preparation and the maintenance close.
// Owners: fix + witness = q1026-browserlaunch; ruling = MAIN.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

vi.mock("./browser-sandbox.ts", () => ({ ensureBrowserSandboxAccess: async () => {} }));
import { UnifiedBrowserController } from "./browser-control.ts";
import { createNativeBrowser, type NativeBrowser } from "./browser-native-relay.ts";
import { ownedCloseCli } from "./browser-owned-close.ts";

const scratch: string[] = [];
const closers: (() => Promise<unknown> | unknown)[] = [];
const daemons: { kill: (signal: NodeJS.Signals) => unknown }[] = [];
afterEach(async () => {
  // The daemon goes first, as at an engine's exit: the relay's close then finds no session process to wait for.
  for (const daemon of daemons.splice(0)) daemon.kill("SIGKILL");
  for (const close of closers.splice(0).reverse()) await close();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.restoreAllMocks();
});
// Windows runs only Murage's bundled, identity-verified engine, which this stand-in cannot be.
const witness = it.skipIf(process.platform === "win32");

/** A DevTools endpoint with one blank page and no private field: the page check finds nothing to protect. */
async function fakeChrome() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  closers.push(() => new Promise<void>((resolve) => { for (const client of wss.clients) client.terminate(); wss.close(() => resolve()); }));
  wss.on("connection", (socket) => socket.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    const reply = (result: unknown) => socket.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result }));
    switch (m.method) {
      case "Target.getTargets": return reply({ targetInfos: [{ targetId: "PAGE1", type: "page", url: "about:blank" }] });
      case "Target.attachToTarget": return reply({ sessionId: "s-PAGE1" });
      case "Page.getFrameTree": return reply({ frameTree: { frame: { id: "f1" } } });
      case "Page.createIsolatedWorld": return reply({ executionContextId: 7 });
      case "Runtime.evaluate": return reply({ result: { type: "boolean", value: false } });
      case "DOM.getDocument": return reply({ root: { children: [] } });
      default: return reply({});
    }
  }));
  // Chrome exits (the engine's idle exit): every DevTools connection to it ends.
  const exit = () => { for (const client of wss.clients) client.terminate(); };
  return { port: (wss.address() as { port: number }).port, exit };
}

/** The engine as 0.45 behaves: `launched` is whether its daemon has started Chrome. `launchMs`: how long starting Chrome
 * takes. `cdpError`: `get cdp-url` fails with this other reason. `commandBoundMs`: the relay's bound for a running engine.
 * `chromeRunning`: an earlier turn already started Chrome. `neverLaunches`: commands answer but Chrome never starts. */
async function fixture(options: { launchMs?: number; cdpError?: string; commandBoundMs?: number; chromeRunning?: boolean; neverLaunches?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "murage-firstlaunch-")); scratch.push(dir);
  const chrome = await fakeChrome(), port = chrome.port;
  // The session's daemon stands in as a sleeping child of the test, never the test's own process.
  const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  daemons.push(daemon);
  const state = join(dir, "launched"), cliLog = join(dir, "cli.log"), mcpLog = join(dir, "mcp.log");
  const cli = join(dir, "cli.mjs"), mcp = join(dir, "mcp.mjs");
  if (options.chromeRunning) writeFileSync(state, "1");
  writeFileSync(cli, `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2).filter((arg) => arg !== "--json"), verb = args.slice(0, 2).join(" ");
appendFileSync(${JSON.stringify(cliLog)}, verb + "\\n");
// 0.45: these answer from the daemon without starting Chrome; every other command starts it first.
const skipsLaunch = verb === "get cdp-url" || args[0] === "close" || args[0] === "stream";
// The first command starts the session's daemon, which writes its pid file (Chrome or not); the relay reads it.
writeFileSync(${JSON.stringify(join(dir, "firstlaunch.pid"))}, "${daemon.pid}");
let response;
if (verb === "get cdp-url" && ${JSON.stringify(options.cdpError ?? "")}) response = { success: false, data: null, error: ${JSON.stringify(options.cdpError ?? "")} };
else if (verb === "get cdp-url" && !existsSync(${JSON.stringify(state)})) response = { success: false, data: null, error: "Browser not launched" };
else {
  if (!skipsLaunch && !existsSync(${JSON.stringify(state)})) { const until = Date.now() + ${options.launchMs ?? 0}; while (Date.now() < until) {} }
  if (!skipsLaunch && !${options.neverLaunches ?? false}) writeFileSync(${JSON.stringify(state)}, "1");
  response = verb === "get cdp-url" ? { success: true, data: { cdpUrl: "ws://127.0.0.1:${port}/devtools/browser/fixture" }, error: null }
    : args[0] === "stream" ? { success: true, data: { port: ${port} }, error: null }
    : { success: true, data: { url: "about:blank" }, error: null };
}
process.exitCode = response.success ? 0 : 1;
process.stdout.write(JSON.stringify(response));`);
  writeFileSync(mcp, `import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  const name = String(rpc.params?.name ?? rpc.method);
  appendFileSync(${JSON.stringify(mcpLog)}, name + "\\n");
  // The MCP engine shares the session's daemon: a tool call starts Chrome.
  if (rpc.method === "tools/call") writeFileSync(${JSON.stringify(state)}, "1");
  const result = rpc.method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "firstlaunch-fake-engine", version: "1" } }
    : rpc.method === "tools/list" ? { tools: [{ name: "agent_browser_open", inputSchema: { type: "object" } }] }
    : { content: [{ type: "text", text: "opened " + JSON.stringify(rpc.params?.arguments ?? {}) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }) + "\\n");
}`);
  vi.spyOn(ownedCloseCli, "run").mockResolvedValue({ code: 0, stdout: JSON.stringify({ launchId: null, closed: true, path: "not_running", groupExhausted: true, treeExhausted: false, outsideSeen: 0, unconfirmed: null }) });
  // The bot's own browser (no AGENT_BROWSER_CDP), no saved session, no daemon yet: a fresh profile.
  const spec = { command: process.execPath, args: [mcp], env: { PATH: process.env.PATH ?? "", HOME: dir, AGENT_BROWSER_SOCKET_DIR: dir, AGENT_BROWSER_SESSION: "firstlaunch", AGENT_BROWSER_RESTORE_SAVE: "never" } };
  let native: NativeBrowser | undefined;
  const controller = new UnifiedBrowserController({ stateFile: join(dir, "control.json"), createNative: (given) => { native = createNativeBrowser(given, { cliPrefix: [cli], ...(options.commandBoundMs ? { commandBoundMs: options.commandBoundMs } : {}) }); closers.push(() => native!.close().catch(() => {})); return native; } });
  await controller.register("bot-first", spec);
  const sent = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean);
  return { controller, launched: () => existsSync(state), cli: () => sent(cliLog), mcp: () => sent(mcpLog),
    /** The engine's idle exit: Chrome is gone, the daemon is not. */
    idleExit: async () => { rmSync(state, { force: true }); chrome.exit(); await new Promise((resolve) => setTimeout(resolve, 300)); } };
}
const quiet = () => { vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); return vi.spyOn(console, "error").mockImplementation(() => {}); };

witness("BL1026-1: the bot's first browser step on a fresh profile starts the browser and runs, not browser_not_running", async () => {
  quiet();
  const engine = await fixture();
  expect(engine.launched()).toBe(false);
  const outcome = await engine.controller.dispatch("bot-first", "tools/call", { name: "agent_browser_open", arguments: { url: "https://example.com/" } }, () => true)
    .then((value) => ({ value }), (error: { code?: string; message?: string }) => ({ error: error.code ?? error.message }));
  expect(outcome).toEqual({ value: { content: [{ type: "text", text: 'opened {"url":"https://example.com/"}' }] } });
  // The step reached the engine, after the page check found the browser it had started.
  expect(engine.mcp()).toContain("agent_browser_open");
  expect(engine.launched()).toBe(true);
}, 30_000);

witness("BL1026-2: the page check starts Chrome with one get url, then asks the address again; never a second launch", async () => {
  quiet();
  const engine = await fixture();
  await engine.controller.dispatch("bot-first", "tools/call", { name: "agent_browser_open", arguments: { url: "https://example.com/" } }, () => true).catch(() => {});
  const first = engine.cli().slice(0, 3);
  expect(first).toEqual(["get cdp-url", "get url", "get cdp-url"]);
  expect(engine.cli().filter((verb) => verb === "get url")).toHaveLength(1);
}, 30_000);

witness("BL1026-3: a launch that fails stays a failure, with the engine's reason in the log (no retry loop)", async () => {
  const errors = quiet();
  // Chrome cannot start: every launching command fails with the engine's own reason.
  const failing = await (async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-firstlaunch-fail-")); scratch.push(dir);
    const cli = join(dir, "cli.mjs"), log = join(dir, "cli.log");
    writeFileSync(cli, `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2).filter((arg) => arg !== "--json"), verb = args.slice(0, 2).join(" ");
appendFileSync(${JSON.stringify(log)}, verb + "\\n");
const response = verb === "get cdp-url" ? { success: false, data: null, error: "Browser not launched" } : { success: false, data: null, error: "Chrome exited before providing DevTools URL" };
process.exitCode = 1; process.stdout.write(JSON.stringify(response));`);
    const spec = { command: process.execPath, args: [cli], env: { PATH: process.env.PATH ?? "", HOME: dir, AGENT_BROWSER_SOCKET_DIR: dir, AGENT_BROWSER_SESSION: "firstlaunch-fail", AGENT_BROWSER_RESTORE_SAVE: "never" } };
    const controller = new UnifiedBrowserController({ stateFile: join(dir, "control.json"), createNative: (given) => { const native = createNativeBrowser(given, { cliPrefix: [cli] }); closers.push(() => native.close().catch(() => {})); return native; } });
    await controller.register("bot-fail", spec);
    return { controller, cli: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
  })();
  await expect(failing.controller.dispatch("bot-fail", "tools/call", { name: "agent_browser_open", arguments: { url: "https://example.com/" } }, () => true)).rejects.toMatchObject({ code: "browser_not_started" });
  // browserfix H02 (browser-native-relay.ts, ported by q1026-portui): the command that was to launch the engine failed, so the bot hears
  // "could not start" (its real cause), never "not running", which would tell it that its next call starts the browser.
  expect(failing.cli().slice(0, 2)).toEqual(["get cdp-url", "get url"]);
  expect(failing.cli().filter((verb) => verb === "get url")).toHaveLength(1);
  expect(errors.mock.calls.map((call) => String(call[0])).join("\n")).toContain("Chrome exited before providing DevTools URL");
}, 30_000);

const open = (engine: { controller: UnifiedBrowserController }, url = "https://example.com/") => engine.controller.dispatch("bot-first", "tools/call", { name: "agent_browser_open", arguments: { url } }, () => true)
  .then((value) => ({ value }), (error: { code?: string; message?: string }) => ({ error: error.code ?? error.message }));
const opened = (url = "https://example.com/") => ({ value: { content: [{ type: "text", text: `opened {"url":"${url}"}` }] } });

witness("BL1026-4: a slow first Chrome start gets the start bound, not the running-engine bound", async () => {
  quiet();
  // A packaged Mac's first launch is slow; the daemon is already running (it refused get cdp-url), Chrome is not.
  const engine = await fixture({ launchMs: 1500, commandBoundMs: 400 });
  expect(await open(engine)).toEqual(opened());
  expect(engine.cli().slice(0, 3)).toEqual(["get cdp-url", "get url", "get cdp-url"]);
}, 30_000);

witness("BL1026-5: after the engine's idle exit the next step starts Chrome again and runs", async () => {
  quiet();
  // Chrome is running (an earlier turn started it), so the first step needs no launch, on base as on the fix.
  const engine = await fixture({ chromeRunning: true });
  expect(await open(engine)).toEqual(opened());
  expect(engine.cli()).not.toContain("get url");
  // Every idle exit, not only the first one.
  for (const url of ["https://example.org/", "https://example.net/"]) {
    await engine.idleExit();
    expect(await open(engine, url)).toEqual(opened(url));
  }
  expect(engine.cli().filter((verb) => verb === "get url")).toHaveLength(2);
}, 30_000);

witness("BL1026-6: any other get cdp-url failure starts nothing: only the engine's own not-launched refusal does", async () => {
  const errors = quiet();
  const engine = await fixture({ cdpError: "connect ECONNREFUSED" });
  // browserfix H02: this get cdp-url is the fresh engine's first (launching) command and it failed, so "could not start", not "not running".
  expect(await open(engine)).toEqual({ error: "browser_not_started" });
  expect(engine.cli()).not.toContain("get url");
  // Only the not-launched probe is quiet (BL1026-7): any other refusal keeps its reason in the server log.
  expect(errors.mock.calls.map((call) => String(call[0])).join("\n")).toContain('engine command "get cdp-url" failed (exit 1): connect ECONNREFUSED');
}, 30_000);

const errorLines = (errors: { mock: { calls: unknown[][] } }) => errors.mock.calls.map((call) => String(call[0])).join("\n");

witness("BL1026-7: the page check's not-launched probe before the first step is no engine failure in the server log", async () => {
  const errors = quiet();
  const engine = await fixture();
  expect(await open(engine)).toEqual(opened());
  // The probe was asked and refused (this is the path under test), then answered after the launch.
  expect(engine.cli().slice(0, 3)).toEqual(["get cdp-url", "get url", "get cdp-url"]);
  // Linux browser ladder M1-D/M1-R (board :18441): the expected refusal was logged as '[err] [browser] engine command "get cdp-url" failed (exit 1): Browser not launched'.
  expect(errorLines(errors)).not.toContain("Browser not launched");
}, 30_000);

witness("BL1026-8: Chrome still not launched after the page check started it stays an engine failure in the server log", async () => {
  const errors = quiet();
  const engine = await fixture({ neverLaunches: true });
  expect(await open(engine)).toEqual({ error: "browser_not_running" });
  expect(engine.cli().slice(0, 3)).toEqual(["get cdp-url", "get url", "get cdp-url"]);
  expect(errorLines(errors)).toMatch(/engine command "get cdp-url" failed .*Browser not launched/u);
}, 30_000);
