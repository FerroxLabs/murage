// SPDX-License-Identifier: AGPL-3.0-or-later
// F32 browser ladder (1.0.25), the send point: once the owner's Off is stored, the relay that owns the connection to the
// owner's Chrome sends nothing more, whatever was already waiting inside it (engine start, a tab replacement).
// The REAL relay (createNativeBrowser, nothing in it replaced) against a fake engine PROCESS and a fake engine command line,
// each of which logs every request it receives. Declared fakes, none of them the thing under test: those two processes, the
// maintenance close, and one wait point in the sandbox preparation that the relay awaits before it starts its engine.
// Owners: ladder + witnesses = q1025-browserladder; the stored grant = q1024-journeybuild; rulings = MAIN.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

const wait = vi.hoisted(() => {
  let hold: Promise<void> | undefined, release = () => {}, entered = () => {};
  return {
    /** The next sandbox preparation announces itself and waits for `release`. */
    arm: () => { const reached = new Promise<void>((r) => { entered = r; }); hold = new Promise<void>((r) => { release = r; }); return reached; },
    release: () => { release(); hold = undefined; },
    pass: async () => { if (hold) { entered(); await hold; } },
  };
});
vi.mock("./browser-sandbox.ts", () => ({ ensureBrowserSandboxAccess: () => wait.pass() }));
import { createNativeBrowser, type NativeBrowser } from "./browser-native-relay.ts";
import { ownedCloseCli } from "./browser-owned-close.ts";

