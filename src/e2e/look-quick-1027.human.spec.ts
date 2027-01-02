// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LOOKQUICK-1027: six small faults anyone could see, each checked in the real app over a real server.
//   1. nothing lies over Skip and Continue of the first start;
//   2. the late update notice sits above the message box, its link on one line;
//   3. a page title or a window that takes focus draws no box, a real control reached with the keyboard does;
//   4. a page that loads shows in its own place: no layer over the app, and Close can be read;
//   5. a usage meter at 0% looks empty;
//   6. the "?" help tab covers no message and no button.
// LOOK_QUICK_PICS=<dir> keeps a picture of every check, light and dark.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSidebar } from "./fixtures";
import { accountMenuTrigger } from "./sidebar-nav";

type Running = { info: { url: string; dataDir: string }; close(): Promise<void> };
type App = { server: Running; vite: ViteDevServer; origin: string };
const PICS = process.env.LOOK_QUICK_PICS ?? "";
const BOT = "Willow";
const LONG = "This is a longer message that wraps over a few lines, so its bubble runs to the right edge of the chat. ".repeat(3);
const SIZES = [["desktop", 1440, 900], ["phone", 390, 844]] as const;
const THEMES = ["light", "dark"] as const;

async function launch(seed: boolean): Promise<App> {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  const server: Running = await launchVerificationServer(process.env, undefined, seed ? { instrumentationSource: `
    const {Store}=await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
    const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
    const bot=store.createBot({name:${JSON.stringify(BOT)}},{seedMessages:false});
    const now=Date.now();
    for(let i=0;i<8;i++){
      store.appendMessage(bot.threadId,{role:'user',kind:'text',text:${JSON.stringify(LONG)},at:now-(40-i*4)*60000});
      store.appendMessage(bot.threadId,{role:'bot',kind:'text',text:'Done, step '+i+'.',at:now-(39-i*4)*60000});
    }
    store.saveBots();` } : { freshInstall: true });
  try {
    if (seed) {
      const { secret } = await (await fetch(`${server.info.url}/api/desktop-secret`)).json();
      const named = await fetch(`${server.info.url}/api/config`, { method: "PUT", body: JSON.stringify({ profile: { name: "Alex" } }),
        headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" } });
      if (!named.ok) throw new Error(`Could not name the fixture owner: ${named.status}`);
    }
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(server.info.dataDir, "look-quick-vite-cache"),
      resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()],
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: server.info.url } } } });
    await vite.listen(0);
    const address = vite.httpServer!.address();
    if (!address || typeof address === "string") throw new Error("No fixture UI port");
    return { server, vite, origin: `http://127.0.0.1:${address.port}` };
  } catch (error) { await server.close(); throw error; }
}
const stop = async (app?: App) => { try { await app?.vite.close(); } finally { await app?.server.close(); } };

async function start(page: Page, app: App, width: number, height: number) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width, height });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); localStorage.setItem("murage-flux-invite-dismissed", "1"); Object.defineProperty(navigator, "onLine", { get: () => true }); });
  await page.goto(app.origin);
  await expect(page.getByRole("complementary", { name: "Bots and navigation" })).toBeAttached({ timeout: 60_000 });
}
/** The desktop app's updater bridge, saying that checks have failed for days. */
const staleUpdates = (page: Page) => page.addInitScript(() => {
  (window as any).muragebox = { updater: { onState: (listener: (state: unknown) => void) => { listener({ status: "idle", staleCheckSince: "2026-12-20T09:00:00.000Z" }); return () => {}; }, check: async () => {} } };
});
async function openChat(page: Page) {
  const sidebar = await openSidebar(page);
  await sidebar.getByText(BOT, { exact: true }).first().click();
  await expect(page.getByTestId("chat-scroll")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByPlaceholder(`Message ${BOT}`)).toBeVisible();
}
async function openAppSettings(page: Page) {
  const sidebar = await openSidebar(page);
  await sidebar.getByRole("button", { name: "App settings", exact: true }).click();
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  await expect(settings).toBeVisible({ timeout: 30_000 });
  return settings;
}
/** One picture per theme, taken before any assertion can stop the test. */
async function picture(page: Page, name: string, width: number) {
  if (!PICS) return;
  mkdirSync(PICS, { recursive: true });
  for (const theme of THEMES) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(PICS, `${name}-${width}-${theme}.png`) });
  }
}
/** Contrast between the pixels at two points of the page as it is drawn. */
async function pixelContrast(page: Page, a: { x: number; y: number }, b: { x: number; y: number }) {
  const png = (await page.screenshot()).toString("base64");
  return page.evaluate(async ({ png, a, b }) => {
    const image = new Image(); image.src = `data:image/png;base64,${png}`; await image.decode();
    const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
    const scale = image.width / innerWidth;
    const light = ({ x, y }: { x: number; y: number }) => {
      const [r, g, bl] = Array.from(context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data).slice(0, 3).map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
    };
    const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  }, { png, a, b });
}
/** What lies over a control at five points of it; empty when all of it can be pressed. */
const coveredBy = (page: Page, label: string) => page.getByRole("button", { name: label, exact: true }).evaluate((button) => {
  const r = button.getBoundingClientRect();
  const points = [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.15], [0.5, 0.85]].map(([x, y]) => [r.left + r.width * x!, r.top + r.height * y!] as const);
  return points.map(([x, y]) => document.elementFromPoint(x, y)).filter((el) => !el || !button.contains(el)).map((el) => el?.closest("[data-automatic-notice],[data-testid],[role]")?.outerHTML.slice(0, 90) ?? "off screen");
});
const ring = (page: Page) => page.evaluate(() => {
  const el = document.activeElement as HTMLElement; const s = getComputedStyle(el);
  return { tag: el.tagName, text: (el.textContent ?? "").trim().slice(0, 40), drawn: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 };
});

