// q1026-browserlaunch (MAIN-RULING :15647 (b), :15678 (1)(a)): on Windows the beforeunload target guard is
// asked for through the engine's own CLI (`get cdp-url`), which agent-browser 0.45 answers without starting Chrome.
// No bot browser call may run without a live guard: the proxy starts Chrome first when it has to, and refuses when
// no guard can be had. Entry point: createHeadlessBrowserProxy().handle (headless-browser-proxy.ts), with the real
// cdpUrlFromCli spawning a fake engine CLI that answers like 0.45 (probe-mac-1.txt). Faked: the engine CLI and MCP
// child, and the DevTools socket (startTargetGuard), which needs a real Chrome.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHeadlessBrowserProxy } from "./headless-browser-proxy.ts";
import type { TargetGuard } from "./headless-target-guard.ts";

const WS = "ws://127.0.0.1:9333/devtools/browser/fixture";
const FAILURE = "Headless browser request refused or unavailable; the turn may have ended or control changed.";
// The 0.45 CLI for one session: `get cdp-url` refuses until something started Chrome; `get url` starts it.
const ENGINE_CLI = `
const fs = require("node:fs"); const path = require("node:path");
const dir = process.env.FIXTURE_DIR; const launched = path.join(dir, "launched");
const args = process.argv.slice(2).filter((a, i, all) => a !== "--session" && all[i - 1] !== "--session");
fs.appendFileSync(path.join(dir, "cli.log"), args.join(" ") + "\\n");
if (args[0] === "get" && args[1] === "url") {
  if (process.env.FIXTURE_CHROME === "broken") { process.stderr.write("Chrome failed to start\\n"); process.exit(1); }
  fs.writeFileSync(launched, "1"); process.stdout.write("about:blank\\n"); process.exit(0);
}
if (args[0] === "get" && args[1] === "cdp-url") {
  if (!fs.existsSync(launched)) { process.stderr.write("Browser not launched\\n"); process.exit(1); }
  process.stdout.write("${WS}\\n"); process.exit(0);
}
process.exit(2);
`;

let dirs: string[] = [];
afterEach(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); dirs = []; });

function windowsEngine(chrome: "ok" | "broken" = "ok", guardStart?: (url: string) => Promise<TargetGuard>, tabReply?: () => unknown) {
  const dir = mkdtempSync(join(tmpdir(), "bl1026-guard-"));
  dirs.push(dir);
  const cli = join(dir, "engine.cjs");
  writeFileSync(cli, ENGINE_CLI);
  chmodSync(cli, 0o755);
  const spec = { command: `"${process.execPath}" "${cli}"`, args: ["mcp"], env: { AGENT_BROWSER_SESSION: "owned", AGENT_BROWSER_NO_AUTO_DIALOG: "1", FIXTURE_DIR: dir, FIXTURE_CHROME: chrome } };
  const order: string[] = [];
  const hooks: { onDialogStatus?: () => void; onAuthorize?: () => void } = {};
  // The MCP child shares the CLI's daemon: a browser call starts Chrome there, as the real engine does.
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method !== "tools/call") return {};
    const name = String(params?.name);
    if (name === "agent_browser_dialog_status") { hooks.onDialogStatus?.(); return { content: [{ type: "text", text: "{}" }] }; }
    order.push(`${name} ${JSON.stringify(params?.arguments)}`);
    if (chrome === "ok") writeFileSync(join(dir, "launched"), "1");
    if (name === "agent_browser_tab_new" && tabReply) return tabReply();
    return name === "agent_browser_tab_new" ? { content: [{ type: "text", text: JSON.stringify({ tabId: "t2", targetId: "ABCDEF0123456789ABCDEF0123456789" }) }] } : { content: [{ type: "text", text: "page" }] };
  });
  const guardUrls: string[] = [];
  const startGuard = vi.fn(async (url: string) => {
    guardUrls.push(url);
    if (guardStart) return guardStart(url);
    return { close: () => {}, alive: () => true, installed: async (id: string) => { order.push(`installed ${id}`); return true; } };
  });
  const authority = { held: false };
  const proxy = createHeadlessBrowserProxy({ authorize: async () => { hooks.onAuthorize?.(); return { spec, held: authority.held }; }, start: () => ({ request, close: async () => {} }), closeSession: async () => {}, startTargetGuard: startGuard });
  const cliLog = () => existsSync(join(dir, "cli.log")) ? readFileSync(join(dir, "cli.log"), "utf8").trim().split("\n") : [];
  return Object.assign(hooks, { proxy, order, guardUrls, cliLog, authority });
}
const tabNew = (id: number) => ({ id, method: "tools/call", params: { name: "agent_browser_tab_new", arguments: { url: "https://example.com/a", label: "x" } } });

