// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 0.1.62 navigation (NAV-OVERHAUL.md, Option B) against the REAL app and
// a real harness with its own temp data dir: the sidebar's place strip and You
// menu, and grouped Settings, at 1440x900, 1280x720, a short 1280x560, the
// 900x600 Electron minimum and a 390x844 phone.
//
// What Sean asked for is checked, not just photographed: everything scrolls
// (the Settings list and the page each on their own, the dialog never), the
// phone gets a full-bleed sheet with a grouped strip and nothing clipped
// sideways, and Settings search still finds pages across the groups.
// Screenshots land in NAV_SHOTS_DIR when set, else the test's output dir.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSidebar } from "./fixtures.ts";
import { accountMenuTrigger } from "./sidebar-nav";
import type { Locator } from "@playwright/test";

/** UX 1.0.13: the four doors at the top of the rail, in order, with their visible labels. */
const DOORS = [["today", "Today"], ["chats", "Chats"], ["needs-you", "Needs you"], ["routines", "Routines"]] as const;
const sidebarDoor = (sidebar: Locator, door: (typeof DOORS)[number][0]) => sidebar.locator(`[data-door="${door}"]`).first();

let fixture: { info: { url: string; dataDir: string }; close(): Promise<void> }, vite: ViteDevServer, origin: string, headers: Record<string, string>;

async function api(path: string, method = "GET", body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  fixture = await launchVerificationServer(process.env);
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const model = { instanceId: "verification", model: "sonnet" };
    const ids: string[] = [];
    for (const [name, section] of [["Iris", "Growth"], ["Marlow", "Growth"], ["Olin", "Growth"], ["Pixel", ""], ["Vesper", ""], ["Quill", "Research"], ["Ada", "Research"], ["Tamsin", ""], ["Rowan", "Research"], ["Juno", ""]] as const) {
      ids.push((await api("/api/bots", "POST", { name, title: `${name} fixture`, modelSelection: model, ...(section ? { section } : {}) })).bot.id);
    }
    await api("/api/groups", "POST", { name: "Launch room", memberIds: ids.slice(0, 3) });
    await api("/api/groups", "POST", { name: "Research desk", memberIds: ids.slice(5, 8) });
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "nav-vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(0); const address = vite.httpServer!.address(); if (!address || typeof address === "string") throw Error("No nav fixture port"); origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

// What's new is always in the menu on the desktop; a version without a page
// opens its release notes (whatsNewTarget in src/lib/whats-new.ts).
const HAS_WHATS_NEW = true;
const shotDir = (fallback: string) => { const dir = process.env.NAV_SHOTS_DIR || fallback; mkdirSync(dir, { recursive: true }); return dir; };
const settings = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

async function start(page: Page, width: number, height: number, skin = "dark", floating = true) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width, height });
  // The email gate key makes this an install that has run before, which keeps
  // the density it showed; the 0.1.62 default (Names and last message at 280px) is set here.
  await page.addInitScript((value) => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("murage-skin", value); localStorage.setItem("murage.settings.mode", "advanced"); if (!localStorage.getItem("murage.sidebarDensity")) localStorage.setItem("murage.sidebarDensity", "compact"); }, skin);
  // The dialog has its own grouped bot rows and scrolling. Fresh desktops now open Settings as a page.
  if (floating) await page.addInitScript(() => localStorage.setItem("murage.settings.frame", "off"));
  await page.goto(origin);
  await expect(page.getByRole("complementary", { name: "Bots and navigation" })).toBeAttached({ timeout: 60_000 });
  // Juno is in no team, so every layout shows this bot (on Pictures only a team is behind Groups)
  await expect(page.getByText("Juno", { exact: true }).first()).toBeAttached({ timeout: 30_000 });
}

/** The list and the page scroll on their own; the dialog itself never does. */
async function scrollShape(page: Page) {
  const dialog = settings(page);
  return dialog.evaluate((element) => {
    const nav = element.querySelector("nav")!;
    const page = element.querySelector(".overflow-y-auto:not(nav)") as HTMLElement;
    const style = getComputedStyle(element);
    return {
      dialogClips: style.overflowX === "clip" && style.overflowY === "clip",
      dialogFits: element.getBoundingClientRect().bottom <= innerHeight + 1 && element.getBoundingClientRect().top >= -1,
      navScrolls: nav.scrollHeight > nav.clientHeight + 1,
      // The Bots group stays closed until asked, so the app's own list (title, search, groups and pages) does not grow with the bots.
      botRows: nav.querySelectorAll("[data-settings-bot]").length,
      navOverflowY: getComputedStyle(nav).overflowY,
      navOverflowX: getComputedStyle(nav).overflowX,
      pageOverflowY: getComputedStyle(page).overflowY,
    };
  });
}

