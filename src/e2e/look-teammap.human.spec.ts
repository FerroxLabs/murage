// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Team map in the one look (1.0.27), its first end-to-end spec: the shared rules at every width, in both skins and with
// long names, every row and button working, and nothing said before it is known.
import { LOOK_WIDTHS, checkLook } from "./look-rules";
import { BOTS, bot, heightFor, noCutWords, openPage, servePage, shot, type Answer } from "./look-small-harness";
import { expect, test, type Page } from "./page-error-guard";

let site: Awaited<ReturnType<typeof servePage>>;
test.beforeAll(async () => { site = await servePage("/src/e2e/look-small-fixture.tsx"); });
test.afterAll(async () => { await site?.close(); });

const main = (page: Page) => page.getByRole("main", { name: "Team map" });
const NONE = { collaborations: [], queued: [], running: [] };
const HANDOFFS = { collaborations: [{ groupId: "launch", botIds: ["wren", "juno"], lastAt: Date.now() - 60_000 }], queued: [{ sourceBotId: "sable", targetBotId: "moss", reason: "Send the two invoices" }], running: [{ sourceBotId: "sable", targetBotId: "orion", threadId: "t-orion" }] };
const map = (body: unknown = NONE): Answer => (url) => (url.pathname === "/api/team-map" ? { body } : url.pathname.startsWith("/api/memory") ? "never" : url.pathname === "/api/section-context" ? { body: { section: "Office", label: "Office", text: "", updatedAt: null, maxBytes: 24000 } } : undefined);
const open = async (page: Page, answer: Answer = map(), { width = 1440, more = "", bots = BOTS as unknown[] } = {}) => {
  await page.setViewportSize({ width, height: heightFor(width) });
  await openPage(page, `${site.origin}?page=team${more}`, answer, bots);
  await expect(main(page)).toBeVisible({ timeout: 40_000 });
};
const view = (page: Page) => page.evaluate(() => (window as unknown as { opened(): { view: string; selected: string } }).opened());

for (const [name, body] of [["quiet", NONE], ["busy", HANDOFFS]] as const) test(`${name}: the rules hold at every width, in both skins, with the sidebar open and closed`, async ({ page }) => {
  for (const side of ["", "&noside"]) {
    await open(page, map(body), { more: side });
    await expect(main(page).getByText("Live", { exact: true })).toBeVisible();
    for (const skin of ["dark", "light"]) for (const width of [320, ...LOOK_WIDTHS]) {
      await page.evaluate((value) => { document.documentElement.dataset.skin = value; }, skin);
      await page.setViewportSize({ width, height: heightFor(width) });
      await checkLook(page, main(page));
      await noCutWords(page, main(page));
      await main(page).locator("[data-box-body]").evaluate((el) => { el.scrollTop = 0; });
      await shot(page, `team-${name}-${skin}-${width}${side ? "-noside" : ""}`);
    }
  }
});

test("long German names, a leader, an individual and a shared bot: no words are cut from 320 px up", async ({ page }) => {
  const bots = [
    bot("chef", "Unternehmenskoordinatorin", "Verantwortlich für Geschäftsentwicklung", "", "orange", { chiefOfStaff: true, chiefScope: "workspace" }),
    bot("a", "Rechnungsprüfungsassistentin", "Lohnsteuerbescheinigungen", "Rechnungswesen und Buchhaltung", "pink", { chiefOfStaff: true, activity: "waiting-on-you" }),
    bot("b", "Öffentlichkeitsarbeit", "", "Rechnungswesen und Buchhaltung", "purple", { activity: "working", busy: true }),
    bot("c", "Datenschutzbeauftragter", "", "", "blue", { individual: true, activity: "no-signal" }),
  ];
  await open(page, map({ ...NONE, queued: [{ sourceBotId: "a", targetBotId: "b", reason: "Umsatzsteuervoranmeldung für das vierte Quartal vorbereiten" }] }), { bots, more: "&lang=de" });
  await expect(main(page).getByText("Queued", { exact: true })).toBeVisible();
  for (const width of [320, 360, ...LOOK_WIDTHS]) {
    await page.setViewportSize({ width, height: heightFor(width) });
    await checkLook(page, main(page));
    await noCutWords(page, main(page));
    await main(page).locator("[data-box-body]").evaluate((el) => { el.scrollTop = 0; });
    await shot(page, `team-long-${width}`);
  }
});

