// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// All chats in the one look (1.0.27): the shared rules at every width, in both skins and with long names, previews
// without markdown marks, true empty and failed states, and 10,000 chats a page at a time.
import { LOOK_WIDTHS, checkLook, touchTargets } from "./look-rules";
import { BOTS, bot, heightFor, noCutWords, openPage, servePage, shot, type Answer } from "./look-small-harness";
import { expect, test, type Page } from "./page-error-guard";

let site: Awaited<ReturnType<typeof servePage>>;
test.beforeAll(async () => { site = await servePage("/src/e2e/look-small-fixture.tsx"); });
test.afterAll(async () => { await site?.close(); });

const main = (page: Page) => page.getByRole("main", { name: /^(All chats|Chats with)/ });
const rows = (page: Page) => page.locator("[data-chat-row]");
const HOUR = 3_600_000, GEN = { epoch: "look", rev: 0 };
const noon = () => new Date().setHours(12, 56, 0, 0);
interface Chat { threadId: string; title: string; createdAt: number; lastActivityAt: number; [key: string]: unknown }
const chat = (threadId: string, botId: string | undefined, title: string, at: number, snippet: string, extra: object = {}): Chat => ({ threadId, botId, title, createdAt: at, lastActivityAt: at, snippet, lastRole: "bot", ...extra });
const place = (id: string, name: string, kind: string) => ({ groupId: id, place: { kind, groupId: id, name } });
/** The design's thirteen chats, with the marks a bot really writes. */
const CHATS = (at = noon()) => [
  chat("c1", "juno", "Install the image tool", at, "Install the image tool right away, please.", { lastRole: "user" }),
  chat("c2", "moss", "Build the monthly report", at, "Build the monthly report right away, please.", { lastRole: "user", unread: true }),
  chat("c3", "orion", "Deploy the launch site", at, "Deploy the launch site right away, please.", { lastRole: "user" }),
  chat("c4", undefined, "New task", at - 60_000, "This project now uses the new layout. Your old board is listed under Threads and your files are in one folder.", place("relaunch", "Website relaunch", "project")),
  chat("c5", undefined, "New task", at - 2 * HOUR, "Yes. My suggestion: *\"Your team, ready in a minute.\"*", { ...place("launch", "Launch room", "channel"), lastFrom: "Wren" }),
  chat("c6", "sable", "New task", at - 3 * HOUR, "Good morning, Alex. **Three things matter today.** 1. The launch site goes live at 15:00. Orion is on it. 2. Moss needs your yes on **two inv"),
  chat("c7", "wren", "New task", at - 24 * HOUR, "Here is a first draft. **Subject: A faster start, and a few summer notes** Hi there, This month we made sign-up twice as fast."),
  ...["Payment form:orion", "Welcome email:wren", "Competitor prices:juno", "Fix the footer links:orion", "Survey results:juno", "Move to the new host:orion"].map((pair, i) => chat(`c${8 + i}`, pair.split(":")[1], pair.split(":")[0]!, at - 24 * HOUR - i * 60_000, "On it. I will write down what I find here.")),
];
/** GET /api/chats over a list, 50 a page as the server does; the cursor is the next row's number. */
const serve = (chats: Chat[], more: Answer = () => undefined): Answer => (url) => more(url) ?? (url.pathname !== "/api/chats" ? undefined : (() => {
  const archived = url.searchParams.get("archived") === "1", from = Number(url.searchParams.get("before") ?? 0), limit = Number(url.searchParams.get("limit"));
  const all = archived ? [] : chats;
  return { body: { gen: GEN, chats: all.slice(from, from + limit), next: from + limit < all.length ? String(from + limit) : null, total: all.length } };
})());
const open = async (page: Page, answer: Answer, { width = 1440, skin = "dark", more = "", bots = BOTS as unknown[] } = {}) => {
  await page.setViewportSize({ width, height: heightFor(width) });
  await openPage(page, `${site.origin}?page=chats&skin=${skin}${more}`, answer, bots);
  await expect(main(page)).toBeVisible({ timeout: 40_000 });
};

test("the rules hold at every width, in both skins, with the sidebar open and closed", async ({ page }) => {
  for (const side of ["", "&noside"]) {
    await open(page, serve(CHATS()), { more: side });
    await expect(rows(page)).toHaveCount(13);
    for (const skin of ["dark", "light"]) for (const width of [320, ...LOOK_WIDTHS]) {
      await page.evaluate((value) => { document.documentElement.dataset.skin = value; }, skin);
      await page.setViewportSize({ width, height: heightFor(width) });
      await checkLook(page, main(page));
      expect(await main(page).locator("h1").evaluate((el) => el.scrollWidth - el.clientWidth), `the page's name is whole at ${width}px`).toBeLessThanOrEqual(0);
      await noCutWords(page, main(page));
      await main(page).locator("[data-box-body]").evaluate((el) => { el.scrollTop = 0; });
      await shot(page, `chats-${skin}-${width}${side ? "-noside" : ""}`);
    }
  }
});

