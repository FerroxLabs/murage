// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bot is told by the real engine, through the production path (UnifiedBrowserController.dispatch, the pinned
// agent-browser, a real Chromium): the page after an open, what a click or a fill did, a page behind a cookie box, and
// a close while Chrome is running. An engine bump that answers with less than a bot needs fails here.
//
// Runs only with the pinned engine: MURAGE_REAL_AGENT_BROWSER (its path) and AGENT_BROWSER_EXECUTABLE_PATH (Chromium), as
// browser-upload.real-chrome.test.ts does.
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { UnifiedBrowserController } from "./browser-control.ts";
import { agentBrowserIntegration, BROWSER_HOST_TEST, closeCapabilitySeam, verifyAgentBrowserBinary, type AgentBrowserSpec } from "./browser-engine.ts";
import { resolveAgentBrowserReleaseAsset } from "./browser-engine-release.ts";
import { createNativeBrowser, type NativeBrowser } from "./browser-native-relay.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

// A test container restricts user namespaces, so Murage's Linux sandbox gate (never the subject here) is answered as passed.
vi.mock("./browser-sandbox.ts", async (load) => ({ ...(await load<typeof import("./browser-sandbox.ts")>()), ensureBrowserSandboxAccess: async () => {} }));

const binary = process.env.MURAGE_REAL_AGENT_BROWSER;
const chrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH;
const PAGES: Record<string, string> = {
  "/": `<title>Shop front</title><h1>Shop</h1><a id="next" href="/next">Next page</a><a id="tab" target="_blank" href="/next">New tab</a>
    <form action="/next"><input id="q" name="q" aria-label="Search"><select id="size" aria-label="Size"><option value="s">Small</option><option value="m">Medium</option></select></form>`,
  "/next": "<title>Second page</title><h1>Second</h1>",
  "/cookies": `<title>News</title><main><h1>News</h1><a href="/next">Read article</a></main><div role="dialog" aria-modal="true" aria-label="Cookies"
    style="position:fixed;bottom:0;background:#fff"><button id="ok" onclick="this.parentNode.remove()">Accept</button></div>`,
};
const alive = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(")").pop()!.trim().split(/\s+/u)[0] !== "Z"; } catch { return false; } };

type Reply = { isError?: boolean; content: { text?: string }[]; structuredContent?: { response?: { data?: Record<string, unknown> } } };

