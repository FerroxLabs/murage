// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The shared parts of the one look in a real browser, and proof that the checks the screen specs share (look-rules.ts)
// see a broken page. Own page, own Vite, no harness: look-kit-fixture.tsx. Pictures land in the test's output folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { LOOK_WIDTHS, checkLook, everyControlNamed, noSidewaysScroll, noUnderlinedActions, onePrimary, touchTargets } from "./look-rules";
import { expect, test, type Page } from "./page-error-guard";
import tailwindcss from "./scoped-tailwind";

const root = fileURLToPath(new URL("../../", import.meta.url));
let server: ViteDevServer, origin: string, cache: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "murage-look-kit-"));
  server = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false, resolve: { alias: { "@": join(root, "src") } },
    server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [react(), tailwindcss(), { name: "look-kit-page", configureServer(vite) { vite.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith("/__look")) return next();
      res.setHeader("content-type", "text/html");
      void vite.transformIndexHtml("/__look", '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div><script type="module" src="/src/e2e/look-kit-fixture.tsx"></script></body></html>').then((html) => res.end(html), next);
    }); } }],
  });
  await server.listen(0);
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); if (cache) safeWipeSync(cache); });

const main = (page: Page) => page.getByRole("main", { name: "Good evening, Alex." });
async function open(page: Page, width: number, search = "") {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${origin}/__look?${search}`);
  await expect(main(page)).toBeVisible({ timeout: 30_000 });
}
const box = async (page: Page, title: string) => (await page.locator(".lk-card", { has: page.getByRole("heading", { name: title, exact: true }) }).boundingBox())!;

for (const width of LOOK_WIDTHS) for (const skin of ["dark", "light"]) {
  test(`every part keeps the rules at ${width}px, ${skin}`, async ({ page }, info) => {
    await open(page, width, `skin=${skin}`);
    await page.screenshot({ path: info.outputPath(`kit-${width}-${skin}.png`) });
    await page.getByRole("heading", { name: "Find" }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath(`kit-${width}-${skin}-below.png`) });
    await checkLook(page, main(page));
  });
}

test("the columns follow the room the page has, not the window", async ({ page }) => {
  await open(page, 1440);
  const [needs, day, team] = [await box(page, "Needs you"), await box(page, "Your day"), await box(page, "Your team")];
  expect(needs.x < day.x && day.x < team.x && needs.y === day.y && day.y === team.y, "three across").toBe(true);
  // the same window with a sidebar open: 840 px of page
  await open(page, 1440, "side=1");
  const [needs2, day2, team2] = [await box(page, "Needs you"), await box(page, "Your day"), await box(page, "Your team")];
  expect(day2.x > needs2.x && day2.y === needs2.y, "two across").toBe(true);
  expect(team2.x, "the third sits under the first").toBe(needs2.x);
  expect(Math.round(team2.y - needs2.y - needs2.height), "with no gap a taller neighbour opened").toBe(16);
  await open(page, 1440, "side=1&empty=1");
  const [day3, team3] = [await box(page, "Your day"), await box(page, "Your team")];
  expect(day3.y === team3.y && Math.abs(day3.width - team3.width) < 1, "nothing needs you: the other two share the width").toBe(true);
  await open(page, 700);
  expect((await box(page, "Your day")).x, "one column").toBe((await box(page, "Needs you")).x);
});

test("a press never changes a button's width, and nothing beside it moves", async ({ page }) => {
  await open(page, 1440);
  const button = page.locator('.lk-btn[data-kind="primary"]');
  const settle = (error?: string) => page.evaluate((e) => (window as unknown as { settle(e?: string): void }).settle(e), error);
  const at = await button.boundingBox();
  await button.click();
  await expect(button).toHaveText("Backing up");
  await expect(button).toBeFocused();
  expect((await button.boundingBox())!.width).toBe(at!.width);
  await settle("The disk is full.");
  await expect(button).toHaveText("Try again");
  await expect(page.locator(".lk-answer").getByText("The disk is full.")).toBeVisible();
  expect((await button.boundingBox())!.width).toBe(at!.width);
  await button.click();
  await settle();
  await expect(button).toHaveText("Backed up");
  expect((await button.boundingBox())!.width).toBe(at!.width);
  await expect(button).toHaveText("Back up", { timeout: 3000 });
});

test("the whole row opens, its own buttons do not, and the keyboard reaches both with a ring", async ({ page }) => {
  await open(page, 1440);
  const opened = () => page.evaluate(() => (window as unknown as { opened: string[] }).opened);
  const row = page.locator(".lk-row", { hasText: "Send 14 follow-up emails" });
  const size = (await row.boundingBox())!;
  await page.mouse.click(size.x + 4, size.y + 4);
  await row.getByRole("button", { name: "Deny" }).click();
  expect(await opened()).toEqual(["emails", "deny"]);
  await row.getByRole("button", { name: "Send 14 follow-up emails" }).focus();
  await page.keyboard.press("Tab");
  await expect(row.getByRole("button", { name: "Approve" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  expect(await opened()).toEqual(["emails", "deny", "emails"]);
  expect(await row.locator(".lk-row-hit").evaluate((el) => getComputedStyle(el, "::after").outlineStyle)).toBe("solid");
});

test("the name of an icon button shows beside it, also inside the page area", async ({ page }) => {
  await open(page, 1440, "side=1");
  const button = page.getByRole("button", { name: "Open Routines" });
  await button.hover();
  const tip = page.getByRole("tooltip");
  await expect(tip).toHaveText("Open Routines");
  const [b, t] = [(await button.boundingBox())!, (await tip.boundingBox())!];
  expect(Math.abs(b.x + b.width / 2 - (t.x + t.width / 2)), "centred on its button").toBeLessThan(60);
  expect(Math.abs(b.y - (t.y + t.height)), "just above it").toBeLessThan(12);
});

test("with less motion nothing scales, slides or shimmers", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, 1440);
  const button = page.getByRole("button", { name: "Deny" });
  await button.hover();
  await page.mouse.down();
  expect(await button.evaluate((el) => getComputedStyle(el).transform)).toBe("none");
  await page.mouse.up();
  expect(await page.locator(".lk-skel").first().evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
});

test("a finger reaches every target on a wide touch screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await open(page, 1024);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await checkLook(page, main(page));
  } finally { await context.close(); }
});

test("the shared checks see a broken page", async ({ page }) => {
  await open(page, 390);
  await page.evaluate(() => {
    const add = (html: string) => document.querySelector(".lk-wrap:not([data-head] *)")!.insertAdjacentHTML("beforeend", html);
    add('<button class="lk-btn" data-kind="primary">Second</button><button style="text-decoration:underline">Open it</button><button aria-label="" style="width:20px;height:20px"></button><div style="width:600px;height:4px">wide</div>');
  });
  await expect(onePrimary(main(page))).rejects.toThrow(/one primary button/);
  await expect(noUnderlinedActions(main(page))).rejects.toThrow(/Open it/);
  await expect(touchTargets(main(page))).rejects.toThrow(/20x20/);
  await expect(everyControlNamed(main(page))).rejects.toThrow(/spoken name/);
  await expect(noSidewaysScroll(page, main(page))).rejects.toThrow(/wide/);
});
