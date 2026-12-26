// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// BROWSERUPLOAD: a bot attaches files to a real page, through the production path (UnifiedBrowserController.dispatch, the pinned
// agent-browser, a real Chromium), in the bot's own browser and in the owner's Chrome over remote debugging ("My Chrome, direct").
// The pages are served on loopback; what a page got is checked by the bytes it sends back to this server.
//
// Runs only with the pinned engine: MURAGE_REAL_AGENT_BROWSER (its path) and AGENT_BROWSER_EXECUTABLE_PATH (Chromium), as
// browser-fresh-tab-1020.real-chrome.test.ts does.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { UnifiedBrowserController } from "./browser-control.ts";
import { agentBrowserIntegration, BROWSER_HOST_TEST, type AgentBrowserSpec } from "./browser-engine.ts";
import { BrowserDocumentGuard } from "./browser-document-guard.ts";
import { createNativeBrowser, type NativeBrowser } from "./browser-native-relay.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { UserChromeProxy } from "./user-chrome-proxy.ts";

const level = vi.hoisted(() => ({ noLimits: true }));
// A test container restricts user namespaces, so Murage's Linux sandbox gate (never the subject here) is answered as passed.
vi.mock("./browser-sandbox.ts", async (load) => ({ ...(await load<typeof import("./browser-sandbox.ts")>()), ensureBrowserSandboxAccess: async () => {} }));
vi.mock("./narrow-denials.ts", async (load) => ({ ...(await load<typeof import("./narrow-denials.ts")>()), serviceOwnerNoLimits: () => level.noLimits }));

const binary = process.env.MURAGE_REAL_AGENT_BROWSER;
const chrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH;

/** Every page sends each file its field was given back to this server, as a site that uploads at once does. */
const SEND = "<script>async function sent(field){for(const f of field.files)await fetch('/got?name='+encodeURIComponent(f.name)+'&type='+encodeURIComponent(f.type)+'&on='+encodeURIComponent(location.pathname),{method:'POST',body:f});}</script>";
const PAGES: Record<string, (port: number) => string> = {
  "/visible": () => `${SEND}<form><label>Your papers <input type="file" name="papers" multiple onchange="sent(this)"></label></form>`,
  "/hidden": () => `${SEND}<button id="go" onclick="cv.click()">Upload CV</button><input id="cv" type="file" style="display:none" onchange="sent(this)">`,
  "/made": () => `${SEND}<button id="go">Choose a file</button><script>go.onclick=()=>{const f=document.createElement('input');f.type='file';f.onchange=()=>sent(f);f.click();}</script>`,
  "/framed": () => `<h1>Apply</h1><iframe src="/hidden" title="form"></iframe>`,
  "/elsewhere": (port) => `<h1>Apply</h1><iframe src="http://localhost:${port}/hidden" title="form"></iframe>`,
  "/several": () => `${SEND}<label>CV <input type="file" name="cv" onchange="sent(this)"></label><label>Cover letter <input type="file" name="letter" accept=".pdf" onchange="sent(this)"></label>`,
  "/empties": () => `${SEND}<input type="file" onchange="sent(this).then(()=>0);this.value=''">`,
  "/selfie": () => `${SEND}<label>Selfie with your face <input type="file" onchange="sent(this)"></label>`,
  "/swaps": () => `${SEND}<input id="f" type="file" name="cv" onchange="sent(this)"><script>setInterval(()=>{f.name=f.name+'x'},5)</script>`,
  "/alerts": () => `${SEND}<input type="file" onchange="sent(this);alert('Thank you')">`,
  // The server decides when these move on (nudge): by a reload, or by a new address in the same document.
  "/reloads": () => `${SEND}<input type="file" name="cv" onchange="sent(this)"><script>fetch('/nudge').then(()=>location.reload())</script>`,
  "/moves": () => `${SEND}<input type="file" name="cv" onchange="sent(this)"><script>fetch('/nudge').then(()=>{history.pushState(null,'','/moves?customer=2');fetch('/nudge')})</script>`,
  "/none": () => "<h1>Nothing to attach here</h1>",
};