const dir = mkdtempSync(join(tmpdir(), "ladder-relay-"));
const engineLog = join(dir, "engine.log"), cliLog = join(dir, "cli.log");
const engineScript = join(dir, "engine.mjs"), cliScript = join(dir, "cli.mjs");
const goneGo = join(dir, "gone-go");
// A click is held until the test writes gone-go, then refused because the bot's tab was closed (the engine's tab_gone answer).
writeFileSync(engineScript, `import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  appendFileSync(${JSON.stringify(engineLog)}, String(rpc.params?.name ?? rpc.method) + '\\n');
  if (rpc.params?.name === 'agent_browser_click') {
    while (!existsSync(${JSON.stringify(goneGo)})) await new Promise((r) => setTimeout(r, 20));
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: 'tab_gone: the bot tab was closed' }] } }) + '\\n');
    continue;
  }
  const result = rpc.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ladder-fake-engine', version: '1' } } : { content: [{ type: 'text', text: 'fixture ok' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + '\\n');
}`);
writeFileSync(cliScript, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(cliLog)}, process.argv.slice(2).join(' ') + '\\n');
process.stdout.write(JSON.stringify({ success: true, data: { url: 'about:blank' } }));`);
const sent = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "").split("\n").filter(Boolean);

const close = vi.spyOn(ownedCloseCli, "run").mockResolvedValue({ code: 0, stdout: JSON.stringify({ launchId: null, closed: true, path: "not_running", groupExhausted: true, treeExhausted: false, outsideSeen: 0, unconfirmed: null }) });
const open: NativeBrowser[] = [];
let serial = 0;
/** One relay as the server builds it for the owner's Chrome (a DevTools address in its spec), with the given live grant. */
const relay = (permit?: () => boolean, guardCdpUrl?: string) => {
  const native = createNativeBrowser({ command: process.execPath, args: [engineScript], ...(guardCdpUrl ? { guardCdpUrl } : {}), env: { HOME: dir, AGENT_BROWSER_SOCKET_DIR: dir, AGENT_BROWSER_SESSION: `ladder-${++serial}`, AGENT_BROWSER_CDP: "ws://127.0.0.1:9/devtools/browser/fixture" } },
    { cliPrefix: [cliScript], ...(permit ? { permit } : {}) });
  open.push(native); return native;
};
afterEach(async () => { wait.release(); for (const native of open.splice(0)) await native.close().catch(() => {}); rmSync(engineLog, { force: true }); rmSync(cliLog, { force: true }); rmSync(goneGo, { force: true }); });
afterAll(() => { close.mockRestore(); rmSync(dir, { recursive: true, force: true }); });

it("R1 Off written while Murage's own new tab waits inside the relay of a live attach: the tab is never asked for", async () => {
  let granted = true;
  const native = relay(() => granted);
  // A live attach: its engine is running and has served a step. The next call then waits in the preparation the relay awaits before every send.
  await native.request("tools/call", { name: "agent_browser_snapshot", arguments: {} });
  expect(sent(engineLog), "setup: the engine never served the first step").toContain("agent_browser_snapshot");
  const reached = wait.arm();
  const outcome = native.request("tools/call", { name: "agent_browser_tab_new", arguments: {} }, { internal: true }).then(() => "sent", (error) => error);
  await reached;
  granted = false; // the owner's Off is stored while the call is still inside the relay
  wait.release();
  const result = await outcome;
  granted = true; await native.request("tools/list"); // one more round trip to the same engine: anything written under Off was logged before its answer
  expect(sent(engineLog), "a new tab was asked of the owner's Chrome after Off").not.toContain("agent_browser_tab_new");
  expect(result).toMatchObject({ code: "browser_not_authorized", status: 409 });
});

it("R8 the owner's Stop while Murage's own new tab waits inside the relay: the step's own grant is read at the send, and the tab is never asked for", async () => {
  // Stop leaves the stored grant on (the relay's grant still answers true); only the calling step's authorization ends (q1026-ladderoff).
  let stepLive = true;
  const native = relay(() => true);
  await native.request("tools/call", { name: "agent_browser_snapshot", arguments: {} });
  expect(sent(engineLog), "setup: the engine never served the first step").toContain("agent_browser_snapshot");
  const reached = wait.arm();
  const outcome = native.request("tools/call", { name: "agent_browser_tab_new", arguments: {} }, { internal: true, permit: () => stepLive }).then(() => "sent", (error) => error);
  await reached;
  stepLive = false; // the owner's Stop lands while the call is still inside the relay
  wait.release();
  const result = await outcome;
  await native.request("tools/list"); // one more round trip to the same engine: anything written after Stop was logged before its answer
  expect(sent(engineLog), "a new tab was asked of the owner's Chrome after Stop").not.toContain("agent_browser_tab_new");
  expect(result).toMatchObject({ code: "browser_not_authorized", status: 409 });
});

it("R9 the owner's Stop after the bot's step was sent, and the bot's tab then found closed: no replacement tab is opened in the owner's Chrome", async () => {
  // LEDGER-1027 (MAIN-RULING q1026-ladderoff r2): the relay's own replacement tab (tabGone) reads the step's authorization at its send,
  // as freshTab's tab_new does (R8). Stop leaves the stored grant on; only the calling step's authorization ends.
  let stepLive = true;
  const native = relay(() => true);
  await native.request("tools/call", { name: "agent_browser_snapshot", arguments: {} });
  const outcome = native.request("tools/call", { name: "agent_browser_click", arguments: { selector: "@e1" } }, { permit: () => stepLive }).then((reply) => reply, (error) => error);
  for (let i = 0; i < 250 && !sent(engineLog).includes("agent_browser_click"); i++) await new Promise((r) => setTimeout(r, 20));
  expect(sent(engineLog), "setup: the bot's step was never sent to the engine").toContain("agent_browser_click");
  stepLive = false; // the owner's Stop lands while the step is out; then the engine answers that the bot's tab was closed
  writeFileSync(goneGo, "1");
  await outcome;
  await native.request("tools/list"); // one more round trip to the same engine
  expect(sent(cliLog).filter((line) => line.endsWith("tab new")), "a replacement tab was opened in the owner's Chrome after Stop").toEqual([]);
});

it("R9 control: without Stop the same closed tab is replaced (the relay's TABGONE-1021 recovery still runs on the owner's Chrome)", async () => {
  const native = relay(() => true);
  const outcome = native.request("tools/call", { name: "agent_browser_click", arguments: { selector: "@e1" } }, { permit: () => true });
  for (let i = 0; i < 250 && !sent(engineLog).includes("agent_browser_click"); i++) await new Promise((r) => setTimeout(r, 20));
  writeFileSync(goneGo, "1");
  await outcome;
  expect(sent(cliLog).filter((line) => line.endsWith("tab new")), "the closed tab was not replaced while the step was still live").toHaveLength(1);
});

it("R2 a bot step made after Off is not sent", async () => {
  const native = relay(() => false);
  const result = await native.request("tools/call", { name: "agent_browser_snapshot", arguments: {} }).then(() => "sent", (error) => error);
  expect(sent(engineLog), "a bot step reached the owner's Chrome after Off").not.toContain("agent_browser_snapshot");
  expect(result).toMatchObject({ code: "browser_not_authorized", status: 409 });
});

it("R3 the engine command line (the closed-tab replacement and the attach probe use it) is not run after Off", async () => {
  const native = relay(() => false);
  const result = await native.command(["tab", "new"]).then(() => "sent", (error) => error);
  expect(sent(cliLog), "an engine command ran against the owner's Chrome after Off").toEqual([]);
  expect(result).toMatchObject({ code: "browser_not_authorized", status: 409 });
});

it("R5 a relay first used after Off starts no engine process for the owner's Chrome", async () => {
  const native = relay(() => false);
  await native.request("tools/list").catch(() => {});
  expect(sent(engineLog), "an engine process was started against the owner's Chrome after Off").toEqual([]);
});

/** A stand-in for the owner's Chrome on the page guard's own connection: counts connections and records each message's method. */
const fakeChrome = async () => {
  const seen = { connections: 0, methods: [] as string[] };
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => server.once("listening", r));
  server.on("connection", (socket) => { seen.connections++; socket.on("message", (raw) => { const message = JSON.parse(String(raw)); seen.methods.push(message.method); socket.send(JSON.stringify({ id: message.id, result: { targetInfos: [] } })); }); });
  const stop = () => new Promise<void>((r) => { for (const client of server.clients) client.terminate(); server.close(() => r()); });
  return { seen, stop, url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/devtools/browser/fixture` };
};

