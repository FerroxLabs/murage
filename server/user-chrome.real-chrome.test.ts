// SPDX-License-Identifier: AGPL-3.0-or-later
// Same staged engine and Chrome as browser-engine-replies.real-chrome.test.ts.
import { chromium, type BrowserContext, type CDPSession } from "@playwright/test";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnifiedBrowserController } from "./browser-control.ts";
import { agentBrowserIntegration, BEFOREUNLOAD_GUARD_SCRIPT, BROWSER_HOST_TEST, closeCapabilitySeam, userChromeSessionId, verifyAgentBrowserBinary } from "./browser-engine.ts";
import { resolveAgentBrowserReleaseAsset } from "./browser-engine-release.ts";
import { readUserChromeEndpoint } from "./user-chrome.ts";
import { UserChromeProxy } from "./user-chrome-proxy.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const binary = process.env.MURAGE_REAL_AGENT_BROWSER;
const chrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH;

describe.runIf(binary && chrome && process.platform === "linux")("My Chrome tab ownership", () => {
  let top: string, context: BrowserContext, monitor: CDPSession, base: string;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>Page ${req.url}</title><button onclick="document.title='Clicked '+(++window.n)">Click</button><script>window.n=0</script>`);
  });
  const cleanups: (() => Promise<void>)[] = [];
  const pages = async () => (await monitor.send("Target.getTargets")).targetInfos
    .filter(t => t.type === "page").map(t => [t.targetId, t.url]).sort();

  beforeEach(async () => {
    (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST] = { assertSandbox() {} };
    top = mkdtempSync(join(tmpdir(), "tabs-"));
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    context = await chromium.launchPersistentContext(join(top, "chrome"), { executablePath: chrome, args: ["--remote-debugging-port=0"] });
    const owner = context.pages()[0]!;
    await owner.goto(base + "/owner");
    const blank = await context.newPage();
    await blank.evaluate("window.name = 'untouched'");
    monitor = await context.newCDPSession(owner);
    const at = statSync(binary!);
    vi.spyOn(closeCapabilitySeam, "admission").mockReturnValue({ path: resolve(binary!), stamp: `${at.dev}:${at.ino}:${at.size}:${at.mtimeMs}:${at.ctimeMs}`, asset: resolveAgentBrowserReleaseAsset()! });
  });
  async function disconnect() {
    for (const close of cleanups.splice(0).reverse()) await close();
  }
  afterEach(async () => {
    await disconnect();
    await context?.close();
    await new Promise<void>(done => server.close(() => done()));
    delete (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST];
    vi.restoreAllMocks();
    removeTempDirSync(top);
  });

  async function bot(id: string) {
    const proxy = await UserChromeProxy.start(readUserChromeEndpoint(join(top, "chrome"))!, 20_000);
    cleanups.push(() => proxy.close());
    const session = userChromeSessionId(id, "tabs");
    const spec = { ...agentBrowserIntegration({ binaryPath: binary!, session, dataDir: top, realmId: "tabs",
      encryptionKey: "a".repeat(64), attachCdpUrl: proxy.engineUrl }), guardCdpUrl: proxy.guardUrl, guardScope: () => proxy.botScope() };
    spec.env.AGENT_BROWSER_IDLE_TIMEOUT_MS = "2000";
    await verifyAgentBrowserBinary(binary!, spec.env);
    const controller = new UnifiedBrowserController({ stateFile: join(top, id + ".json") });
    cleanups.push(() => controller.close());
    await controller.register(session, spec);
    const call = async (name: string, args = {}) => {
      const reply = await controller.dispatch(session, "tools/call", { name: "agent_browser_" + name, arguments: args }, () => true) as
        { isError?: boolean; content: { text: string }[]; structuredContent?: { response: { data: { tabs: unknown[] } } } };
      return { ok: !reply.isError, text: reply.content[0]?.text, tabs: reply.structuredContent?.response.data.tabs };
    };
    return { spec, proxy, call, controller, session, attach: () => controller.connect(session), pid: join(spec.env.AGENT_BROWSER_SOCKET_DIR!, session + ".pid") };
  }

  it("attaches and lists an empty scope without opening a page", async () => {
    const before = await pages(), a = await bot("one");
    await a.attach();
    expect(a.proxy.state).toBe("allowed");
    expect.soft(await pages()).toEqual(before);
    expect(await a.call("tab_list")).toMatchObject({ ok: true, tabs: [] });
    expect((await a.call("snapshot")).ok).toBe(false);
    expect(await pages()).toEqual(before);
  });

  it.each(["open", "tab_new"])("first %s uses one target and leaves the person's blank alone", async name => {
    const before = await pages(), a = await bot("one");
    const url = base + "/one";
    const reply = await a.call(name, name === "open" ? { url } : { url, label: "first" });
    const after = await pages();
    const target = after.find(([, address]) => address === url)?.[0];
    expect({ ok: reply.ok, after, targets: [...a.proxy.botTargets()] })
      .toEqual({ ok: true, after: [...before, [target, url]].sort(), targets: [target] });
    expect(await context.pages()[1]!.evaluate("window.name")).toBe("untouched");
    expect((await a.call("tab_list")).tabs).toMatchObject([{ active: true, targetId: target, ...(name === "tab_new" ? { label: "first" } : {}) }]);
  });

  it("acts in the existing tab after idle and five reattaches without growth", async () => {
    const before = await pages(), a = await bot("one");
    await a.call("open", { url: base + "/one" });
    const target = (await pages()).find(([, url]) => url === base + "/one")?.[0];
    for (let i = 0; i < 5; i++) {
      expect(existsSync(a.pid)).toBe(true);
      await vi.waitFor(() => expect(existsSync(a.pid)).toBe(false), 6000);
      await a.attach();
      await a.call("click", { selector: "button" });
      expect({ title: (await a.call("get_title")).text, pages: await pages() })
        .toEqual({ title: "Clicked " + (i + 1), pages: [...before, [target, base + "/one"]].sort() });
    }
  });

  it("two bots opening concurrently keep distinct tabs", async () => {
    const before = await pages(), a = await bot("one"), b = await bot("two");
    await Promise.all([a.call("open", { url: base + "/one" }), b.call("open", { url: base + "/two" })]);
    const [one] = a.proxy.botTargets(), [two] = b.proxy.botTargets();
    expect({ a: (await a.call("get_title")).text, b: (await b.call("get_title")).text, pages: await pages() })
      .toEqual({ a: "Page /one", b: "Page /two", pages: [...before, [one, base + "/one"], [two, base + "/two"]].sort() });
  });

  it("five fresh panel bindings and launch without an address leave personal tabs alone", async () => {
    const before = await pages();
    for (let i = 0; i < 5; i++) {
      const a = await bot("one");
      await a.attach();
      const launch = await a.call("open");
      expect({ ok: launch.ok, tabs: await pages() }).toEqual({ ok: true, tabs: before });
      await disconnect();
    }
  });

  it("can open after a rejected first tab label", async () => {
    const before = await pages(), a = await bot("one");
    const denied = await a.call("tab_new", { label: "t1" });
    const still = await pages();
    const opened = await a.call("open", { url: base + "/one" });
    const after = await pages();
    const target = after.find(([, url]) => url === base + "/one")?.[0];
    expect({ denied: !denied.ok, still, ok: opened.ok, after })
      .toEqual({ denied: true, still: before, ok: true, after: [...before, [target, base + "/one"]].sort() });
  });

  it("attaches, then opens and acts on one bot tab", async () => {
    const before = await pages(), a = await bot("one");
    await a.attach();
    const opened = await a.call("open", { url: base + "/one" });
    const after = await pages();
    const target = after.find(([, url]) => url === base + "/one")?.[0];
    const click = await a.call("click", { selector: "button" });
    expect({ ok: opened.ok && click.ok, title: (await a.call("get_title")).text, after: await pages() })
      .toEqual({ ok: true, title: "Clicked 1", after: [...before, [target, base + "/one"]].sort() });
  });

  it("installs the before-unload guard on the first labeled page", async () => {
    const before = await pages(), a = await bot("one");
    const file = join(top, "init.js"), url = base + "/one";
    writeFileSync(file, BEFOREUNLOAD_GUARD_SCRIPT);
    // Exercise the engine's Windows initialization sequence on the Linux runner.
    a.spec.env.AGENT_BROWSER_INIT_SCRIPTS = file;
    a.spec.env.AGENT_BROWSER_NO_AUTO_DIALOG = "1";
    a.spec.args[2] = "core,tabs";
    const reply = await a.call("tab_new", { label: "first", url });
    const guarded = await context.pages().find(p => p.url() === url)?.evaluate('window[Symbol.for("murage.beforeunload-guard")]');
    const [target] = a.proxy.botTargets();
    expect({ ok: reply.ok, guarded, pages: await pages() })
      .toEqual({ ok: true, guarded: true, pages: [...before, [target, url]].sort() });
  });

  it("can navigate from the panel after a rejected first tab label", async () => {
    const before = await pages(), a = await bot("one");
    const denied = await a.call("tab_new", { label: "t1" });
    const still = await pages();
    const held = await a.controller.take(a.session, "viewer");
    const url = base + "/one";
    const ok = await a.controller.navigate(a.session, "viewer", held.generation, url).then(() => true, () => false);
    const [target] = a.proxy.botTargets();
    expect({ denied: !denied.ok, still, ok, after: await pages() })
      .toEqual({ denied: true, still: before, ok: true, after: [...before, [target, url]].sort() });
  });
});
