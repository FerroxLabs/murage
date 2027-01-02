// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The quick panel that could not load, in the one look (1.0.27): the real tray page on a fake bridge. The message stands in
// the middle, both actions have equal weight, and the window it asks for has no empty room.
import { checkLook } from "./look-rules";
import { noCutWords, servePage, shot } from "./look-small-harness";
import { expect, test, type Page } from "./page-error-guard";

let site: Awaited<ReturnType<typeof servePage>>;
test.beforeAll(async () => { site = await servePage("/src/tray-panel/main.tsx"); });
test.afterAll(async () => { await site?.close(); });

const retry = (page: Page) => page.getByRole("button", { name: "Try again", exact: true });
async function open(page: Page, { skin = "dark" as "dark" | "light", lang = "en", height = 320 } = {}) {
  await page.setViewportSize({ width: 380, height });
  await page.emulateMedia({ colorScheme: skin });
  await page.addInitScript((locale) => {
    localStorage.setItem("murage-ui-language", locale); localStorage.setItem("help.seen.chat.level-chip", "1");
    const fixture = { down: true, opened: [] as string[], heights: [] as number[], reads: 0, hold: null as null | (() => void), slow: false };
    const items = { ok: true, rev: 1, items: [], running: [], receipts: [], chief: null, openToken: "app" };
    Object.assign(window, { fixture, attentionWindow: {
      items: async () => { fixture.reads++; if (fixture.slow) await new Promise<void>((done) => { fixture.hold = done; }); return { ...items, rev: fixture.reads, ...(fixture.down ? { problem: true } : {}) }; },
      open: async (token: string) => { fixture.opened.push(token); return { ok: true }; },
      fitHeight: async (value: number) => { fixture.heights.push(value); return { ok: true }; },
      onChange: () => () => undefined, act: async () => ({ ok: false }), sendToChief: async () => ({ ok: false }), pauseAutomations: async () => ({ ok: false }), sendToPinned: async () => ({ ok: false }),
    } });
  }, lang);
  await page.goto(site.origin);
  await expect(page.getByRole("alert")).toBeVisible({ timeout: 40_000 });
  // The panel takes no press for 400 ms after it appears (usePanelClickGuard.ts).
  await page.waitForTimeout(450);
}
const fixture = <T>(page: Page, read: string) => page.evaluate((path) => (window as unknown as { fixture: Record<string, unknown> }).fixture[path], read) as Promise<T>;

for (const skin of ["dark", "light"] as const) test(`the message stands in the middle with two buttons, ${skin}`, async ({ page }) => {
  await open(page, { skin });
  const main = page.getByRole("main");
  await expect(page.getByRole("alert")).toHaveText("The quick panel did not load");
  await expect(retry(page)).toHaveText("Try again");
  await expect(retry(page)).toHaveCount(1);
  await expect(main.getByRole("button")).toHaveCount(2);
  await expect(main.locator(".attention-primary")).toHaveCount(0);
  const openApp = main.getByRole("button", { name: "Open Murage", exact: true });
  await expect(openApp).toBeVisible();
  await expect(retry(page)).toHaveCSS("background-color", await openApp.evaluate(el => getComputedStyle(el).backgroundColor));
  await checkLook(page, main);
  await noCutWords(page, main);
  const alert = (await page.getByRole("alert").boundingBox())!;
  expect(Math.abs(alert.x + alert.width / 2 - 190), "centred across").toBeLessThan(2);
  const body = (await page.locator(".attention-panel-body").boundingBox())!;
  expect(Math.abs(body.y + body.height / 2 - 160), "centred down").toBeLessThan(2);
  const asked = (await fixture<number[]>(page, "heights")).at(-1)!;
  expect(asked, "the window is asked to be as tall as the message").toBe(Math.ceil(body.height));
  expect(asked).toBeLessThan(320);
  // It also stays whole at the height it asked for.
  await page.setViewportSize({ width: 380, height: asked });
  expect(await main.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
  await page.setViewportSize({ width: 380, height: 320 });
  await shot(page, `tray-${skin}`);
});

for (const lang of ["de", "ja"]) test(`no words are cut in ${lang}`, async ({ page }) => {
  await open(page, { lang });
  await expect(page.getByRole("alert")).not.toHaveText("The quick panel did not load");
  await checkLook(page, page.getByRole("main"));
  await noCutWords(page, page.getByRole("main"));
  await shot(page, `tray-${lang}`);
});

test("both buttons answer: Open Murage opens the app, Try again reads again and recovers", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Open Murage" }).click();
  await expect.poll(() => fixture<string[]>(page, "opened")).toEqual(["app"]);
  await expect(retry(page)).toBeEnabled();
  await page.evaluate(() => { const f = (window as unknown as { fixture: { slow: boolean; down: boolean } }).fixture; f.slow = true; f.down = false; });
  await retry(page).click();
  await expect(retry(page), "the press shows while it reads").toBeDisabled();
  await page.evaluate(() => (window as unknown as { fixture: { hold(): void } }).fixture.hold());
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
});
