// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the three small look specs share: one Vite with the fixture page, a fake server, and the check that no words are
// cut inside a card. LOOK_SHOTS=<dir> also keeps a picture of every state.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { expect, type Locator, type Page } from "./page-error-guard";
import tailwindcss from "./scoped-tailwind";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** One Vite that serves `entry` as a whole page. */
export async function servePage(entry: string): Promise<{ origin: string; close(): Promise<void> }> {
  const cache = mkdtempSync(join(tmpdir(), "murage-look-small-"));
  const vite: ViteDevServer = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false, resolve: { alias: { "@": join(root, "src") } },
    server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [react(), tailwindcss(), { name: "look-small-page", configureServer(server) { server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith("/__look-small")) return next();
      res.setHeader("content-type", "text/html");
      void server.transformIndexHtml("/__look-small", `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{margin:0;height:100%}</style><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`).then((html) => res.end(html), next);
    }); } }],
  });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  return { origin: `http://127.0.0.1:${address.port}/__look-small`, close: async () => { await vite.close(); safeWipeSync(cache); } };
}

export const bot = (id: string, name: string, title: string, section: string, color: string, extra: object = {}) => ({
  id, name, title, section, color, threadId: `t-${id}`, modelSelection: { instanceId: "claude", model: "claude-opus-5" }, tasks: [], messages: [], description: "", ...extra,
});
export const BOTS = [
  bot("sable", "Sable", "Chief of Staff", "", "orange", { chiefOfStaff: true, chiefScope: "workspace" }),
  bot("moss", "Moss", "Bookkeeper", "Office", "pink", { activity: "waiting-on-you" }),
  bot("wren", "Wren", "Writer", "Marketing", "purple"),
  bot("juno", "Juno", "Research analyst", "Product", "green", { activity: "waiting-on-you" }),
  bot("orion", "Orion", "Developer", "Product", "blue", { activity: "waiting-on-you" }),
];
export const GROUPS = [
  { id: "relaunch", name: "Website relaunch", threadId: "t-relaunch", memberIds: ["juno", "orion"], tasks: [], messages: [], channelProject: { folder: "relaunch" } },
  { id: "launch", name: "Launch room", threadId: "t-launch", memberIds: ["wren", "juno"], tasks: [], messages: [] },
];

export type Answer = (url: URL) => { status?: number; body: unknown } | "never" | undefined;

/** The page on a fake server: `answer` speaks first, the workspace's own reads are answered here. */
export async function openPage(page: Page, url: string, answer: Answer, bots: unknown[] = BOTS, groups: unknown[] = GROUPS) {
  await page.addInitScript(() => {
    localStorage.setItem("help.seen.chat.level-chip", "1");
    class Events {
      onopen: (() => void) | null = null; onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null; onerror: unknown = null;
      constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, chatsGen: { epoch: "look", rev: 0 } }), lastEventId: "" }); }, 0); }
      addEventListener() {} removeEventListener() {} close() {}
    }
    Object.defineProperty(window, "EventSource", { configurable: true, value: Events });
  });
  await page.route("**/api/**", async (route) => {
    const at = new URL(route.request().url());
    const own = answer(at);
    if (own === "never") return;
    if (own) return route.fulfill({ status: own.status ?? 200, json: own.body as object });
    const json = (body: object) => route.fulfill({ json: body });
    switch (at.pathname) {
      case "/api/bots": return json({ bots, groups, computerControl: {} });
      case "/api/config": return json({ surface: "desktop", features: {}, rooms: { turnTimeoutMinutes: 5 }, profile: { name: "Alex", email: "" } });
      case "/api/instances": return json({ instances: [] });
      case "/api/routines": return json({ routines: [], runs: [] });
      default: return json({});
    }
  });
  await page.goto(url);
}

/** No words are cut off by a button, a badge or a card's edge. A name, a title and a preview may end in "…" (STYLE.md S8). */
export async function noCutWords(page: Page, root: Locator) {
  const cut = await root.evaluate((el) => {
    const out: string[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode, holder = node.parentElement!;
      if (!node.textContent?.trim() || !holder.getClientRects().length || holder.closest(".sr-only, .lk-btn-size, option, .lk-chips")) continue;
      let ellipsis = false;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (let box: HTMLElement | null = holder; box && box !== el && !box.matches("[data-box-body]"); box = box.parentElement) {
        const style = getComputedStyle(box);
        if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none") { ellipsis = true; break; }
        if (style.overflow === "visible" && !box.matches(".lk-btn, .lk-badge, .lk-item, .lk-notice, .lk-row")) continue;
        const edge = box.getBoundingClientRect();
        for (const line of range.getClientRects()) if (line.right > edge.right + 1 || line.left < edge.left - 1) { out.push(`"${node.textContent.trim().slice(0, 50)}" in ${box.className}`); break; }
      }
      if (ellipsis) continue;
    }
    return [...new Set(out)];
  });
  expect(cut, `no words cut at ${page.viewportSize()?.width}px`).toEqual([]);
}

const SHOTS = process.env.LOOK_SHOTS;
export async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
export const heightFor = (width: number) => (width === 2200 ? 1240 : width < 520 ? 844 : 900);