describe.skipIf(!binary || !chrome).each(["own browser", "My Chrome, direct"] as const)("a bot attaches files in %s", (mode) => {
  let server: Server, port = 0, top = "", desk = "", native: NativeBrowser, controller: UnifiedBrowserController;
  const got: { name: string; type: string; on: string; body: string }[] = [];
  const nudges: (() => void)[] = [];
  const closers: (() => unknown)[] = [];
  const big = `%PDF-1.7 ${"cover letter ".repeat(300_000)}`;

  beforeAll(async () => {
    (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST] = { assertSandbox() {} };
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://x");
      if (url.pathname === "/got") {
        const parts: Buffer[] = []; request.on("data", part => parts.push(part));
        request.on("end", () => { got.push({ name: url.searchParams.get("name")!, type: url.searchParams.get("type")!, on: url.searchParams.get("on")!, body: Buffer.concat(parts).toString() }); response.end("ok"); });
        return;
      }
      if (url.pathname === "/nudge") { nudges.push(() => response.end("go")); return; }
      const page = Object.hasOwn(PAGES, url.pathname) ? PAGES[url.pathname] : undefined;
      response.writeHead(page ? 200 : 404, { "content-type": "text/html" }); response.end(page ? `<!doctype html><title>Apply</title>${page(port)}` : "");
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
    port = (server.address() as { port: number }).port;
    top = realpathSync.native(mkdtempSync(join(tmpdir(), "mb-upload-"))); desk = join(top, "data", "workspaces", "bot"); mkdirSync(desk, { recursive: true });
    writeFileSync(join(desk, "cv.pdf"), "%PDF-1.4 cv"); writeFileSync(join(desk, "letter.pdf"), big);
    writeFileSync(join(top, "private.pdf"), "the owner's own"); symlinkSync(join(top, "private.pdf"), join(desk, "looks-fine.pdf"));
    const input = { binaryPath: binary!, session: `upload-${mode === "own browser" ? "own" : "direct"}`, encryptionKey: "d".repeat(64), dataDir: join(top, "data"), realmId: `upload-${mode}`, persistent: false, env: process.env };
    let spec: AgentBrowserSpec;
    if (mode === "own browser") spec = agentBrowserIntegration(input);
    else {
      const child = spawn(chrome!, ["--headless=new", "--no-sandbox", "--disable-gpu", "--site-per-process", "--remote-debugging-port=0", `--user-data-dir=${join(top, "chrome")}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      const gone = new Promise(done => child.once("exit", done));
      closers.push(async () => { child.kill("SIGKILL"); await gone; });
      const endpoint = await new Promise<string>((resolve, reject) => { let text = ""; child.stderr!.on("data", part => { text += part; const at = /DevTools listening on (ws:\/\/\S+)/u.exec(text); if (at) resolve(at[1]!); }); child.once("exit", () => reject(new Error("chrome exited"))); });
      const proxy = await UserChromeProxy.start(endpoint, 20_000);
      closers.push(() => proxy.close());
      spec = { ...agentBrowserIntegration({ ...input, attachCdpUrl: proxy.engineUrl }), guardCdpUrl: proxy.guardUrl, guardScope: () => proxy.botScope() };
    }
    native = createNativeBrowser(spec);
    controller = new UnifiedBrowserController({ stateFile: join(top, "control.json"), createNative: () => native });
    await controller.register("bot", spec);
    await native.command(["get", "url"]);
    closers.push(() => native.close().catch(() => {}), () => controller.close().catch(() => {}));
  }, 90_000);
  afterAll(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    delete (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST];
    await new Promise<void>(done => server.close(() => done()));
    removeTempDirSync(top);
  }, 60_000);
  beforeEach(() => { level.noLimits = true; got.length = 0; nudges.length = 0; });

  const call = async (name: string, args: Record<string, unknown> = {}, uploadApproved?: string, readScope = "upload") => {
    const reply = await controller.dispatch("bot", "tools/call", { name: `agent_browser_${name}`, arguments: args }, () => true, { readScope, uploadApproved,
      upload: () => ({ ownerTurn: true, folders: { own: [desk], given: [], murage: [join(top, "data")], home: "/nonexistent" } }) }) as { isError?: boolean; content: { text?: string }[]; ask?: { key: string; site: string; files: { name: string }[] } };
    return { failed: reply.isError === true, text: reply.content.map(part => part.text ?? "").join("\n"), ...(reply.ask ? { ask: reply.ask } : {}) };
  };
  const open = async (path: string, host = "127.0.0.1") => { const reply = await call("open", { url: `http://${host}:${port}${path}` }); expect(reply.failed).toBe(false); await look(); };
  const look = async (scope?: string) => expect((await call("snapshot", {}, undefined, scope)).failed).toBe(false);
  /** Lets the page move on by itself, and waits until it has (it asks again then). */
  const moveOn = async () => { await vi.waitFor(() => expect(nudges).toHaveLength(1)); nudges[0]!(); await vi.waitFor(() => expect(nudges).toHaveLength(2), 10_000); };
  const attach = (files: string[], more: Record<string, unknown> = {}, approved?: string) => call("upload", { files: files.map(file => join(desk, file)), site: `127.0.0.1:${port}`, ...more }, approved);

  it("two PDFs on a visible field, read back from the page and whole on arrival", async () => {
    await open("/visible");
    const reply = await attach(["cv.pdf", "letter.pdf"]);
    expect(reply).toMatchObject({ failed: false });
    expect(reply.text).toContain('now holds "cv.pdf" (11 bytes), "letter.pdf" (3.7 MB)');
    await vi.waitFor(() => expect(got).toHaveLength(2), 10_000);
    expect(got.map(({ name, type }) => ({ name, type }))).toEqual([{ name: "cv.pdf", type: "application/pdf" }, { name: "letter.pdf", type: "application/pdf" }]);
    expect(got[0]!.body).toBe("%PDF-1.4 cv"); expect(got[1]!.body === big).toBe(true);
  }, 60_000);

  it("a field hidden behind a button, without the button", async () => {
    await open("/hidden");
    expect(await attach(["cv.pdf"])).toMatchObject({ failed: false, text: expect.stringContaining('now holds "cv.pdf"') });
    await vi.waitFor(() => expect(got).toHaveLength(1));
  }, 60_000);

  it("a field the button makes when it is pressed: no picker, the bot is told, and the files reach that field", async () => {
    await open("/made");
    expect((await attach(["cv.pdf"])).text).toContain("no file field right now");
    expect((await call("click", { selector: "#go" })).text).toContain("Attach the file with");
    expect(await attach(["cv.pdf"])).toMatchObject({ failed: false, text: expect.stringContaining('now holds "cv.pdf"') });
    await vi.waitFor(() => expect(got).toMatchObject([{ name: "cv.pdf", body: "%PDF-1.4 cv" }]));
  }, 60_000);

  it("a click that asks for no file says nothing about files", async () => {
    await open("/none");
    expect((await call("click", { selector: "h1" })).text).not.toContain("file");
  }, 60_000);

  it("a field in a frame of the same site", async () => {
    await open("/framed");
    expect(await attach(["cv.pdf"])).toMatchObject({ failed: false, text: expect.stringContaining('now holds "cv.pdf"') });
    await vi.waitFor(() => expect(got).toMatchObject([{ on: "/hidden" }]));
  }, 60_000);

  it("a field in another site's frame goes only to the site the call names", async () => {
    await open("/elsewhere");
    const refused = await attach(["cv.pdf"]);
    expect(refused).toMatchObject({ failed: true, text: expect.stringContaining(`belongs to localhost:${port}`) });
    expect(got).toEqual([]);
    expect(await attach(["cv.pdf"], { site: `localhost:${port}` })).toMatchObject({ failed: false });
    await vi.waitFor(() => expect(got).toHaveLength(1));
  }, 60_000);

  it("several fields: the bot gets the list, then names one", async () => {
    await open("/several");
    const list = await attach(["letter.pdf"]);
    expect(list.failed).toBe(true);
    expect(list.text).toContain('1: "CV"'); expect(list.text).toContain('2: "Cover letter"');
    expect((await attach(["cv.pdf", "letter.pdf"], { field: 2 })).text).toContain("takes one file");
    expect(got).toEqual([]);
    expect(await attach(["letter.pdf"], { field: 2 })).toMatchObject({ failed: false });
    await vi.waitFor(() => expect(got).toHaveLength(1), 10_000);
  }, 60_000);

  it("a page that empties its field is reported as that, not as holding the file", async () => {
    await open("/empties");
    expect((await attach(["cv.pdf"])).text).toContain("then emptied the field");
  }, 60_000);

  it("a file outside the bot's folders and a link that leads there reach no page", async () => {
    await open("/visible");
    expect(await call("upload", { files: [join(top, "private.pdf")], site: `127.0.0.1:${port}` })).toMatchObject({ failed: true, text: expect.stringContaining("outside your own folder") });
    expect(await attach(["looks-fine.pdf"])).toMatchObject({ failed: true, text: expect.stringContaining("a link that leads outside") });
    expect(await attach(["cv.pdf", "looks-fine.pdf"])).toMatchObject({ failed: true });
    expect(got).toEqual([]);
  }, 60_000);

  it("below No limits a selfie field stays the owner's step, an ordinary field gets the files after the owner's yes", async () => {
    level.noLimits = false;
    await open("/selfie");
    expect((await attach(["cv.pdf"])).text).toContain("YOUR TURN");
    expect(got).toEqual([]);
    await open("/hidden");
    const asked = await attach(["cv.pdf"]);
    expect(asked).toMatchObject({ failed: true, ask: { site: `127.0.0.1:${port}`, files: [{ name: "cv.pdf" }] } });
    expect(got).toEqual([]);
    expect(await attach(["letter.pdf"], {}, asked.ask!.key)).toMatchObject({ failed: true });
    expect(got).toEqual([]);
    expect(await attach(["cv.pdf"], {}, asked.ask!.key)).toMatchObject({ failed: false });
    await vi.waitFor(() => expect(got).toMatchObject([{ name: "cv.pdf", body: "%PDF-1.4 cv" }]));
  }, 60_000);

  // Same host, same field: only the document or its address tells that it is another customer's form.
  const customer = (number: number) => `http://127.0.0.1:${port}/visible?customer=${number}`;
  const other = async () => { expect((await call("open", { url: customer(2) }, undefined, "other talk")).failed).toBe(false); await look("other talk"); };
  it.each([
    ["another conversation opens another customer's form", "/visible?customer=1", other],
    ["the page reloads itself", "/reloads", moveOn],
    ["the page moves to another address by itself", "/moves", moveOn],
  ])("a yes is used up and nothing is sent when %s while the card waits", async (_what, path, meanwhile) => {
    level.noLimits = false;
    await open(path);
    const asked = await attach(["cv.pdf"]);
    expect(asked.ask).toBeDefined();
    await meanwhile();
    const refused = await attach(["cv.pdf"], {}, asked.ask!.key);
    await new Promise(done => setTimeout(done, 300));
    expect(got).toEqual([]);
    expect(refused).toMatchObject({ failed: true, text: expect.stringContaining("take a fresh snapshot") });
    expect(refused.ask).toBeUndefined();
    // Not without a look, and then with a new card.
    expect((await attach(["cv.pdf"])).ask).toBeUndefined();
    await look();
    const again = await attach(["cv.pdf"]);
    expect(await attach(["cv.pdf"], {}, again.ask!.key)).toMatchObject({ failed: false });
    await vi.waitFor(() => expect(got).toHaveLength(1));
  }, 60_000);
  it.each([
    ["another conversation opened another customer's form", "/visible?customer=1", other],
    ["the page reloaded itself", "/reloads", moveOn],
  ])("at No limits nothing is sent when %s since the last snapshot", async (_what, path, meanwhile) => {
    await open(path);
    await meanwhile();
    const refused = await attach(["cv.pdf"]);
    await new Promise(done => setTimeout(done, 300));
    expect(got).toEqual([]);
    expect(refused).toMatchObject({ failed: true, text: expect.stringContaining("take a fresh snapshot") });
    await look();
    expect(await attach(["cv.pdf"])).toMatchObject({ failed: false });
    await vi.waitFor(() => expect(got).toHaveLength(1));
  }, 60_000);

  it.each(["/reloads", "/moves"])("a page that moves on in the last moment before the files are set gets nothing: %s", async (path) => {
    await open(path);
    type Send = (method: string, params?: { expression?: string }, ...more: unknown[]) => Promise<unknown>;
    const guard = BrowserDocumentGuard.prototype as unknown as { send: Send }, send = guard.send;
    const spy = vi.spyOn(guard, "send").mockImplementation(async function (this: unknown, method, params, ...more) {
      if (params?.expression?.startsWith("__murageUpload.put(")) await moveOn();
      return send.call(this, method, params, ...more);
    });
    const reply = await attach(["cv.pdf"]).finally(() => spy.mockRestore());
    expect(nudges).toHaveLength(2);
    await new Promise(done => setTimeout(done, 300));
    expect(got).toEqual([]);
    expect(reply).toMatchObject({ failed: true, text: expect.stringContaining("Nothing was attached") });
  }, 60_000);

  it("a page that shows a message as it takes the file does not hold the upload", async () => {
    await open("/alerts");
    expect(await attach(["cv.pdf"])).toMatchObject({ failed: false, text: expect.stringContaining('now holds "cv.pdf"') });
    await vi.waitFor(() => expect(got).toHaveLength(1));
  }, 60_000);

  it("a field the page swaps while the files are handed over gets nothing", async () => {
    await open("/swaps");
    expect(await attach(["letter.pdf"])).toMatchObject({ failed: true, text: expect.stringContaining("Nothing was attached") });
    expect(got).toEqual([]);
  }, 60_000);
});
