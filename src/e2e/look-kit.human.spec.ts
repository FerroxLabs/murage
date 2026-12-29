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
import { LOOK_EDGES, LOOK_WIDTHS, checkLook, everyControlNamed, noCutWords, noSidewaysScroll, noUnderlinedActions, onePrimary, touchTargets } from "./look-rules";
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

test("a button whose own label is the longest word keeps its width while it works", async ({ page }) => {
  await open(page, 1440);
  const settle = (error?: string) => page.evaluate((e) => (window as unknown as { settle(e?: string): void }).settle(e), error);
  for (const label of ["Check again now", "Check every disk"]) {
    const button = page.locator(".lk-btn", { hasText: label });
    const at = (await button.boundingBox())!.width;
    const handle = (await button.elementHandle())!;
    await button.click();
    await expect.poll(() => handle.getAttribute("data-state")).toBe("working");
    expect((await handle.boundingBox())!.width, `${label}, working`).toBe(at);
    await settle();
    await expect.poll(() => handle.getAttribute("data-state")).toBe("done");
    expect((await handle.boundingBox())!.width, `${label}, done`).toBe(at);
    await expect.poll(() => handle.getAttribute("data-state"), { timeout: 3000 }).toBe(null);
  }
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
  await page.evaluate(() => document.querySelector(".lk-wrap:not([data-head] *)")!.insertAdjacentHTML("beforeend", '<div style="width:80px;overflow:clip"><button style="width:70px;white-space:nowrap">Benachrichtigungseinstellungen</button></div>'));
  await expect(noCutWords(main(page))).rejects.toThrow(/Benachrichtigungseinstellungen/);
});

/* ── The second set: menu, dialog, settings card and rows, ticks, tiles, faces, side rows (look-more-fixture.tsx) ── */