test.beforeEach(({}, info) => { test.skip(info.project.name === "mobile", "sets its own sizes"); });

test.describe("a first start", () => {
  let app: App;
  test.beforeAll(async () => { app = await launch(false); });
  test.afterAll(() => stop(app));
  for (const [size, width, height] of SIZES) test(`1 nothing lies over Skip and Continue (${size})`, async ({ page }) => {
    await staleUpdates(page);
    await start(page, app, width, height);
    const welcome = page.getByRole("dialog", { name: "Hi, I'm Ember. What should I call you?", exact: true });
    const name = welcome.getByLabel("Your name");
    await expect(name).toBeVisible({ timeout: 40_000 });
    await name.fill("Alex");
    await page.waitForTimeout(1_000);
    await picture(page, "1-first-start", width);
    await expect(page.locator("[data-automatic-notice]"), "the Automatic notice waits").toHaveCount(0);
    for (const label of ["Skip", "Continue"]) {
      await expect(welcome.getByRole("button", { name: label, exact: true })).toBeEnabled();
      expect(await coveredBy(page, label), `${label} is free`).toEqual([]);
    }
  });
});

test.describe("a workspace in use", () => {
  let app: App;
  test.beforeAll(async () => { app = await launch(true); });
  test.afterAll(() => stop(app));

  for (const [size, width, height] of SIZES) {
    test(`2 the late update notice sits above the message box, its link on one line (${size})`, async ({ page }) => {
      await staleUpdates(page);
      await start(page, app, width, height);
      await openChat(page);
      const notice = page.getByTestId("update-stale-notice");
      await expect(notice).toBeVisible();
      await expect(notice.getByRole("button", { name: "Check now", exact: true })).toBeVisible();
      await picture(page, "2-late-update", width);
      const seen = await page.evaluate(async () => {
        const notice = document.querySelector("[data-testid=update-stale-notice]")!, r = notice.getBoundingClientRect();
        const link = Array.from(notice.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Check now")!;
        // The button's layout spans have their own rectangles. Measure just the text.
        const text = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
        const range = document.createRange(), lines = new Set<number>();
        while (text.nextNode()) {
          range.selectNodeContents(text.currentNode);
          for (const rect of range.getClientRects()) if (rect.width) lines.add(rect.top);
        }
        // Scrolled-out messages can lie behind the band in layout coordinates.
        const visible = await new Promise<IntersectionObserverEntry[]>((resolve) => {
          const observer = new IntersectionObserver(entries => { observer.disconnect(); resolve(entries); });
          document.querySelectorAll("[data-sidebar-footer], aside[aria-label='Bots and navigation'], [data-row], [data-composer] textarea, [data-composer] button")
            .forEach(el => { if (!notice.contains(el) && !el.closest("[inert]")) observer.observe(el); });
        });
        const over = visible.filter(({ intersectionRect: o }) => o.width > 0 && o.height > 0 && o.left < r.right - 1 && o.right > r.left + 1 && o.top < r.bottom - 1 && o.bottom > r.top + 1)
          .map(({ target }) => target.outerHTML.slice(0, 80));
        const scroller = document.querySelector("[data-testid=chat-scroll]")!;
        return { noticeBottom: r.bottom, boxTop: document.querySelector("[data-composer] textarea")!.getBoundingClientRect().top, lines: lines.size, over, atEnd: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop };
      });
      expect(seen.noticeBottom, "above the message box").toBeLessThanOrEqual(seen.boxTop);
      expect(seen.lines, "Check now is on one line").toBe(1);
      expect(seen.over, `covers nothing (${JSON.stringify(seen)})`).toEqual([]);
    });

    test(`3 a title or window that takes focus has no box, a control does (${size})`, async ({ page }) => {
      await start(page, app, width, height);
      const open: Array<[string, () => Promise<void>, string]> = [
        ["needs-you", async () => { await (await openSidebar(page)).locator('[data-door="needs-you"]').first().press("Enter"); }, "H1"],
        ["team-map", async () => { await openSidebar(page); await accountMenuTrigger(page).press("Enter"); await page.getByRole("menuitem", { name: "Team map", exact: true }).press("Enter"); }, "H1"],
        ["library", async () => { await openSidebar(page); await page.getByRole("button", { name: "New or share", exact: true }).first().press("Enter"); await page.getByRole("menuitem", { name: "Browse the Library", exact: true }).first().press("Enter"); }, "DIV"],
      ];
      for (const [name, go, tag] of open) {
        await go();
        // On a phone the drawer may hand the focus back to its button first; then give the title the focus the page would.
        if (tag === "H1" && width < 768) { const title = page.getByRole("main").getByRole("heading", { level: 1 }).first(); await expect(title).toBeVisible({ timeout: 30_000 }); await page.waitForTimeout(500); await title.evaluate((el: HTMLElement) => { el.tabIndex = -1; el.focus(); }); }
        await expect.poll(async () => (await ring(page)).tag, { message: `${name} takes the focus`, timeout: 30_000 }).toBe(tag);
        await page.waitForTimeout(500);
        await picture(page, `3-${name}`, width);
        expect.soft(await ring(page), `${name}: no box`).toMatchObject({ drawn: false });
        if (name === "needs-you" && width >= 768) {
          // The wide page puts Search before the buttons. Its label draws the focus border.
          const search = page.getByRole("searchbox", { name: "Search Inbox", exact: true });
          const field = search.locator("..");
          const resting = await field.evaluate(el => getComputedStyle(el).borderColor);
          await page.keyboard.press("Tab");
          await expect(search).toBeFocused();
          await expect(field).not.toHaveCSS("border-color", resting);
          await expect(field).toHaveCSS("border-color", await search.evaluate(el => getComputedStyle(el).borderColor));
          await expect(field).toHaveCSS("border-style", "solid");
          await expect(field).not.toHaveCSS("border-width", "0px");
          await picture(page, "3-search-focus", width);
        }
        await page.keyboard.press("Tab");
        await expect.poll(() => ring(page), { message: `${name}: the first button shows its box` }).toMatchObject({ tag: "BUTTON", drawn: true });
      }
    });

    test(`4 a page that loads shows in its own place (${size})`, async ({ page }) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route(/RoutineCalendarPage\.tsx|RoutinesPage\.tsx/, async (route) => { await held; await route.continue().catch(() => undefined); });
      await start(page, app, width, height);
      const door = (await openSidebar(page)).locator('[data-door="routines"]').first();
      // The search field: the one part of the sidebar that looks the same wherever you are (a row or a place is marked).
      const field = page.getByRole("textbox", { name: "Search bots and messages", exact: true });
      const railBefore = width >= 768 ? await field.screenshot() : null;
      await door.click();
      const loading = page.locator("[data-lazy-overlay]");
      await expect(loading).toBeVisible();
      await page.mouse.move(width / 2, height - 60);
      await page.waitForTimeout(500);
      await picture(page, "4-loading-page", width);
      await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" }); await page.waitForTimeout(300);
      const layer = await loading.evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, position: getComputedStyle(el).position }; });
      if (width >= 768) {
        expect(layer.left, "the sidebar stays free").toBeGreaterThanOrEqual(319);
        expect((await field.screenshot()).equals(railBefore!), "the sidebar is not dimmed").toBe(true);
      }
      for (const colorScheme of THEMES) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" }); await page.waitForTimeout(400);
        const contrast = await loading.getByRole("button", { name: "Close", exact: true }).evaluate((button) => {
          const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1; const c = canvas.getContext("2d", { willReadFrequently: true })!;
          c.fillStyle = "#fff"; c.fillRect(0, 0, 1, 1);
          const chain: Element[] = []; for (let el: Element | null = button; el; el = el.parentElement) chain.unshift(el);
          for (const el of [document.querySelector("#root")!.firstElementChild!, ...chain]) { c.fillStyle = getComputedStyle(el).backgroundColor; c.fillRect(0, 0, 1, 1); }
          const light = () => { const [r, g, b] = Array.from(c.getImageData(0, 0, 1, 1).data).slice(0, 3).map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
          const ground = light(); c.fillStyle = getComputedStyle(button).color; c.fillRect(0, 0, 1, 1); const ink = light();
          return (Math.max(ground, ink) + 0.05) / (Math.min(ground, ink) + 0.05);
        });
        expect(contrast, `Close can be read (${colorScheme})`).toBeGreaterThanOrEqual(4.5);
      }
      await loading.getByRole("button", { name: "Close", exact: true }).focus();
      await page.keyboard.press("Escape");
      await expect(loading, "Esc still closes it").toHaveCount(0);
      if (width >= 768) {
        // The rest of the app answers while a page is on its way.
        await door.click();
        await expect(loading).toBeVisible();
        await page.getByRole("complementary", { name: "Bots and navigation" }).getByText(BOT, { exact: true }).first().click();
        await expect(page.getByPlaceholder(`Message ${BOT}`)).toBeVisible();
        await expect(loading).toHaveCount(0);
      }
      release();
    });

    test(`5 a usage meter at 0% looks empty (${size})`, async ({ page }) => {
      await page.addInitScript(() => { try { localStorage.setItem("murage.settings.mode", "advanced"); } catch { /* blocked */ } });
      await start(page, app, width, height);
      const settings = await openAppSettings(page);
      if (width < 768) await settings.getByRole("combobox", { name: "Settings page", exact: true }).selectOption({ label: "Usage and cost" });
      else await settings.getByRole("button", { name: "Usage and cost", exact: true }).click();
      await expect(settings.getByRole("heading", { name: "Usage and cost", exact: true, level: 1 })).toBeVisible();
      for (const name of [/^Read: 0 of /, /^Written: 0 of /, /^Read this month$/, /^Written this month$/]) {
        await expect(settings.getByRole("progressbar", { name })).toBeVisible({ timeout: 20_000 });
      }
      const meters = await settings.getByRole("progressbar").all();
      for (const meter of meters) {
        expect(await meter.evaluate(el => el.getAttribute("aria-valuenow") ?? el.getAttribute("value"))).toBe("0");
      }
      await settings.getByRole("progressbar", { name: "Read this month" }).scrollIntoViewIfNeeded();
      await picture(page, "5-usage", width);
      for (const colorScheme of THEMES) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" }); await page.waitForTimeout(400);
        for (const meter of meters) {
          await meter.scrollIntoViewIfNeeded();
          const r = (await meter.boundingBox())!;
          const inside = await pixelContrast(page, { x: r.x + r.width / 2, y: r.y + r.height / 2 }, { x: r.x + r.width / 2, y: r.y - 3 });
          expect.soft(inside, `${await meter.getAttribute("aria-label")} at 0% is as empty as the card (${colorScheme})`).toBeLessThanOrEqual(1.1);
        }
      }
    });

    test(`6 the help tab covers no message and no button (${size})`, async ({ page }) => {
      await start(page, app, width, height);
      await openChat(page);
      await page.waitForTimeout(1_000);
      await picture(page, "6-help-tab", width);
      const tab = page.locator("[data-help-launcher]");
      if (width < 768) { await expect(tab).toBeHidden(); return; }
      await expect(tab).toBeVisible();
      const over = await tab.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return Array.from(document.querySelectorAll("main, button, a, textarea, [data-row]")).filter((o) => o !== el && !el.contains(o)).filter((o) => { const b = o.getBoundingClientRect(); return b.width > 0 && b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top; }).map((o) => o.outerHTML.slice(0, 80));
      });
      expect(over, "it has its own room").toEqual([]);
      await tab.click();
      await expect(page.locator("[data-help-panel]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(tab, "focus comes back to it").toBeFocused();
      const settings = await openAppSettings(page);
      await settings.getByRole("button", { name: "About and updates", exact: true }).click();
      const help = settings.getByRole("region", { name: "Help", exact: true });
      await expect(help.getByRole("button", { name: "Keyboard shortcuts", exact: true })).toBeVisible();
      await expect(help.getByText("Every shortcut, with a search box.", { exact: true })).toBeVisible();
      await picture(page, "6-help-settings", width);
      await settings.locator("[data-settings-back]").click();
      await expect(settings).toHaveCount(0);
      await tab.click();
      await expect(page.locator("[data-help-panel]")).toBeVisible();
    });
  }
});