describe.skipIf(!binary || !chrome || process.platform !== "linux")("what the real engine tells a bot", () => {
  let server: Server, base = "", top = "", spec: AgentBrowserSpec, native: NativeBrowser, controller: UnifiedBrowserController;
  const start = async () => {
    native = createNativeBrowser(spec);
    controller = new UnifiedBrowserController({ stateFile: join(top, "control.json"), createNative: () => native });
    await controller.register("bot", spec);
    await native.command(["get", "url"]);
  };
  beforeAll(async () => {
    (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST] = { assertSandbox() {} };
    server = createServer((request, response) => {
      const page = PAGES[new URL(request.url ?? "/", "http://x").pathname];
      response.writeHead(page ? 200 : 404, { "content-type": "text/html" }); response.end(`<!doctype html>${page ?? ""}`);
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    top = mkdtempSync(join(tmpdir(), "mb-replies-"));
    spec = agentBrowserIntegration({ binaryPath: binary!, session: "replies", encryptionKey: "d".repeat(64), dataDir: join(top, "data"), realmId: "replies", persistent: false, env: process.env });
    // The resolver's bundle admission needs the whole staged bundle; the version check, the close protocol row and the close are real.
    await verifyAgentBrowserBinary(spec.command, spec.env);
    const at = statSync(spec.command);
    vi.spyOn(closeCapabilitySeam, "admission").mockReturnValue({ path: resolve(spec.command), stamp: `${at.dev}:${at.ino}:${at.size}:${at.mtimeMs}:${at.ctimeMs}`, asset: resolveAgentBrowserReleaseAsset("linux", process.arch, false)! });
    await start();
  }, 90_000);
  afterAll(async () => {
    await native?.close().catch(() => {}); await controller?.close().catch(() => {});
    vi.restoreAllMocks(); delete (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST];
    await new Promise<void>(done => server.close(() => done()));
    removeTempDirSync(top);
  }, 60_000);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await controller.dispatch("bot", "tools/call", { name: `agent_browser_${name}`, arguments: args }, () => true, { readScope: "replies" }) as Reply;
    return { failed: reply.isError === true, text: reply.content.map(part => part.text ?? "").join("\n"), data: reply.structuredContent?.response?.data };
  };

  it("open names the page: title in the text, title and address in the data, and the address on request", async () => {
    expect(await call("open", { url: `${base}/` })).toMatchObject({ failed: false, text: expect.stringContaining("Shop front"), data: { title: "Shop front", url: `${base}/` } });
    expect((await call("get_url")).text).toBe(`${base}/`);
    expect((await call("get_title")).text).toBe("Shop front");
  }, 60_000);

  it("a click, a fill, a choice and a key each say what they did and to what, and the page they led to can be asked for", async () => {
    await call("open", { url: `${base}/` });
    expect(await call("fill", { selector: "#q", text: "lamp" })).toMatchObject({ failed: false, text: expect.stringContaining("#q"), data: { filled: "#q" } });
    expect(await call("select", { selector: "#size", values: ["m"] })).toMatchObject({ failed: false, text: expect.stringContaining('"m"') });
    await call("click", { selector: "#q" });
    expect(await call("press", { key: "Enter" })).toMatchObject({ failed: false, text: expect.stringContaining("Enter") });
    expect((await call("get_url")).text).toBe(`${base}/next?q=lamp`);
    await call("open", { url: `${base}/` });
    expect(await call("click", { selector: "#next" })).toMatchObject({ failed: false, text: expect.stringContaining("#next"), data: { clicked: "#next" } });
    expect((await call("get_url")).text).toBe(`${base}/next`);
    expect(await call("click", { selector: "#missing" })).toMatchObject({ failed: true, text: expect.stringContaining("#missing") });
  }, 60_000);

  it("a click that opens a new tab leaves the bot in that tab", async () => {
    await call("open", { url: `${base}/` });
    expect((await call("click", { selector: "#tab" })).failed).toBe(false);
    expect((await call("get_title")).text).toBe("Second page");
  }, 60_000);

  it("a page behind a modal cookie box: the box can be closed, the page can be listed as it is, and the tool says so", async () => {
    await call("open", { url: `${base}/cookies` });
    expect((await call("snapshot")).text).toContain('button "Accept"');
    const whole = (await call("snapshot", { selector: "body" })).text;
    expect(whole).toContain('link "Read article"'); expect(whole).toContain('button "Accept"');
    expect((await call("click", { selector: "#ok" })).failed).toBe(false);
    expect((await call("snapshot")).text).toContain('link "Read article"');
    const listed = await controller.dispatch("bot", "tools/list", {}, () => true) as { tools: { name: string; description?: string }[] };
    expect(listed.tools.find(tool => tool.name === "agent_browser_snapshot")?.description).toContain('selector "body"');
  }, 60_000);

  it("Murage's close ends a daemon with Chrome running, leaves no session behind, and the next start works", async () => {
    const at = (kind: string) => join(spec.env.AGENT_BROWSER_SOCKET_DIR!, `replies.${kind}`);
    for (let round = 0; round < 3; round++) {
      const pid = Number(readFileSync(at("pid"), "utf8"));
      expect(alive(pid)).toBe(true);
      await expect(native.close()).resolves.toBeUndefined();
      // The close returns once the daemon's identity is gone; the kernel may need a moment more for the process entry.
      await vi.waitFor(() => expect(alive(pid)).toBe(false));
      expect(existsSync(at("sock"))).toBe(false); expect(existsSync(at("pid"))).toBe(false);
      await controller.close().catch(() => {});
      await start();
      expect((await call("open", { url: `${base}/` })).text).toContain("Shop front");
    }
  }, 90_000);
});