for (const [width, height] of [[1440, 900], [1280, 720], [1280, 560]] as const) test(`desktop sidebar and grouped Settings at ${width}x${height}`, async ({ page }, info) => {
  const dir = shotDir(info.outputPath("shots"));
  await start(page, width, height);
  const sidebar = await openSidebar(page);
  // 1.0.28: the four doors are on screen, labelled, side by side above the foot
  for (const [door, label] of DOORS) {
    await expect(sidebarDoor(sidebar, door)).toBeVisible();
    await expect(sidebarDoor(sidebar, door)).toContainText(label);
  }
  const places = await sidebar.locator("[data-door]").evaluateAll((els) => els.map((el) => { const box = el.getBoundingClientRect(); return { left: Math.round(box.left), top: Math.round(box.top) }; }));
  expect(places).toHaveLength(4);
  expect(new Set(places.map((place) => place.top)).size).toBe(1);
  expect(places.map((place) => place.left)).toEqual([...places.map((place) => place.left)].sort((a, b) => a - b));
  await expect(sidebar.locator("[data-sidebar-place]")).toHaveCount(0);
  await expect(sidebar).toHaveCSS("width", "280px");
  await expect(sidebarDoor(sidebar, "routines")).toHaveAttribute("title", "What your bots do on a schedule");
  await expect(sidebar.getByRole("button", { name: "Tools", exact: true })).toHaveCount(0);
  await page.screenshot({ path: join(dir, `sidebar-${width}x${height}.png`) });

  // the You menu: a real menu, arrow keys, Escape gives focus back
  await accountMenuTrigger(sidebar).click();
  const menu = page.getByRole("menu", { name: "Your menu" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText([/Health/, /About me/, /Files/, /Connected apps/, /Team map/, /Phone/, /^More$/, /^Murage settings/]);
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem").nth(1)).toBeFocused();
  await page.screenshot({ path: join(dir, `you-menu-${width}x${height}.png`) });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(accountMenuTrigger(sidebar)).toBeFocused();
  await accountMenuTrigger(sidebar).click();
  await menu.getByRole("menuitem", { name: "More", exact: true }).click();
  const more = menu.getByRole("menu", { name: "More", exact: true });
  await expect(more.getByRole("menuitem")).toHaveText([...(HAS_WHATS_NEW ? [/What's new/] : []), /Keyboard shortcuts/, /Get set up/, /^Murage \d/]);
  await page.keyboard.press("Escape");
  await expect(more).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // Settings: grouped, the list and the page scroll apart, the dialog never
  await page.keyboard.press("ControlOrMeta+,");
  await expect(settings(page)).toBeVisible();
  const nav = settings(page).getByRole("navigation", { name: "Settings sections" });
  // Cross the heading between Keys & engines and Tools & access.
  await nav.getByRole("button", { name: "Usage", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(nav.getByRole("button", { name: "Tools", exact: true })).toBeFocused();
  // 1.0.26 H17: Overview on its own, then the five approved headings (v10 rail); Advanced mode is on here
  await expect(nav.getByRole("group")).toHaveCount(6);
  await expect(nav.getByRole("group", { name: "Keys & engines" }).getByRole("button")).toHaveText(["Models & engines", "Search, images and dictation", "Usage"]);
  await expect(nav.getByRole("group", { name: "Tools & access" }).getByRole("button")).toHaveText(["Tools", "Connected apps", "Computer & browser"]);
  const shape = await scrollShape(page);
  expect(shape).toMatchObject({ dialogClips: true, dialogFits: true, navOverflowY: "auto", pageOverflowY: "auto" });
  // the ten fixture bots plus the one starter bot every fresh data dir gets (Store.seedIfEmpty, server/index.ts): five rows under
  // Bots, then Browse bots (11), which lists them all on a page of its own
  expect(shape.botRows).toBe(5);
  const browse = nav.getByRole("button", { name: "Browse bots (11)", exact: true });
  await browse.click();
  await expect(settings(page).locator("[data-settings-browse-row]")).toHaveCount(11);
  // no label is cut off: every section name and every door label fits
  const clipped = await page.evaluate(() => [...document.querySelectorAll('[data-settings-section] span, [data-door] > span:nth-child(2)')]
    .filter((el) => (el as HTMLElement).scrollWidth > (el as HTMLElement).clientWidth + 1).map((el) => el.textContent));
  expect(clipped, JSON.stringify(clipped)).toEqual([]);
  await page.screenshot({ path: join(dir, `settings-${width}x${height}.png`) });

  // Up/Down move between sections; headings are not stops
  await nav.getByRole("button", { name: "General", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(nav.getByRole("button", { name: "Backups", exact: true })).toBeFocused();
  await nav.getByRole("button", { name: "Phone and other devices", exact: true }).focus();
  await page.keyboard.press("ArrowDown");
  await expect(nav.getByRole("button", { name: "Calls", exact: true })).toBeFocused();

  // the last section is reachable at every height, the header stays put
  const experimental = nav.getByRole("button", { name: "About & help", exact: true });
  await experimental.scrollIntoViewIfNeeded();
  await experimental.click();
  await expect(experimental).toHaveAttribute("aria-current", "page");
  await expect(settings(page).getByRole("button", { name: "Close settings" })).toBeInViewport();
  await page.screenshot({ path: join(dir, `settings-bottom-${width}x${height}.png`) });

  // Images: two levels deep, Setup and Library tabs; its page scrolls alone. The page is named Search, images and dictation
  // (settings.page.webSearch, since 584db7c3a, settings shell B: 14 pages under six headings).
  await nav.getByRole("button", { name: "Search, images and dictation", exact: true }).click();
  await expect(settings(page).getByRole("tab", { name: "Setup" })).toHaveAttribute("aria-selected", "true");
  await expect(settings(page).locator('#image-settings-heading').getByRole('region', { name: 'Image generation', exact: true })).toBeVisible();
  await page.screenshot({ path: join(dir, `settings-images-${width}x${height}.png`) });
  await settings(page).getByRole("tab", { name: "Library" }).click();
  await expect(settings(page).getByRole("tab", { name: "Library" })).toHaveAttribute("aria-selected", "true");

  // search still finds pages across the groups
  const search = settings(page).getByRole("textbox", { name: "Search settings" });
  // (1.0.3: search lists cards and rows, each with the page it lives on)
  await search.fill("tavily");
  await expect(settings(page).locator('[data-settings-result="webSearch.search"]')).toContainText("Search, images and dictation");
  await search.fill("vps");
  await expect(settings(page).locator('[data-settings-result="companion.vps"]')).toContainText("Computer & browser");
  await search.fill("");
  expect(await noSideScroll(page)).toBe(true);
});

test("Settings > General > Appearance picks the sidebar density", async ({ page }, info) => {
  const dir = shotDir(info.outputPath("shots"));
  await start(page, 1440, 900, "dark", false);
  const frame = page.locator("[data-settings-frame]");
  const sidebar = await openSidebar(page);
  await sidebar.getByRole("button", { name: "App settings", exact: true }).click();
  await frame.getByRole("navigation").getByRole("button", { name: "General", exact: true }).click();
  // The composed General page keeps density with Appearance, including in Simple mode.
  await expect(frame.locator("#sidebar-density-heading")).toBeVisible();
  const density = frame.getByRole("radiogroup", { name: "Sidebar" });
  await expect(density.getByRole("radio", { name: "Names and last message" })).toHaveAttribute("aria-checked", "true");
  await density.getByRole("radio", { name: "Pictures only" }).click();
  await expect(sidebar).toHaveCSS("width", "72px");
  await density.getByRole("radio", { name: "Names", exact: true }).click();
  await expect(sidebar).toHaveCSS("width", "280px");
  await page.screenshot({ path: join(dir, "settings-appearance-1440x900.png") });
  await density.getByRole("radio", { name: "Names and last message" }).click();
  await expect(sidebar).toHaveCSS("width", "280px");
});

test("a narrow desktop window folds the sidebar to the rail, and one click opens it back out", async ({ page }, info) => {
  const dir = shotDir(info.outputPath("shots"));
  await start(page, 900, 600);
  const sidebar = page.getByRole("complementary", { name: "Bots and navigation" });
  await expect(sidebar).toHaveCSS("width", "72px");
  // the doors stay on the rail as icons, named and with their tooltip
  for (const [door] of DOORS) await expect(sidebarDoor(sidebar, door)).toBeVisible();
  await expect(sidebarDoor(sidebar, "routines")).toHaveAttribute("title", "Routines");
  await expect(sidebarDoor(sidebar, "routines")).toHaveAccessibleName("Routines");
  expect(await noSideScroll(page)).toBe(true);
  await page.screenshot({ path: join(dir, "sidebar-rail-900x600.png") });
  await sidebar.getByRole("button", { name: "Expand sidebar", exact: true }).click();
  await expect(sidebar).toHaveCSS("width", "280px");
  // and it stays open on the next launch
  await page.reload();
  await expect(page.getByRole("complementary", { name: "Bots and navigation" })).toHaveCSS("width", "280px");
  await expect(page.getByText("Iris", { exact: true }).first()).toBeAttached({ timeout: 30_000 });
  // Settings at the Electron minimum: the dialog fits, and the list (twelve pages in 1.0.3, so it now fits 600px) is
  // still its own scroller, so a shorter window scrolls it instead of clipping
  await sidebar.getByRole("button", { name: "App settings", exact: true }).click();
  expect(await scrollShape(page)).toMatchObject({ dialogClips: true, dialogFits: true, navOverflowY: "auto" });
  await page.screenshot({ path: join(dir, "settings-900x600.png") });
});

for (const skin of ["dark", "light"]) test(`phone: drawer, strip and Settings sheet at 390x844 (${skin})`, async ({ page }, info) => {
  const dir = shotDir(info.outputPath("shots"));
  await start(page, 390, 844, skin);
  const sidebar = await openSidebar(page);
  const box = (await sidebar.boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(Math.min(300, 390 * 0.86) + 1);
  // the four doors, side by side, all inside the drawer and at least 44px tall
  const doors = await sidebar.locator("[data-door]").evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ top: Math.round(r.top), left: r.left, right: r.right, height: r.height })));
  expect(doors).toHaveLength(4);
  expect(new Set(doors.map((d) => d.top)).size).toBe(1);
  for (const door of doors) { expect(door.left).toBeGreaterThanOrEqual(box.x); expect(door.right).toBeLessThanOrEqual(box.x + box.width + 1); expect(door.height).toBeGreaterThanOrEqual(44); }
  expect(await noSideScroll(page)).toBe(true);
  await page.screenshot({ path: join(dir, `sidebar-390x844-${skin}.png`) });
  await accountMenuTrigger(sidebar).click();
  const menu = page.getByRole("menu", { name: "Your menu" });
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: join(dir, `you-menu-390x844-${skin}.png`) });
  await menu.getByRole("menuitem", { name: /^Murage settings/ }).click();

  const dialog = settings(page);
  await expect(dialog).toBeVisible();
  const sheet = (await dialog.boundingBox())!;
  expect(sheet.width).toBe(390);
  const shape = await scrollShape(page);
  expect(shape).toMatchObject({ dialogClips: true, dialogFits: true, navOverflowX: "auto", pageOverflowY: "auto" });
  // the phone keeps Search and one page selector side by side (the locked mockup); the chips of the desktop list are hidden
  const nav = dialog.getByRole("navigation", { name: "Settings sections" });
  const select = nav.getByRole("combobox", { name: "Settings page", exact: true });
  await expect(select).toBeVisible();
  await expect(nav.getByRole("searchbox").or(nav.locator("#settings-search"))).toBeInViewport();
  await expect(nav.getByRole("button", { name: "Usage", exact: true })).toBeHidden();
  expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: join(dir, `settings-390x844-${skin}.png`) });
  await select.selectOption({ label: "Usage" });
  await expect(select).toHaveValue("usage");
  expect(await noSideScroll(page)).toBe(true);
  await page.screenshot({ path: join(dir, `settings-usage-390x844-${skin}.png`) });
  // A long name is shortened at a word boundary in the selector, so pick by value and read the full name from the option.
  await select.selectOption("webSearch");
  await expect(select).toHaveValue("webSearch");
  await expect(select.locator('option[value="webSearch"]')).toHaveAttribute("aria-label", "Search, images and dictation");
  await page.screenshot({ path: join(dir, `settings-images-390x844-${skin}.png`) });
  expect(await noSideScroll(page)).toBe(true);
});
