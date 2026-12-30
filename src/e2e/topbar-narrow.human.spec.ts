// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// THE PROJECT TOP BAR NEVER PUSHES A CONTROL OUT OF A NARROW CHAT COLUMN (UI-SIDEBAR-PILLS-1222 4.2, B8).
//
// An 800px desktop window with the 320px sidebar pinned and the 320px right panel open leaves the chat column 160px.
// The bar wraps there (container query), but a pill that cannot shrink still sticks out past the column, and the
// column clips it (#root is overflow: clip): the folder pill and the "<lead> answers" pill were cut off. This mounts the
// real ProjectHeader with the app's own stylesheet in a real browser and checks that every control of the bar sits
// inside the column, at that window and at wider ones.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { expect, test } from "@playwright/test";
import { laneDataDir } from "./lane-data-dir";
import tailwindcss from "./scoped-tailwind";

const root = fileURLToPath(new URL("../../", import.meta.url));
const HTML = `<!doctype html><html data-skin="dark"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/src/e2e/topbar-narrow.fixture.tsx"></script></body></html>`;
let vite: ViteDevServer, origin: string;

test.beforeAll(async () => {
  vite = await createServer({
    configFile: false, root, envFile: false, logLevel: "warn", cacheDir: join(laneDataDir("the top bar fixture's Vite cache never uses ~/.murage or a shared /tmp"), "topbar-narrow-vite"),
    resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss(), {
      name: "topbar-narrow-page",
      configureServer(server) {
        server.middlewares.use("/topbar.html", async (req, res) => {
          res.setHeader("content-type", "text/html");
          res.end(await server.transformIndexHtml(req.originalUrl ?? "/topbar.html", HTML));
        });
      },
    }],
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
  });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("No fixture UI port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await vite?.close(); });

for (const [width, sidebar, panel] of [[800, 320, 320], [1024, 320, 320], [1280, 320, 320]] as const) {
  test(`window ${width}px, sidebar ${sidebar}px pinned, panel ${panel}px open: every top bar control is inside the chat column`, async ({ page }) => {
    await page.route("**/api/**", (route) => route.abort());
    await page.setViewportSize({ width, height: 700 });
    await page.goto(`${origin}/topbar.html?sidebar=${sidebar}&panel=${panel}`);
    const bar = page.locator("#column header");
    await expect(bar.getByRole("button", { name: /answers/ })).toBeVisible();
    const layout = await page.evaluate(() => {
      const column = document.getElementById("column")!.getBoundingClientRect();
      const controls = [...document.querySelectorAll<HTMLElement>("#column header :is(button,input,[data-status])")];
      return {
        column: { left: column.left, right: column.right },
        controls: controls.map((el) => {
          // The control and everything drawn inside it: words that run out of a capped pill are clipped just the same.
          const boxes = [el, ...el.querySelectorAll<HTMLElement>("*")].map((part) => part.getBoundingClientRect()).filter((box) => box.width > 0);
          const box = el.getBoundingClientRect();
          return { hidden: !el.getClientRects().length, name: el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent || el.tagName, left: Math.round(Math.min(...boxes.map((part) => part.left))), right: Math.round(Math.max(...boxes.map((part) => part.right))), width: Math.round(box.width) };
        }),
      };
    });
    expect(layout.column.right - layout.column.left).toBe(width - sidebar - panel);
    expect(layout.controls.length).toBeGreaterThanOrEqual(8);
    const narrow = width - sidebar - panel < 520;
    const folded = narrow ? ["quarterly-fixture-project-folder", "New thread", "Call", "Project settings"] : ["Working"];
    expect(layout.controls.filter(c => c.hidden).map(c => c.name)).toEqual(folded);
    // Half a pixel of rounding either way; a control that is there must also have room to be seen.
    const outside = layout.controls.filter(c => !c.hidden).filter((c) => c.left < layout.column.left - 0.5 || c.right > layout.column.right + 0.5 || c.width < 16);
    expect(outside, `controls outside the ${layout.column.right - layout.column.left}px column`).toEqual([]);
    await expect(bar.getByRole("button", { name: /Project threads.*Working/ })).toBeVisible();
    await bar.getByRole("button", { name: "Thread menu" }).click();
    const menu = page.getByRole("menu", { name: "Thread menu" });
    for (const name of ["New thread", "Project settings", "Find in this chat", ...(narrow ? ["Call"] : [])]) {
      const item = menu.getByRole("menuitem", { name, exact: true });
      await expect(item).toBeInViewport({ ratio: 1 });
      expect((await item.boundingBox())!.width).toBeGreaterThanOrEqual(16);
    }
    await page.keyboard.press("Escape");
    if (narrow) await page.getByRole("tab", { name: "Context" }).click();
    else await bar.getByRole("button", { name: "quarterly-fixture-project-folder" }).click();
    await expect(page.getByRole("tabpanel", { name: "Context" }).getByText(/quarterly-fixture-project-folder/).first()).toBeVisible();
  });
}