test("the project or channel of a chat is named at every width", async ({ page }) => {
  const at = noon();
  await open(page, serve([
    chat("p1", "orion", "Fix the footer links", at, "Done.", place("relaunch", "Website relaunch", "project")),
    chat("p2", "wren", "Welcome email", at - HOUR, "Done.", place("launch", "Launch room", "channel")),
  ]));
  for (const width of [320, ...LOOK_WIDTHS]) {
    await page.setViewportSize({ width, height: heightFor(width) });
    for (const name of ["Website relaunch", "Launch room"]) await expect(rows(page).getByText(name, { exact: true }), `${name} at ${width}px`).toBeVisible();
  }
});

test("long German names: nothing is cut or pushed out, from 320 px up", async ({ page }) => {
  const bots = [bot("lang", "Rechnungsprüfungsassistentin Buchhaltung", "Verantwortlich für Lohnsteuerbescheinigungen", "", "pink"), ...BOTS];
  const at = noon(), long = "Umsatzsteuervoranmeldung für das vierte Quartal vorbereiten und abschicken";
  const chats = [
    chat("l1", "lang", long, at, "Die Donaudampfschifffahrtsgesellschaft hat die Rechnungszusammenstellung noch nicht zurückgeschickt.", { unread: true, pinned: true, archived: true, place: { kind: "project", groupId: "relaunch", name: "Datenschutzgrundverordnungsprojekt" } }),
    ...Array.from({ length: 60 }, (_, i) => chat(`l${i + 2}`, i % 2 ? "lang" : "juno", long, at - i * HOUR, "x")),
  ];
  for (const list of [chats.slice(0, 5), chats]) {
    await open(page, serve(list), { bots, more: "&lang=de" });
    await expect(rows(page).first()).toBeVisible();
    for (const more of await page.locator("[data-chats-more]").all()) await more.click();
    for (const width of [320, 360, ...LOOK_WIDTHS]) {
      await page.setViewportSize({ width, height: heightFor(width) });
      await checkLook(page, main(page));
      await noCutWords(page, main(page));
      await main(page).locator("[data-box-body]").evaluate((el) => { el.scrollTop = 0; });
      await shot(page, `chats-long${list.length}-${width}`);
    }
  }
});