describe("Windows target guard fails closed (q1026-browserlaunch)", () => {
  it("BL1026-G1 fresh 0.45 engine: Chrome is started and the guard is live before the first call, which opens its tab guarded", async () => {
    const f = windowsEngine();
    const reply = await f.proxy.handle(tabNew(1));
    expect(f.order).toEqual([
      'agent_browser_tab_new {"label":"x"}',
      "installed ABCDEF0123456789ABCDEF0123456789",
      'agent_browser_open {"url":"https://example.com/a"}',
    ]);
    expect(f.guardUrls).toEqual([WS]);
    expect(f.cliLog()).toEqual(["get cdp-url", "get url", "get cdp-url"]);
    expect(reply).toMatchObject({ result: { content: [{ text: expect.stringContaining("ABCDEF0123456789") }] } });
    await f.proxy.close();
  });
  it("BL1026-G2 Chrome cannot be started: no guard, so the call is refused and nothing reaches the engine", async () => {
    const f = windowsEngine("broken");
    const reply = await f.proxy.handle({ id: 2, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/b" } } });
    expect(f.order).toEqual([]);
    expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
    expect(f.guardUrls).toEqual([]);
    await f.proxy.close();
  });
  it("BL1026-G3 the guard's connection ends mid-turn and cannot be had again: later tabs are refused, not opened unguarded", async () => {
    let alive = true, starts = 0;
    const f = windowsEngine("ok", async () => {
      if (++starts > 1) throw new Error("no socket");
      return { close: () => {}, alive: () => alive, installed: async () => true };
    });
    await f.proxy.handle({ id: 3, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/c" } } });
    expect(f.order).toEqual(['agent_browser_open {"url":"https://example.com/c"}']);
    alive = false;
    f.order.length = 0;
    for (let i = 0; i < 3; i++) {
      const reply = await f.proxy.handle(tabNew(4 + i));
      expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
    }
    expect(f.order).toEqual([]);
    expect(starts).toBe(4); // a reconnect is tried before each call
    await f.proxy.close();
  });
  // ASTRA r3 High: a tab whose guard is not confirmed (no target id in the reply, or the script not installed in time)
  // never gets the page: the blank tab stays and the call is refused.
  for (const [row, installed, tabReply] of [
    ["the guard script is not confirmed on the new tab", false, undefined],
    ["the new tab's reply names no target", true, () => ({ content: [{ type: "text", text: JSON.stringify({ tabId: "t3" }) }] })],
  ] as const) {
    it(`BL1026-G4 ${row}: the page is not opened`, async () => {
      const f = windowsEngine("ok", async () => ({ close: () => {}, alive: () => true, installed: async () => installed }), tabReply);
      await f.proxy.handle({ id: 8, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/d" } } });
      f.order.length = 0;
      const reply = await f.proxy.handle(tabNew(9));
      expect(f.order).toEqual(['agent_browser_tab_new {"label":"x"}']);
      expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
      await f.proxy.close();
    });
  }
  // OPUS r3 High: connecting the guard can take Chrome's whole start; an owner Stop or hand-over in that time ends the call.
  it("BL1026-G5 the owner takes the browser while the guard connects: the call never reaches the engine", async () => {
    let f: ReturnType<typeof windowsEngine> | undefined;
    f = windowsEngine("ok", async () => {
      f!.authority.held = true;
      return { close: () => {}, alive: () => true, installed: async () => true };
    });
    const reply = await f.proxy.handle({ id: 10, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/e" } } });
    expect(f.order).toEqual([]);
    expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
    await f.proxy.close();
  });
  // ASTRA r3 pass 2 High: creating the blank tab and waiting for its guard take time; the owner taking the browser then
  // means the page is never opened.
  it("BL1026-G6 the owner takes the browser while the new tab's guard installs: the page is not opened", async () => {
    let f: ReturnType<typeof windowsEngine> | undefined;
    f = windowsEngine("ok", async () => ({ close: () => {}, alive: () => true, installed: async () => { f!.authority.held = true; return true; } }));
    await f.proxy.handle({ id: 11, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/f" } } });
    f.order.length = 0;
    const reply = await f.proxy.handle(tabNew(12));
    expect(f.order).toEqual(['agent_browser_tab_new {"label":"x"}']);
    expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
    await f.proxy.close();
  });
  // ASTRA r3 pass 3 High: with a live guard, answering a pending dialog takes time too; the owner taking the browser then
  // means the call never reaches the engine.
  it("BL1026-G7 the owner takes the browser while a dialog is checked (guard live): the call never reaches the engine", async () => {
    const f = windowsEngine();
    await f.proxy.handle({ id: 13, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/g" } } });
    f.order.length = 0;
    f.onDialogStatus = () => { f.authority.held = true; };
    const reply = await f.proxy.handle({ id: 14, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/h" } } });
    expect(f.order).toEqual([]);
    expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
    await f.proxy.close();
  });
  // ASTRA :15735 High / MAIN-RULING :15745 (1)(a): the guard's connection can end while authority is checked; the
  // call is refused unless the guard is still live right before the engine gets it.
  it("BL1026-G8 the guard disconnects during the authority check before a call: the call never reaches the engine", async () => {
    let alive = true;
    const f = windowsEngine("ok", async () => ({ close: () => {}, alive: () => alive, installed: async () => true }));
    await f.proxy.handle({ id: 15, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/i" } } });
    f.order.length = 0;
    // The authority check that follows the dialog check is the last one before dispatch.
    let armed = false;
    f.onDialogStatus = () => { armed = true; };
    f.onAuthorize = () => { if (armed) alive = false; };
    const reply = await f.proxy.handle({ id: 16, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/j" } } });
    expect(f.order).toEqual([]);
    expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
    await f.proxy.close();
  });
  it("BL1026-G9 the guard disconnects during the authority check before a new tab's page opens: the page is not opened", async () => {
    let alive = true, armed = false;
    const f = windowsEngine("ok", async () => ({ close: () => {}, alive: () => alive, installed: async () => { armed = true; return true; } }));
    await f.proxy.handle({ id: 17, method: "tools/call", params: { name: "agent_browser_open", arguments: { url: "https://example.com/k" } } });
    f.order.length = 0;
    f.onAuthorize = () => { if (armed) alive = false; };
    const reply = await f.proxy.handle(tabNew(18));
    expect(f.order).toEqual(['agent_browser_tab_new {"label":"x"}']);
    expect(reply).toMatchObject({ result: { isError: true, content: [{ text: FAILURE }] } });
    await f.proxy.close();
  });
});
