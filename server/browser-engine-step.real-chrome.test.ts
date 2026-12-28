// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot's website sign-ins across an engine step and back, with both real engines and a real Chromium, through the
// relay and the restore store as they ship: signed in on the older engine, open on the newer one, signed out, signed in
// again, back on the older one. Both engines must keep the session in the same file; no other name may appear.
//
// Runs only with both engines: MURAGE_REAL_AGENT_BROWSER_OLD (0.45.0-omb.1), MURAGE_REAL_AGENT_BROWSER (0.45.1-omb.3)
// and AGENT_BROWSER_EXECUTABLE_PATH (Chromium).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentBrowserIntegration, BROWSER_HOST_TEST, browserSessionId, closeCapabilitySeam, verifyAgentBrowserBinary } from "./browser-engine.ts";
import { resolveAgentBrowserReleaseAsset } from "./browser-engine-release.ts";
import { createNativeBrowser } from "./browser-native-relay.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

// A test container restricts user namespaces, so Murage's Linux sandbox gate (never the subject here) is answered as passed.
vi.mock("./browser-sandbox.ts", async (load) => ({ ...(await load<typeof import("./browser-sandbox.ts")>()), ensureBrowserSandboxAccess: async () => {} }));
// One app pins one engine; this test runs two, so both printed versions pass the launch check.
vi.mock("./browser-engine-release.ts", async (load) => ({ ...(await load<typeof import("./browser-engine-release.ts")>()), agentBrowserVersionOutputAccepted: (output: string) => /^agent-browser 0\.45\.[01]$/u.test(output) }));

const older = process.env.MURAGE_REAL_AGENT_BROWSER_OLD, newer = process.env.MURAGE_REAL_AGENT_BROWSER;
const KEY = "e".repeat(64);
const PAGE = `<!doctype html><p id="who"></p><script>
  const as = new URLSearchParams(location.search).get("as");
  if (as) localStorage.setItem("user", as); else if (location.pathname === "/out") localStorage.clear();
  who.textContent = "cookie=" + (/sid=(\\w+)/.exec(document.cookie)?.[1] ?? "none") + " storage=" + (localStorage.getItem("user") ?? "none");
</script>`;

describe.skipIf(!older || !newer || !process.env.AGENT_BROWSER_EXECUTABLE_PATH || process.platform !== "linux")("sign-ins across an engine step", () => {
  let server: Server, base = "", dataDir = "";
  beforeAll(async () => {
    expect([older!, newer!].map(engine => execFileSync(engine, ["--version"], { encoding: "utf8" }).trim())).toEqual(["agent-browser 0.45.0", "agent-browser 0.45.1"]);
    (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST] = { assertSandbox() {} };
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://x"), as = url.searchParams.get("as");
      response.writeHead(200, { "content-type": "text/html", ...(as ? { "set-cookie": `sid=${as}; Max-Age=86400; Path=/` } : url.pathname === "/out" ? { "set-cookie": "sid=; Max-Age=0; Path=/" } : {}) });
      response.end(PAGE);
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
    base = `http://site.localhost:${(server.address() as { port: number }).port}`;
    dataDir = mkdtempSync(join(tmpdir(), "mb-step-"));
  });
  afterAll(async () => {
    vi.restoreAllMocks(); delete (globalThis as Record<symbol, unknown>)[BROWSER_HOST_TEST];
    await new Promise<void>(done => server.close(() => done()));
    removeTempDirSync(dataDir);
  });

  /** One browser run of `bot` on `engine`: opens each path in turn, closes, and gives what the last page saw. */
  async function run(engine: string, bot: string, ...paths: string[]): Promise<string> {
    const spec = agentBrowserIntegration({ binaryPath: engine, session: browserSessionId(bot, "", "step"), encryptionKey: KEY, dataDir, realmId: "step", env: process.env });
    await verifyAgentBrowserBinary(spec.command, spec.env);
    const at = statSync(spec.command);
    vi.spyOn(closeCapabilitySeam, "admission").mockReturnValue({ path: resolve(spec.command), stamp: `${at.dev}:${at.ino}:${at.size}:${at.mtimeMs}:${at.ctimeMs}`, asset: resolveAgentBrowserReleaseAsset("linux", process.arch, false)! });
    const native = createNativeBrowser(spec);
    try {
      await native.command(["get", "url"]);
      for (const path of paths) await native.request("tools/call", { name: "agent_browser_open", arguments: { url: base + path } });
      const reply = await native.request("tools/call", { name: "agent_browser_get_text", arguments: { selector: "#who" } });
      return /cookie=\w+ storage=\w+/u.exec(JSON.stringify(reply))?.[0] ?? JSON.stringify(reply);
    } finally { await native.close(); }
  }
  /** Every saved-session file anywhere under the data folder. */
  const saved = () => (readdirSync(dataDir, { recursive: true }) as string[]).map(path => path.split("/").at(-1)!)
    .filter(name => /^(?:murage-|v2@)/u.test(name)).sort();
  const files = (bot: string) => { const s = browserSessionId(bot, "", "step"); return [`${s}-${s}.json.enc`, `${s}.murage-storage.enc`]; };

  it("each engine continues where the other stopped, in the one file 0.45.0 names", async () => {
    expect(await run(older!, "one", "/in?as=anna")).toBe("cookie=anna storage=anna");
    expect(await run(newer!, "one", "/")).toBe("cookie=anna storage=anna");
    expect(saved()).toEqual(files("one"));
    expect(await run(newer!, "one", "/out")).toBe("cookie=none storage=none");
    expect(await run(newer!, "one", "/")).toBe("cookie=none storage=none");
    expect(await run(newer!, "one", "/in?as=bob")).toBe("cookie=bob storage=bob");
    expect(saved()).toEqual(files("one"));
    // The step back: the older engine has the last sign-in, and what it signs out of stays signed out later.
    expect(await run(older!, "one", "/")).toBe("cookie=bob storage=bob");
    expect(await run(older!, "one", "/out")).toBe("cookie=none storage=none");
    expect(await run(newer!, "one", "/")).toBe("cookie=none storage=none");
    expect(saved()).toEqual(files("one"));
  }, 180_000);

  it("two bots never see each other's sign-in on either engine", async () => {
    expect(await run(older!, "two", "/in?as=cara")).toBe("cookie=cara storage=cara");
    expect(await run(newer!, "three", "/")).toBe("cookie=none storage=none");
    expect(await run(newer!, "three", "/in?as=dave")).toBe("cookie=dave storage=dave");
    expect(await run(newer!, "two", "/")).toBe("cookie=cara storage=cara");
    expect(await run(older!, "three", "/")).toBe("cookie=dave storage=dave");
    expect(saved().filter(name => !files("one").includes(name))).toEqual([...files("two"), ...files("three")].sort());
  }, 180_000);
});