it("R6 the page guard opens no connection of its own to the owner's Chrome after Off", async () => {
  const chrome = await fakeChrome();
  try {
    const result = await relay(() => false, chrome.url).pages!().then(() => "sent", (error) => error);
    expect(chrome.seen.connections, "the page guard connected to the owner's Chrome after Off").toBe(0);
    expect(result).toMatchObject({ code: "browser_not_authorized", status: 409 });
  } finally { await chrome.stop(); }
});

it("R7 a page guard already connected sends nothing more to the owner's Chrome after Off", async () => {
  const chrome = await fakeChrome();
  try {
    let granted = true;
    const native = relay(() => granted, chrome.url);
    await native.pages!();
    expect(chrome.seen.methods, "setup: the page guard never listed the tabs while the grant was on").toEqual(["Target.getTargets"]);
    granted = false;
    const result = await native.pages!().then(() => "sent", (error) => error);
    granted = true; await native.pages!(); // one more round trip on the same connection: anything written under Off arrived before its answer
    expect(chrome.seen.methods, "the page guard wrote to the owner's Chrome after Off").toEqual(["Target.getTargets", "Target.getTargets"]);
    expect(result).toMatchObject({ code: "browser_not_authorized", status: 409 });
  } finally { await chrome.stop(); }
});

it("R4 control: with the grant on, and for a relay given no grant at all (the bot's own browser), every call is sent", async () => {
  for (const native of [relay(() => true), relay()]) {
    rmSync(engineLog, { force: true }); rmSync(cliLog, { force: true });
    await native.request("tools/call", { name: "agent_browser_tab_new", arguments: {} }, { internal: true });
    await native.request("tools/call", { name: "agent_browser_snapshot", arguments: {} });
    await native.command(["tab", "new"]);
    expect(sent(engineLog)).toEqual(expect.arrayContaining(["agent_browser_tab_new", "agent_browser_snapshot"]));
    expect(sent(cliLog).some((line) => line.endsWith("tab new"))).toBe(true);
  }
});