const LEVEL = { en: "Approvals for this chat", de: "Freigabestufe dieser Unterhaltung" };
const TITLE = { en: "General", de: "Allgemeine Einstellungen" };
type Lang = keyof typeof TITLE;
const more = (page: Page, lang: Lang = "en") => page.getByRole("main", { name: TITLE[lang] });
async function openMore(page: Page, width: number, search = "", lang: Lang = "en") {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${origin}/__look?page=more&lang=${lang}&${search}`);
  await expect(more(page, lang)).toBeVisible({ timeout: 30_000 });
}
const settle = (page: Page, error?: string) => page.evaluate((e) => (window as unknown as { settle(e?: string): void }).settle(e), error);
const opened = (page: Page) => page.evaluate(() => (window as unknown as { opened: string[] }).opened);

for (const width of [...LOOK_WIDTHS, ...LOOK_EDGES]) for (const lang of ["en", "de"] as const) {
  test(`the second set keeps the rules at ${width}px, ${lang}`, async ({ page }, info) => {
    const touch = width < 520;
    for (const skin of ["dark", "light"]) {
      await openMore(page, width, `skin=${skin}`, lang);
      const name = `more-${width}-${lang}-${skin}`;
      const shot = async (part: string) => { await page.screenshot({ path: info.outputPath(`${name}-${part}.png`) }); };
      await shot("top");
      await page.getByRole("list", { name: lang === "de" ? "Deine Einrichtung" : "Your setup" }).scrollIntoViewIfNeeded();
      await shot("tiles");
      const over = await page.locator(".lk-tilegrid .lk-row").evaluateAll((tiles) => tiles.flatMap((tile) => {
        const at = (query: string) => tile.querySelector(query)?.getBoundingClientRect();
        const icon = at(".lk-row-lead")!, words = at(".lk-row-main")!, arrow = at(".lk-row-trail > .lk-ico")!, extra = at(".lk-row-trail > :not(.lk-ico)");
        return icon.right <= words.left && words.right <= arrow.left && (!extra || extra.right <= arrow.left) ? [] : [tile.textContent];
      }));
      expect(over, "the icon and the arrow of a tile lie beside its words, never over them").toEqual([]);
      await page.locator("[data-side-list]").scrollIntoViewIfNeeded();
      await shot("side");
      await checkLook(page, more(page, lang));
      await noCutWords(more(page, lang));
      // the menu with two lines, then the dialog it opens
      await page.locator("[aria-haspopup=menu]").first().click();
      const menu = page.locator(".lk-menu");
      await shot("menu");
      const at = (await menu.boundingBox())!;
      expect(at.x >= 0 && at.x + at.width <= width && at.y + at.height <= 900, "the menu lies in the window").toBe(true);
      await noCutWords(menu);
      if (touch) await touchTargets(menu);
      await page.getByRole("menuitem", { name: lang === "de" ? "Freigabestufen miteinander vergleichen" : "Compare the levels" }).click();
      await shot("dialog-wide");
      const dialog = page.getByRole("dialog");
      for (const step of ["wide", "list"]) {
        if (step === "list") {
          await page.keyboard.press("Escape");
          await expect(dialog).toHaveCount(0);
          await page.locator("[aria-haspopup=menu]").nth(1).click();
          await page.getByRole("menuitem").nth(1).click();
          await shot("dialog-list");
        }
        const box = (await dialog.boundingBox())!;
        expect(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 900, "the dialog lies in the window").toBe(true);
        expect(Math.abs(box.x + box.width / 2 - width / 2), "and in its middle").toBeLessThan(1);
        expect(Math.abs(box.y + box.height / 2 - 450), "and in its middle").toBeLessThan(1);
        await onePrimary(dialog);
        await everyControlNamed(dialog);
        await noCutWords(dialog);
        await noSidewaysScroll(page, dialog);
        if (touch) await touchTargets(dialog);
      }
    }
  });
}

test("a switch shows the new value at once, and goes back with one line and Try again when the save fails", async ({ page }, info) => {
  await openMore(page, 1440);
  const control = page.getByRole("switch", { name: "Needs your attention" });
  const row = page.locator(".lk-formrow", { has: control });
  const height = (await row.boundingBox())!.height;
  await expect(control).toHaveAttribute("aria-checked", "true");
  await control.click();
  await expect(control).toHaveAttribute("aria-checked", "false");
  expect((await row.boundingBox())!.height, "nothing moves while it saves").toBe(height);
  await settle(page, "x");
  await expect(control).toHaveAttribute("aria-checked", "true");
  await expect(row.getByText("That did not work. The switch is back where it was.")).toBeVisible();
  await page.screenshot({ path: info.outputPath("more-switch-failed.png") });
  await expect(control).toHaveAccessibleDescription(/The switch is back/);
  expect((await row.boundingBox())!.height, "nor when it fails").toBe(height);
  await row.getByRole("button", { name: "Try again" }).press("Enter");
  await expect(control).toBeFocused();
  await expect(control).toHaveAttribute("aria-checked", "false");
  await settle(page);
  await expect(row.getByText("That did not work")).toHaveCount(0);
  await expect(control).toHaveAttribute("aria-checked", "false");
  await page.evaluate(() => document.querySelector(".lk-tilegrid")!.scrollIntoView());
  const tile = (await page.locator(".lk-tilegrid .lk-row").first().boundingBox())!;
  await page.mouse.click(tile.x + tile.width - 20, tile.y + tile.height / 2);
  await page.mouse.click(tile.x + 20, tile.y + tile.height / 2);
  expect(await opened(page), "a tile opens on its arrow and on its icon too").toEqual(["models", "models"]);
  // the words are a target too
  await row.getByText("Needs your attention").click();
  await expect(control).toHaveAttribute("aria-checked", "true");
});

test("a select that saves at once goes back the same way", async ({ page }) => {
  await openMore(page, 390);
  const font = page.getByRole("combobox", { name: "Interface font" });
  await font.selectOption("system");
  await expect(font).toHaveValue("system");
  await settle(page, "x");
  await expect(font).toHaveValue("inter");
  await expect(page.locator(".lk-formrow", { has: font }).getByRole("button", { name: "Try again" })).toBeVisible();
});

test("the menu works by keyboard, says what is off, and gives the focus back", async ({ page }) => {
  await openMore(page, 1440);
  const button = page.getByRole("button", { name: "Ask first" });
  await button.focus();
  await page.keyboard.press("ArrowDown");
  const row = (name: string) => page.getByRole("menuitemradio", { name, exact: true });
  await expect(page.getByRole("menu", { name: LEVEL.en })).toBeVisible();
  await expect(row("Ask first")).toBeFocused();
  await expect(row("Auto")).toHaveAccessibleDescription("Asks before risky commands, new contacts, deleting, paying.");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(row("No limits")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu"), "a choice that is off does nothing").toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(button).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Auto" })).toBeFocused();
  // a click on the words above the rows leaves the keyboard in the menu
  await page.getByRole("button", { name: "Auto" }).click();
  await page.locator(".lk-menu-head > b").click();
  await page.keyboard.press("ArrowDown");
  await expect(row("Ask first")).toBeFocused();
  await page.locator(".lk-menu-head > b").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Auto" })).toBeFocused();
  // a second press on the button closes, and so does a press beside it
  for (const spot of ["button", "beside"]) {
    await page.getByRole("button", { name: "Auto" }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    if (spot === "button") await page.getByRole("button", { name: "Auto" }).click(); else await page.mouse.click(5, 895);
    await expect(page.getByRole("menu")).toHaveCount(0);
  }
});

test("a dialog starts on the chosen row, keeps the keyboard, and gives it back", async ({ page }) => {
  await openMore(page, 1440);
  await page.setViewportSize({ width: 1440, height: 600 });
  const opener = page.getByRole("button", { name: "More", exact: true });
  await opener.click();
  await page.getByRole("menuitem", { name: "Choose a bot" }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Choose a bot" });
  await expect(dialog).toHaveAccessibleDescription("It gets the conversation and everything in it.");
  await expect(dialog.getByRole("radio", { name: "Moss" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("radio", { name: "Orion" })).toBeChecked();
  const parts = await dialog.evaluate((el) => ({ body: el.querySelector("[data-box-body]")!.scrollHeight > el.querySelector("[data-box-body]")!.clientHeight, foot: el.querySelector("[data-box-foot]")!.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom }));
  expect(parts, "the list scrolls and the buttons stay").toEqual({ body: true, foot: true });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Move it" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  expect(await opened(page)).toEqual(["Orion"]);
  await expect(opener).toBeFocused();
});

for (const width of [390, 1440]) test(`in a window 450 px high the dialog and the menu still work at ${width}px`, async ({ page }, info) => {
  await openMore(page, width, "", "de");
  await page.setViewportSize({ width, height: 450 });
  await page.locator("[aria-haspopup=menu]").nth(1).click();
  const menu = (await page.locator(".lk-menu").boundingBox())!;
  expect(menu.y >= 0 && menu.y + menu.height <= 450, "the menu lies in the window").toBe(true);
  await page.getByRole("menuitem").nth(1).click();
  const dialog = page.getByRole("dialog");
  await page.screenshot({ path: info.outputPath(`short-${width}.png`) });
  const at = await dialog.evaluate((el) => {
    const box = (part: string) => el.querySelector(part)!.getBoundingClientRect();
    const all = el.getBoundingClientRect(), body = box("[data-box-body]"), foot = box("[data-box-foot]");
    return { inside: all.top >= 0 && all.bottom <= innerHeight && foot.bottom <= all.bottom + 1, list: body.height };
  });
  expect(at.inside, "the dialog and its buttons lie in the window").toBe(true);
  expect(at.list, "at least two rows of the list show").toBeGreaterThanOrEqual(88);
  await page.keyboard.press("End");
  await expect(dialog.getByRole("radio").last()).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("inside a dialog a menu is not cut off, Escape closes one at a time, and a tooltip lies at its button", async ({ page }) => {
  await openMore(page, 1440);
  await page.getByRole("button", { name: "Compare the levels" }).click();
  const dialog = page.getByRole("dialog");
  const close = dialog.getByRole("button", { name: "Close" });
  await close.hover();
  const [b, t] = [(await close.boundingBox())!, (await page.getByRole("tooltip").boundingBox())!];
  expect(Math.abs(b.x + b.width / 2 - (t.x + t.width / 2))).toBeLessThan(60);
  expect(Math.abs(b.y - (t.y + t.height))).toBeLessThan(12);
  await dialog.getByRole("button", { name: "More" }).click();
  const last = page.getByRole("menuitem", { name: "Inspector" });
  const [edge, row] = [(await dialog.boundingBox())!, (await last.boundingBox())!];
  expect(row.y + row.height, "it reaches past the dialog").toBeGreaterThan(edge.y + edge.height);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "More" }).click();
  await page.locator(".lk-menu-head > b").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu"), "Escape after a click on the title closes the menu").toHaveCount(0);
  await expect(dialog, "and not the dialog under it").toBeVisible();
  await dialog.getByRole("button", { name: "More" }).click();
  await last.click();
  expect(await opened(page)).toEqual(["inspector inside"]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a side row opens on its whole width, and its own buttons are reached by mouse and by keyboard", async ({ page }) => {
  await openMore(page, 1440);
  const row = page.locator(".lk-side", { hasText: "Good morning" });
  await row.scrollIntoViewIfNeeded();
  const own = row.getByRole("button", { name: "More: Sable" });
  await expect(own).toHaveCSS("opacity", "1");
  expect(await own.locator("..").evaluate((el) => getComputedStyle(el).opacity), "hidden at rest").toBe("0");
  await row.hover();
  expect(await own.locator("..").evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  await own.click();
  const size = (await row.boundingBox())!;
  await page.mouse.click(size.x + 3, size.y + size.height / 2);
  expect(await opened(page)).toEqual(["more Sable", "Sable"]);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("button", { name: "Orion, Needs you" })).toBeVisible();
  await page.getByRole("button", { name: "Sable", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(own).toBeFocused();
});

test("with less motion the switch and the working mark do not move", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openMore(page, 1440);
  const seconds = await page.getByRole("switch").first().evaluate((el) => parseFloat(getComputedStyle(el, "::after").transitionDuration));
  expect(seconds).toBeLessThan(0.01);
  expect(await page.locator(".lk-side-trail .animate-spin").evaluate((el) => getComputedStyle(el).animationName)).not.toBe("spin");
});

test("a finger reaches every target of the second set on a wide touch screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await openMore(page, 1024, "", "de");
    await checkLook(page, more(page, "de"));
    await noCutWords(more(page, "de"));
    await page.locator("[aria-haspopup=menu]").first().click();
    await touchTargets(page.locator(".lk-menu"));
    await page.getByRole("menuitem").click();
    await touchTargets(page.getByRole("dialog"));
  } finally { await context.close(); }
});
