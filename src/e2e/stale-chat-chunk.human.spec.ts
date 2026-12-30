// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, preview, type InlineConfig, type Plugin, type PreviewServer } from "vite";
import { TERMS_VERSION } from "../../shared/terms";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { expect, test } from "./page-error-guard";

test.use({ serviceWorkers: "block" });

for (const [title, scriptOnly] of [
  ["a stale chat chunk reloads once after saving the unsent draft and reopens the transcript", false],
  ["a stale chat script 404 after a successful fetch reloads once and keeps the unsent draft", true],
] as const) test(title, async ({ page }) => {
  const outDir = await mkdtemp(join(tmpdir(), "murage-stale-chat-chunk-"));
  const updatedDir = join(outDir, "updated");
  const oldChunk = Promise.withResolvers<void>();
  const transcriptText = "This transcript is already saved";
  const draftText = "Keep these unsent words";
  const draftKey = "murage-dr2:owner:bot:worker:worker-thread";
  let server: PreviewServer | undefined;
  try {
    const previewAssets: Plugin = {
      name: "uncompressed-preview-assets",
      configResolved(config) {
        // Vite preview serves the generated JS directly.
        const precompress = config.plugins.find(plugin => plugin.name === "murage-precompress");
        if (precompress) delete precompress.closeBundle;
      },
    };
    const production: InlineConfig = { mode: "production", logLevel: "error", plugins: [previewAssets] };
    await build({ ...production, build: { outDir } });
    await build({ ...production, base: "/updated/", build: { outDir: updatedDir } });
    server = await preview({
      configFile: false, build: { outDir }, preview: { host: "127.0.0.1", port: 0 }, logLevel: "error",
    });
    const address = server.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const origin = `http://127.0.0.1:${address.port}`;

    const bot = { id: "chief", name: "Chief", chiefOfStaff: true, color: "blue", threadId: "chief-thread", tasks: [], modelSelection: { instanceId: "example", model: "example" } };
    const worker = {
      ...bot, id: "worker", name: "Worker", chiefOfStaff: false, threadId: "worker-thread",
    };
    const messages = [
      { id: "line", role: "user", kind: "text", text: transcriptText, at: 1 },
      { id: "card", role: "bot", kind: "options", text: "Turn on this tool", at: 2, card: {
        kind: "mcpEnable", requestHandle: "p.fixture", mcpEnable: { name: "Example", bot: "Worker", kind: "stdio", pendingKeys: [] },
      } },
    ];
    const replies: Record<string, unknown> = {
      "/api/bots": { bots: [bot, worker], groups: [] },
      "/api/config": { surface: "remote", composio: { configured: false }, profile: { subject: "owner", name: "Owner", email: "owner@example.invalid" } },
      "/api/threads/chief-thread/messages": { messages: [], hasMore: false },
      "/api/threads/worker-thread/messages": { messages, hasMore: false },
      "/api/setup": { firstRun: false, steps: [], agents: [], signedOutAgents: [], next: null, conversationLive: false },
      "/api/terms": { accepted: true, version: TERMS_VERSION },
      "/api/instances": { instances: [{
        instanceId: "example", driverKind: "fixture", displayName: "Example",
        snapshot: { state: "available", authenticated: true },
        models: { default: "example", options: [{ id: "example", label: "Example" }] },
      }] },
      "/api/routines": { routines: [], runs: [] },
      "/api/webhooks": { webhooks: [], attempts: [] },
    };
    const cardWrites: string[] = [];
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.route("**/api/**", route => {
      const { pathname } = new URL(route.request().url());
      if (route.request().method() === "POST" && /\/messages$|\/mcp-enable-cards\//.test(pathname)) cardWrites.push(pathname);
      return pathname === "/api/events" ? route.fulfill({ status: 204 }) : route.fulfill({ json: replies[pathname] ?? {} });
    });
    let updated = false;
    await page.route(origin + "/", route => updated
      ? route.fulfill({ path: join(updatedDir, "index.html"), contentType: "text/html" })
      : route.continue());

    let documents = 0;
    const missing: string[] = [];
    let restored = false;
    const preliminaryFetches = new Set<string>();
    const cardChunk = /\/(?:updated\/)?assets\/McpEnableCard-[^/]+\.js(?:\?|$)/;
    page.on("request", request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents += 1;
    });
    page.on("response", response => {
      if (cardChunk.test(response.url()) && response.request().resourceType() === "fetch" && response.ok()) {
        preliminaryFetches.add(new URL(response.url()).pathname);
      }
    });
    await page.route(cardChunk, async route => {
      const request = route.request();
      if (restored || (scriptOnly && request.resourceType() === "fetch")) return route.continue();
      const { pathname } = new URL(request.url());
      missing.push(pathname);
      if (!pathname.startsWith("/updated/")) await oldChunk.promise;
      return route.fulfill({ status: 404, body: "Build asset removed" });
    });

    await page.addInitScript(() => { localStorage.setItem("help.seen.chat.level-chip", "1"); });
    // An isolated browser returns to the host's offline state when setOffline(false) clears emulation.
    if (!await page.evaluate(() => navigator.onLine)) {
      const session = await page.context().newCDPSession(page);
      await session.send("Network.overrideNetworkState", { offline: false, latency: 1, downloadThroughput: -1, uploadThroughput: -1, connectionType: "ethernet" });
    }
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    expect(await page.evaluate(() => [navigator.onLine, navigator.serviceWorker.controller])).toEqual([true, null]);
    const drawer = page.getByRole("button", { name: "Open bot list" });
    const sidebar = page.getByRole("complementary", { name: "Bots and navigation" });
    await expect(drawer.or(sidebar).first()).toBeVisible();
    if (await drawer.isVisible()) await drawer.click();
    const workerButton = sidebar.locator('[data-sidebar-select="worker"]');
    await expect(workerButton).toBeVisible();
    await workerButton.click();
    const chat = page.getByTestId("chat-column");
    const transcript = chat.getByText(transcriptText, { exact: true });
    const draft = chat.getByRole("textbox", { name: "Message Worker" });
    const retry = chat.getByRole("region", { name: "This didn't open", exact: true }).getByRole("button", { name: "Try again", exact: true });
    await expect(transcript).toBeVisible();
    await expect(draft).toBeEditable();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("murage.lastConversation.v1:local"))).toBe("worker");
    await expect.poll(() => missing).toEqual([expect.stringMatching(/^\/assets\//)]);

    if (scriptOnly) expect(preliminaryFetches.has(missing[0])).toBe(true);

    // Keep the draft in memory until after the confirmed 404. Reload must wait
    // for the production draft writer's lock instead of trusting the textarea.
    await page.evaluate(() => new Promise<void>(ready => {
      void navigator.locks.request("murage-drafts", () => new Promise<void>(release => {
        window.addEventListener("fixture-release-draft-lock", () => release(), { once: true });
        ready();
      }));
    }));
    await draft.fill(draftText);
    const savedDraft = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "{}").text, draftKey);
    expect(await savedDraft()).not.toBe(draftText);
    updated = true;
    oldChunk.resolve();
    await expect(retry).toBeVisible();
    expect(documents, "the chat must stay open while its draft is unsaved").toBe(1);
    await expect(transcript).toBeVisible();
    await expect(draft).toHaveValue(draftText);
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-release-draft-lock")));

    await expect.poll(() => documents, { message: "a confirmed stale chunk must reload exactly once" }).toBe(2);
    await expect.poll(() => missing).toEqual([expect.stringMatching(/^\/assets\//), expect.stringMatching(/^\/updated\/assets\//)]);
    await expect(transcript).toBeVisible();
    await expect(draft).toHaveValue(draftText);
    expect(await savedDraft()).toBe(draftText);
    await expect(retry).toBeEnabled();
    if (scriptOnly) expect(preliminaryFetches.has(missing[1])).toBe(true);
    expect(documents, "a second confirmed 404 must stay in the chat").toBe(2);

    restored = true;
    await retry.click();
    await expect(chat.getByTestId("mcp-enable-card")).toBeVisible();
    await expect(transcript).toBeVisible();
    await expect(draft).toHaveValue(draftText);
    expect(documents).toBe(2);
    expect(cardWrites).toEqual([]);
  } finally {
    oldChunk.resolve();
    await server?.close();
    safeWipeSync(outDir);
  }
});
