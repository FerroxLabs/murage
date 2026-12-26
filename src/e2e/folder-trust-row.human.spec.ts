// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The folder note in a chat, before and after "Trust this folder", at the widths a chat has. Pictures land in FOLDER_ROW_SHOTS_DIR when set.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { expect, test, type Page } from "./page-error-guard";
import tailwindcss from "./scoped-tailwind";

let server: ViteDevServer, origin: string, cache: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-folder-row-"));
  server = await createServer({ configFile: false, root, envFile: false, cacheDir: cache, resolve: { alias: { "@": `${root}/src` } }, server: { host: "127.0.0.1", watch: null, hmr: false }, plugins: [tailwindcss(), {
    name: "folder-row-fixture",
    resolveId(id) { if (id === "/__folder-row.js") return "\0folder-row"; },
    load(id) { if (id === "\0folder-row") return `
      import React from "react"; import { createRoot } from "react-dom/client"; import { FolderTrustRow } from "/src/components/FolderTrustRow.tsx"; import "/src/styles.css";
      document.documentElement.dataset.skin = new URLSearchParams(location.search).get("skin");
      createRoot(document.getElementById("root")).render(React.createElement("div", { className: "px-5 py-3 max-md:px-3" },
        React.createElement(FolderTrustRow, { kind: "withheld", sources: "AGENTS.md, MCP servers (.mcp.json)", botId: "bot", threadId: "chat", phone: false })));`; },
    configureServer(vite) { vite.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith("/__folder-row?")) return next();
      res.setHeader("content-type", "text/html");
      res.end('<body style="margin:0;background:var(--color-app);color:var(--color-ink)"><div id="root"></div><script type="module" src="/__folder-row.js"></script></body>');
    }); },
  }] });
  await server.listen(0);
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); safeWipeSync(cache); });

/** The card, every word drawn in it, and how many lines the words take. */
const measure = (page: Page) => page.getByTestId("folder-trust-row").evaluate((card) => {
  const box = card.getBoundingClientRect(), words: DOMRect[] = [], walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) { const range = document.createRange(); range.selectNodeContents(walk.currentNode); words.push(...range.getClientRects()); }
  return { height: box.height, past: Math.max(...words.map(word => word.right)) - box.right, before: box.left - Math.min(...words.map(word => word.left)),
    lines: new Set(words.map(word => Math.round((word.top + word.height / 2) / 8))).size, sideways: document.documentElement.scrollWidth - innerWidth };
});

for (const skin of ["light", "dark"]) for (const width of [320, 480, 800, 1100]) test(`the folder note at ${width} px, ${skin}`, async ({ page }) => {
  const dir = process.env.FOLDER_ROW_SHOTS_DIR;
  if (dir) mkdirSync(dir, { recursive: true });
  const row = page.getByTestId("folder-trust-row");
  const fits = async (state: string) => {
    if (dir) await page.screenshot({ path: join(dir, `folder-${state}-${width}-${skin}.png`) });
    const m = await measure(page);
    expect.soft(m.past, `${state}: no word past the card ${JSON.stringify(m)}`).toBeLessThanOrEqual(0);
    expect.soft(m.before, state).toBeLessThanOrEqual(0);
    expect.soft(m.sideways, state).toBeLessThanOrEqual(0);
    expect.soft(m.lines, `${state}: lines ${JSON.stringify(m)}`).toBeLessThanOrEqual(width < 480 ? 6 : 4);
  };
  let answer = 500;
  await page.route("**/api/folder-trust", route => route.fulfill({ status: answer, contentType: "application/json", body: "{}" }));
  await page.setViewportSize({ width, height: 320 });
  await page.goto(`${origin}/__folder-row?skin=${skin}`);
  await expect(row).toContainText("Folder not trusted");
  await fits("before");

  await page.getByTestId("folder-trust-row-trust").click();
  await expect(row).toContainText("Could not trust this folder.");
  await fits("error");

  answer = 200;
  await page.getByTestId("folder-trust-row-trust").click();
  await expect(row).toContainText("Trusted. This folder's instructions apply from your next message.");
  await fits("trusted");
  await expect.soft(row).not.toContainText("Folder not trusted");
  await expect.soft(row.locator("svg.lucide-shield-check")).toHaveCount(1);
  await expect.soft(row.locator("svg.lucide-shield-off")).toHaveCount(0);
});