test("the teams fill the row and each card is as tall as its own bots", async ({ page }) => {
  await open(page, map(), { width: 2200, more: "&noside" });
  const box = async (name: string) => (await main(page).locator(".lk-card", { has: page.getByRole("heading", { name, exact: true }) }).boundingBox())!;
  const chief = (await main(page).locator(".lk-card").first().boundingBox())!;
  const [office, product] = [await box("Office"), await box("Product")];
  expect(Math.round(product.x + product.width), "the last team ends where the Chief's card ends").toBe(Math.round(chief.x + chief.width));
  expect(office.height).toBeLessThan(product.height);
});

test("everything answers: a bot, what waits, memory, team instructions, refresh", async ({ page }) => {
  let reads = 0;
  await open(page, (url) => { if (url.pathname === "/api/team-map") reads++; return map()(url); });
  await expect(main(page).getByText("3 waiting on you")).toBeVisible();
  await expect(main(page).getByText("None working")).toBeVisible();
  await expect(main(page).getByText("No hand-offs yet. Ask Sable to delegate a task and it shows here, live.")).toBeVisible();
  const before = reads;
  await main(page).getByRole("button", { name: "Refresh team map" }).click();
  await expect(main(page).getByRole("button", { name: "Refresh team map: Refreshed" })).toBeVisible();
  expect(reads).toBeGreaterThan(before);
  await main(page).getByRole("button", { name: "Edit Office team instructions" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Close team instructions" }).click();
  await main(page).getByRole("button", { name: "Manage memory" }).click();
  await expect(main(page).getByRole("button", { name: "Close memory" })).toHaveAttribute("aria-expanded", "true");
  await main(page).getByRole("button", { name: "Close memory" }).click();
  await main(page).getByRole("button", { name: "3 waiting on you" }).click();
  await expect.poll(async () => (await view(page)).view).toBe("needs-you");
  await main(page).getByRole("button", { name: "Wren" }).click();
  await expect.poll(async () => (await view(page)).selected).toBe("wren");
});

test("nothing is claimed before it is known: no Live, no numbers, no empty line while a read is out or failed", async ({ page }) => {
  await open(page, (url) => (url.pathname === "/api/team-map" || url.pathname === "/api/bots" ? "never" : undefined));
  await expect(main(page).getByText("Loading your team")).toBeAttached();
  for (const claim of ["Live", "None working", "No Chief of Staff yet."]) await expect(main(page).getByText(claim, { exact: true })).toHaveCount(0);
  await expect(main(page).getByText(/hand-offs yet/)).toHaveCount(0);
  await shot(page, "team-loading");

  let down = true;
  await open(page, (url) => (down && url.pathname === "/api/team-map" ? { status: 500, body: { error: "fixture machine words" } } : map()(url)));
  await expect(main(page).getByText("Could not read the team map.")).toBeVisible();
  await expect(main(page).getByText("Live", { exact: true })).toHaveCount(0);
  await expect(main(page).getByText(/hand-offs yet/)).toHaveCount(0);
  await expect(main(page).getByText("fixture machine words")).toBeHidden();
  await checkLook(page, main(page));
  await shot(page, "team-failed");
  // On a phone the Details line takes a finger, closed and open, and lies over no other control.
  const details = main(page).locator("summary", { hasText: "Details" });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: heightFor(width) });
    for (const state of ["closed", "open"]) {
      await checkLook(page, main(page));
      const own = (await details.boundingBox())!, retry = (await main(page).getByRole("button", { name: "Try again" }).boundingBox())!;
      expect(own.height, `${state} at ${width}`).toBeGreaterThanOrEqual(44);
      expect(retry.y, `Try again starts below Details, ${state} at ${width}`).toBeGreaterThanOrEqual(own.y + own.height - 0.5);
      await shot(page, `team-failed-${state}-${width}`);
      await details.click();
    }
  }
  down = false;
  await main(page).getByRole("button", { name: "Try again" }).click();
  await expect(main(page).getByText("Live", { exact: true })).toBeVisible();
  await expect(main(page).getByText("Could not read the team map.")).toHaveCount(0);
});

test("a workspace with no Chief says how to get one", async ({ page }) => {
  await open(page, map(), { bots: [BOTS[2]!] });
  await expect(main(page).getByText("No Chief of Staff yet.")).toBeVisible();
  await expect(main(page).getByText("No hand-offs yet. Ask a Chief of Staff to delegate a task and it shows here, live.")).toBeVisible();
  await checkLook(page, main(page));
  await shot(page, "team-nochief");
});
