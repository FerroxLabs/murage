// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, preview, type PreviewServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { expect, test } from "./page-error-guard";

test.use({ serviceWorkers: "block" });

for (const [title, scriptOnly] of [
  ["an online chat chunk failure keeps the transcript and Retry opens the card in place", false],
  ["an online chat script reset after a successful fetch retries the script in the same document", true],
] as const) test(title, async ({ page }) => {
  const outDir = await mkdtemp(join(tmpdir(), "murage-online-chat-chunk-"));
  let server: PreviewServer | undefined;
  try {
    // Keep the production entry, Vite preload handling and the real lazy chat card.
    await build({
      mode: "production",
      logLevel: "error",
      build: { outDir },
      plugins: [{
        name: "online-chat-chunk-fixture",
        enforce: "pre",
        load(id) {
          if (!id.endsWith("/src/App.tsx")) return;
          return `
            import { useState } from "react";
            import { McpEnableCard } from "@/components/LazyChatCards";
            const message = { id: "card", card: { mcpEnable: {
              name: "Example", bot: "Assistant", kind: "local", pendingKeys: []
            } } };
            export default function App() {
              const [show, setShow] = useState(false);
              return <main>
                <p>Working transcript</p>
                <textarea aria-label="Draft" />
                <button onClick={() => setShow(true)}>Show card</button>
                {show && <McpEnableCard botId="bot" threadId="thread" message={message} />}
              </main>;
            }
          `;
        },
      }],
    });
    server = await preview({
      configFile: false,
      build: { outDir },
      preview: { host: "127.0.0.1", port: 0 },
      logLevel: "error",
    });
    const address = server.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");

    const chunk = /\/assets\/McpEnableCard-[^/]+\.js(?:\?|$)/;
    let restored = false;
    let onlineAtFailure: boolean | undefined;
    let chunkRequests = 0;
    let preliminaryFetches = 0;
    const scriptUrls: string[] = [];
    let documents = 0;
    const writes: string[] = [];
    page.on("request", request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents += 1;
      if (request.method() === "POST") writes.push(request.url());
    });
    page.on("response", response => {
      if (chunk.test(response.url()) && response.request().resourceType() === "fetch" && response.ok()) preliminaryFetches += 1;
    });
    await page.route("**/api/**", route => route.fulfill({ json: {} }));
    await page.route(chunk, async route => {
      chunkRequests += 1;
      const request = route.request();
      if (request.resourceType() === "script") scriptUrls.push(request.url());
      if (restored || (scriptOnly && request.resourceType() === "fetch")) return route.continue();
      onlineAtFailure = await page.evaluate(() => navigator.onLine);
      return route.abort("connectionreset");
    });
    await page.addInitScript(() => { localStorage.setItem("help.seen.chat.level-chip", "1"); });
    // Zero latency clears Chromium's override and exposes the loopback-only runner's offline state.
    const session = await page.context().newCDPSession(page);
    await session.send("Network.overrideNetworkState", {
      offline: false, latency: 1, downloadThroughput: -1, uploadThroughput: -1,
    });
    await page.goto(`http://127.0.0.1:${address.port}`);
    const draft = page.getByRole("textbox", { name: "Draft" });
    const transcript = page.getByText("Working transcript", { exact: true });
    const errorPage = page.getByText("Murage hit an error and stopped drawing");
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await draft.fill("Keep this draft");
    expect(await page.evaluate(() => [navigator.onLine, navigator.serviceWorker.controller])).toEqual([true, null]);
    expect(chunkRequests).toBe(0);

    const failed = page.waitForEvent("requestfailed", request => chunk.test(request.url()));
    const reloaded = page.waitForEvent("request", request =>
      request.isNavigationRequest() && request.frame() === page.mainFrame());
    await page.getByRole("button", { name: "Show card" }).click();
    const failedRequest = await failed;
    if (scriptOnly) {
      expect(preliminaryFetches).toBeGreaterThan(0);
      expect(failedRequest.resourceType()).toBe("script");
    }
    expect(onlineAtFailure).toBe(true);
    await Promise.race([reloaded, retry.waitFor(), errorPage.waitFor()]);
    expect(documents, "the failed chunk must not reload the working chat").toBe(1);
    await expect(transcript).toBeVisible();
    await expect(errorPage).toHaveCount(0);
    await expect(draft).toHaveValue("Keep this draft");
    await expect(retry).toBeEnabled();
    expect(await page.evaluate(() => navigator.onLine)).toBe(true);
    expect(await page.evaluate(() => sessionStorage.getItem("murage-chunk-reload-at"))).toBeNull();

    const failedRequests = chunkRequests;
    restored = true;
    const card = page.getByTestId("mcp-enable-card");
    await retry.click();
    await Promise.race([reloaded, expect(card, "Retry must recover after the chunk request fails").toBeVisible(), errorPage.waitFor()]);
    expect(documents, "Retry must recover without reloading the document").toBe(1);
    await expect(card).toBeVisible();
    if (scriptOnly) {
      expect(scriptUrls).toHaveLength(2);
      expect(scriptUrls[1]).not.toBe(scriptUrls[0]);
    }
    await expect(transcript).toBeVisible();
    await expect(draft).toHaveValue("Keep this draft");
    expect(chunkRequests).toBeGreaterThan(failedRequests);
    expect(writes).toEqual([]);
  } finally {
    await server?.close();
    safeWipeSync(outDir);
  }
});