test("previews are plain words, also where the server cut a bold run in half", async ({ page }) => {
  await open(page, serve(CHATS()));
  await expect(rows(page)).toHaveCount(13);
  const previews = await main(page).locator(".lk-row-meta").allInnerTexts();
  expect(previews).toHaveLength(13);
  expect(previews.filter((text) => /\*|`|__/.test(text))).toEqual([]);
  expect(previews[5]).toBe("Good morning, Alex. Three things matter today. 1. The launch site goes live at 15:00. Orion is on it. 2. Moss needs your yes on two inv");
  expect(previews[4]).toBe('Wren: Yes. My suggestion: "Your team, ready in a minute."');
});

test("the bottom of a filter still answers above a sticky section at 320 px", async ({ page }) => {
  const at = noon();
  await open(page, serve(Array.from({ length: 60 }, (_, i) =>
    chat(String(i), BOTS[i % BOTS.length]!.id, "Chat", at - i * HOUR, "Hello"))), { width: 320 });
  await expect(main(page).locator("[data-chats-section]").first()).toBeVisible();
  await main(page).locator("[data-chats-more]").first().click();
  await main(page).locator("[data-box-body]").evaluate(el => { el.scrollTop = 32; });
  await touchTargets(main(page).getByRole("group", { name: "Show only" }));
  const unread = main(page).getByRole("button", { name: "Unread", exact: true });
  const box = (await unread.boundingBox())!;
  // The 36 px pill has a 44 px touch target.
  await page.mouse.click(box.x + box.width / 2, box.y + box.height + 3);
  expect(await unread.getAttribute("aria-pressed")).toBe("true");
});

test("the whole row opens its chat, and a filter answers at once", async ({ page }) => {
  const asked: string[] = [];
  await open(page, serve(CHATS(), (url) => { if (url.pathname === "/api/chats") asked.push(url.search); return undefined; }));
  const unread = main(page).getByRole("button", { name: "Unread", exact: true });
  await unread.click();
  await expect(unread).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => asked.at(-1)).toContain("unread=1");
  await main(page).getByRole("button", { name: "Clear filters" }).click();
  await expect(unread).toHaveAttribute("aria-pressed", "false");
  await main(page).getByRole("combobox", { name: "Bot", exact: true }).selectOption("juno");
  await expect(main(page)).toHaveAccessibleName("Chats with Juno");
  const row = main(page).locator(".lk-item", { hasText: "Install the image tool" }), box = (await row.boundingBox())!;
  await page.mouse.click(box.x + box.width - 20, box.y + box.height / 2);
  await expect.poll(() => page.evaluate(() => (window as unknown as { opened(): { selected: string } }).opened().selected)).toBe("juno");
});

test("nothing is claimed before it is known: loading, a failed read, an empty workspace, no match", async ({ page }) => {
  await open(page, (url) => (url.pathname === "/api/chats" ? "never" : undefined));
  await expect(main(page).getByRole("status").getByText("Loading your chats…")).toBeAttached();
  await expect(main(page).locator(".lk-count")).toHaveCount(0);
  await expect(main(page).getByText("No chats yet")).toHaveCount(0);
  await shot(page, "chats-loading");

  let down = true, asks = 0;
  await open(page, serve(CHATS(), (url) => { if (url.pathname !== "/api/chats") return undefined; asks++; return down ? { status: 500, body: { error: "fixture" } } : undefined; }));
  await expect(main(page).getByText("Could not load your chats.")).toBeVisible({ timeout: 20_000 });
  await expect(main(page).locator(".lk-count")).toHaveCount(0);
  await expect(main(page).getByText("No chats yet")).toHaveCount(0);
  await shot(page, "chats-failed");
  const before = asks;
  await main(page).getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => asks).toBeGreaterThan(before);
  // The page also asks again by itself, so the button may be gone before a second press.
  down = false;
  await expect(async () => {
    if (await rows(page).count() !== 13) await main(page).getByRole("button", { name: "Try again" }).click({ timeout: 500 });
    await expect(rows(page)).toHaveCount(13, { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });

  await open(page, serve([]));
  await expect(main(page).getByRole("heading", { name: "No chats yet" })).toBeVisible();
  await checkLook(page, main(page));
  await shot(page, "chats-empty");
  await main(page).getByRole("button", { name: "Pinned" }).click();
  await expect(main(page).getByText("No chats match these filters.")).toBeVisible();
});

test("a search that could not run offers Try again, and one that worked marks clean words", async ({ page }) => {
  let down = true;
  await open(page, serve(CHATS(), (url) => url.pathname !== "/api/search" ? undefined : down ? { status: 500, body: { error: "fixture" } }
    : { body: { gen: GEN, hits: [{ threadId: "c1", messageId: "m", botId: "juno", name: "Juno", task: "Install the image tool", at: noon(), role: "bot", kind: "text", snippet: "The **lease renewal** is done", matchStart: 6, matchLength: 5, hits: 3, countComplete: true }] } }));
  await main(page).getByRole("textbox", { name: "Search all chats" }).fill("lease");
  await expect(main(page).getByText("Could not search messages.")).toBeVisible({ timeout: 20_000 });
  down = false;
  await main(page).getByRole("button", { name: "Try again" }).click();
  await expect(main(page).locator("mark")).toHaveText("lease");
  await expect(main(page).locator(".lk-row-meta", { has: page.locator("mark") })).toHaveText("The lease renewal is done · 3 matches");
  await checkLook(page, main(page));
  await shot(page, "chats-search");
});

for (const width of [1440, 390]) test(`10,000 chats at ${width}px: every page is one press away and the page never grows`, async ({ page }) => {
  const at = noon(), all = Array.from({ length: 10_000 }, (_, i) => chat(`n${i}`, BOTS[i % 5]!.id, `Chat ${i}`, at - i * HOUR, `Note ${i}`));
  await open(page, serve(all), { width });
  await expect(main(page).locator(".lk-count").first()).toHaveText("10000");
  await expect(main(page).locator("[data-chats-section]")).toHaveCount(1);
  await expect(main(page).locator("[data-chats-owner]")).toHaveCount(5);
  await checkLook(page, main(page));
  await main(page).locator("[data-box-body]").evaluate((el) => { el.scrollTop = 0; });
  await shot(page, `chats-10000-${width}`);
  for (let index = 1; index <= 4; index++) {
    const older = main(page).getByRole("button", { name: /^Show older chats/ });
    await older.scrollIntoViewIfNeeded();
    await older.click();
    await expect(rows(page).first()).toHaveAttribute("data-chat-row", `n${index * 50}`);
    await expect(rows(page)).toHaveCount(50);
    expect(await main(page).locator("[data-box-body]").evaluate((el) => el.scrollTop), "a new page starts at its top").toBe(0);
  }
  await expect(main(page).getByRole("button", { name: "Show older chats (250 of 10000 shown)" })).toBeVisible();
  await main(page).getByRole("button", { name: "Show newer chats" }).click();
  await expect(rows(page).first()).toHaveAttribute("data-chat-row", "n150");
  await shot(page, `chats-10000-page4-${width}`);
});
