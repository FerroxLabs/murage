// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ONE LOOK, N1: the Needs you page (design-1027-look, pair 3). The real app with its real sidebar and bots over a real
// verification server; only the waiting list is this file's own (page.route), so every state is exact. Pictures land in
// LOOK_NEEDS_SHOTS when set.
import { test, expect, type Locator, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOOK_WIDTHS, noSidewaysScroll, noUnderlinedActions, onePrimary, answersApart, touchTargets } from "./look-rules.ts";

let fixture: { info: { url: string; dataDir: string }; close(): Promise<void> }, vite: ViteDevServer, origin: string;
const bots = new Map<string, string>();

test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  fixture = await launchVerificationServer(process.env);
  const root = fileURLToPath(new URL("../../", import.meta.url));
  vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "look-needs-vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  for (const name of ["Orion", "Moss", "Juno"]) {
    const made = await fetch(fixture.info.url + "/api/bots", { method: "POST", headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify({ name }) });
    bots.set(name, (await made.json() as { bot: { id: string } }).bot.id);
  }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

interface Ask { signIn?: boolean; risk?: "delete"; command?: string; id: string; bot: string; wants?: string; question?: { text: string; options: string[] }; minutes: number }
const NORMAL: Ask[] = [
  { id: "a", bot: "Orion", wants: "Deploy the launch site", minutes: 9 },
  { id: "b", bot: "Moss", wants: "Build the monthly report", minutes: 8 },
  { id: "c", bot: "Juno", wants: "Install the image tool", minutes: 7 },
];
const LONG = "Rechnungsprüfungszusammenfassung für die Buchhaltungsabteilung erstellen und danach den gemeinsamen Ordner aufräumen";
const BUSY: Ask[] = [...NORMAL,
  { id: "q", bot: "Moss", question: { text: "Which list should get the summer email?", options: ["Only customers who ordered this year", "Everybody on the list"] }, minutes: 6 },
  { id: "l", bot: "Juno", wants: LONG, minutes: 5 },
  ...Array.from({ length: 9 }, (_, at): Ask => ({ id: `m${at}`, bot: "Orion", wants: `Update page ${at + 1} of the handbook`, minutes: 4 })),
];

interface World { asks: Ask[]; read: "answers" | "waits" | "fails"; answered: Array<Record<string, unknown>>; hold?: Promise<void>;
  /** Approve all: who asks, and what the server answers */
  surface: { app: "desktop" | "phone"; cautionDismissed: boolean }; preview: "answers" | "fails" | "moved"; apply?: Promise<void>; expired?: boolean;
  /** what the list itself, and the requests in it, wait for */
  list?: Promise<void>; cards?: Promise<void> }

async function open(page: Page, width: number, given: Partial<World> = {}, look: { skin?: "dark" | "light"; language?: string } = {}) {
  const world: World = { asks: [...NORMAL], read: "answers", answered: [], surface: { app: "desktop", cautionDismissed: false }, preview: "answers", ...given };
  const t0 = Date.now();
  await page.route(/\/api\/inbox\?/, async route => {
    await world.list;
    if (world.read === "waits") return;
    if (world.read === "fails") return route.fulfill({ status: 500, json: { error: "The list could not be read." } });
    const view = new URL(route.request().url()).searchParams.get("view");
    const items = world.asks.map(ask => ({ id: `item-${ask.id}`, version: "1", kind: ask.signIn ? "connection" : "request", segment: ask.signIn ? "connection" : ask.question ? "question" : "approval", status: "pending", decision: true, toRead: false, title: ask.signIn ? "Sign in to Mail" : ask.question ? "Question needs an answer" : "Approval requested",
      summary: "", sourceLabel: `${ask.bot} · Chat`, botId: bots.get(ask.bot), at: t0 - ask.minutes * 60_000, read: true, snoozedUntil: null, duplicates: 1, ...(ask.signIn || ask.question ? {} : { bulk: ask.risk ?? "ok", toolKind: "command" }), link: { threadId: `thread-${ask.id}`, messageId: `msg-${ask.id}` } }));
    const approvals = items.filter(item => item.segment === "approval"), questions = items.filter(item => item.segment === "question");
    const shown = view === "approvals" ? approvals : view === "questions" ? questions : view === "decisions" || view === "all" ? items : [];
    return route.fulfill({ json: { items: shown, total: shown.length, unread: 0, toRead: 0, decisions: items.length, approvals: approvals.length, questions: questions.length, connections: items.filter(item => item.segment === "connection").length, page: 0, pageSize: 25 } });
  });
  await page.route(/\/api\/inbox\/approve-all\/surface/, route => route.fulfill({ json: { show: true, ...world.surface } }));
  await page.route(/\/api\/inbox\/approve-all\/preview/, route => {
    if (world.preview === "fails") return route.fulfill({ status: 500, json: { error: "The approvals could not be read." } });
    const ready = world.asks.filter(ask => !ask.question && !ask.risk && !ask.signIn).slice(world.preview === "moved" ? 1 : 0);
    return route.fulfill({ json: { batchId: "batch-1", more: 0, excluded: [], eligible: ready.map(ask => ({ threadId: `thread-${ask.id}`, requestId: `req-${ask.id}`, messageId: `msg-${ask.id}`, wants: ask.wants, botId: bots.get(ask.bot), kindLine: "command", digest: `digest-${ask.id}`, card: { tool: "Bash", subtitle: "make it so" } })) } });
  });
  await page.route(/\/api\/inbox\/approve-all\/apply/, async route => {
    const { requestIds } = route.request().postDataJSON() as { requestIds: string[] };
    await world.apply;
    if (world.expired) return route.fulfill({ status: 409, json: { error: "This list is out of date.", code: "batch_unknown" } });
    return route.fulfill({ json: { approved: requestIds.length, results: requestIds.map(id => ({ threadId: id.replace("req-", "thread-"), requestId: id, result: "approved" })) } });
  });
  await page.route(/\/api\/threads\/thread-[^/]+\/messages/, async route => {
    await world.cards;
    const ask = world.asks.find(entry => route.request().url().includes(`/thread-${entry.id}/`));
    const card = ask && { requestId: `req-${ask.id}`, ...(ask.question
      ? { title: "Question needs an answer", subtitle: ask.question.text, options: ask.question.options, questions: [{ id: "q1", question: ask.question.text, options: ask.question.options.map(label => ({ label })), multiSelect: false, allowOther: true }] }
      : { title: "Approval needed", subtitle: ask.command ?? (ask.risk ? "Remove archived drafts" : "make it so"), options: ["Allow", "Deny"], tool: "Bash", lowRisk: true, wants: ask.wants, cardClass: { reason: "no-grant", unattended: false, origin: "owner" } }) };
    return route.fulfill({ json: { messages: card ? [{ id: `msg-${ask!.id}`, role: "bot", kind: "options", at: t0, card }] : [] } });
  });
  await page.route(/\/api\/threads\/thread-[^/]+\/respond/, async route => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    world.answered.push(body);
    await world.hold;
    world.asks = world.asks.filter(ask => `req-${ask.id}` !== body.requestId && !route.request().url().includes(`/thread-${ask.id}/`));
    return route.fulfill({ json: { ok: true } });
  });
  // the saved language is the server's word and wins over the device's memory of it
  if (look.language) await page.route(/\/api\/config$/, async route => {
    if (route.request().method() !== "GET") return route.fallback();
    const answer = await route.fetch();
    return route.fulfill({ response: answer, json: { ...await answer.json() as object, language: look.language } });
  });
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(({ skin, language }) => {
    Object.defineProperty(navigator, "onLine", { get: () => true });
    for (const [key, value] of Object.entries({ "murage-email-gate": "skipped", "help.seen.chat.level-chip": "1", "murage-flux-invite-dismissed": "1", "murage-skin": skin, "murage-ui-language": language })) localStorage.setItem(key, value);
  }, { skin: look.skin ?? "dark", language: look.language ?? "en" });
  await page.goto(origin);
  await expect(page.locator("aside").first()).toBeAttached({ timeout: 60_000 });
  // Bots exist already, so there is no welcome in the way. A phone keeps the sidebar in a drawer.
  if (width < 768) await page.getByRole("button", { name: "Open bot list" }).click();
  await page.locator('aside [data-door="needs-you"]').first().click();
  const main = page.getByRole("main").filter({ has: page.locator("#inbox-title") });
  await expect(main).toBeVisible({ timeout: 30_000 });
  return { main, world };
}

/** look-rules.ts checkLook, rule by rule: its name check reads a spoken name that holds a colon ("Open Health: all good") as none. */
async function checkLook(page: Page, main: Locator) {
  await noSidewaysScroll(page, main);
  await onePrimary(main);
  await noUnderlinedActions(main);
  for (const control of await main.locator("button:visible, a[href]:visible, input:visible, select:visible").all()) await expect(control).toHaveAccessibleName(/\S/);
  if ((await main.boundingBox())!.width < 520) await touchTargets(main);
}

const rows = (main: Locator) => main.locator("li[data-needs-row]");
const shot = async (page: Page, name: string) => {
  const dir = process.env.LOOK_NEEDS_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(0, 0);
  // the checks scroll what they measure: the picture is the page as it opens
  await page.evaluate(() => { for (const el of document.querySelectorAll("[data-box-body], .lk-chips")) el.scrollTo(0, 0); });
  // a change of skin fades: wait for its end, not for the skeleton, which never ends
  await page.evaluate(() => Promise.all(document.getAnimations().filter(one => one instanceof CSSTransition).map(one => one.finished.catch(() => undefined))));
  await page.screenshot({ path: join(dir, `${name}.png`) });
  if (/^needs-(urgency|bybot)-/.test(name)) {
    const size = page.viewportSize()!;
    const extra = await page.locator("main [data-box-body]").first().evaluate(el => el.scrollHeight - el.clientHeight);
    if (extra > 0) {
      await page.setViewportSize({ width: size.width, height: size.height + extra });
      await page.screenshot({ path: join(dir, `${name}-list.png`) });
      await page.setViewportSize(size);
    }
  }
};

/** Nothing the person reads ends early: no cut words in the page, and nothing lies outside the card that clips it. */
async function noCutText(main: Locator) {
  const cut = await main.evaluate(el => [...el.querySelectorAll<HTMLElement>("*")].flatMap(node => {
    if (!node.getClientRects().length || node.closest(".sr-only, [role=tooltip], .lk-btn-size, svg, select, .lk-chips")) return [];
    const words = (node.textContent ?? "").trim().slice(0, 50);
    if (!words) return [];
    const style = getComputedStyle(node), out: string[] = [];
    if (style.overflowX !== "visible" && style.overflowX !== "auto" && node.scrollWidth > node.clientWidth + 1) out.push(`cut: ${words} (${node.scrollWidth} in ${node.clientWidth})`);
    const card = node.closest(".lk-card")?.getBoundingClientRect(), box = node.getBoundingClientRect();
    if (card && (box.right > card.right + 1 || box.left < card.left - 1)) out.push(`outside its card: ${words}`);
    return out;
  }));
  expect(cut, "no words are cut").toEqual([]);
}

for (const width of [320, ...LOOK_WIDTHS]) {
  test(`three approvals at ${width}px: one primary, one filter bar, one card, in both skins`, async ({ page }) => {
    const { main } = await open(page, width);
    await expect(rows(main)).toHaveCount(3);
    await expect(rows(main).getByRole("button", { name: "Approve", exact: true })).toHaveCount(3);
    await expect(main.getByText("Nothing here moves until you say.", { exact: true })).toBeVisible();
    await expect(main.getByRole("heading", { name: "Waiting for you" })).toBeVisible();
    await expect(main.locator('[data-approve-all]')).toHaveText(/Approve all 3/);
    await expect(rows(main).first().locator('.lk-btn[data-kind="primary"]')).toHaveAccessibleName("Approve");
    // a list with something in it shows its number, the others none
    await expect(main.getByRole("navigation", { name: "Inbox views" }).locator(".lk-count")).toHaveText(["3", "3"]);
    // everything that was on the page is still there
    await expect(main.getByRole("navigation", { name: "Inbox views" }).getByRole("button")).toHaveText([/Needs you/, /Approvals/, "Decisions", "Connections", "Routines", "Results", "All"]);
    for (const name of [/Health/, "Refresh"]) await expect(main.getByRole("button", { name })).toBeVisible();
    await expect(main.getByRole("combobox")).toBeVisible();
    if ((await main.boundingBox())!.width < 720) await main.getByRole("button", { name: "Search Inbox" }).click();
    await expect(main.getByRole("searchbox")).toBeVisible();
    await checkLook(page, main);
    await noCutText(main);
    if (width >= 1440) {
      const bar = await main.getByRole("heading", { name: "Needs you" }).boundingBox(), search = await main.getByRole("searchbox").boundingBox();
      expect(Math.abs(bar!.y + bar!.height / 2 - search!.y - search!.height / 2), "the title and the search share one line").toBeLessThanOrEqual(2);
    }
    await shot(page, `needs-dark-${width}`);
    await page.evaluate(() => { document.documentElement.dataset.skin = "light"; });
    await shot(page, `needs-light-${width}`);
  });

  test(`fourteen mixed requests at ${width}px: every word of every row is there`, async ({ page }) => {
    const { main } = await open(page, width, { asks: [...BUSY] });
    await expect(rows(main)).toHaveCount(14);
    await expect(rows(main).filter({ hasText: "Which list should get" }).getByRole("button", { name: "Everybody on the list" })).toBeVisible();
    await expect(rows(main).filter({ hasText: "gemeinsamen Ordner aufräumen" })).toHaveCount(1);
    await checkLook(page, main);
    await noCutText(main);
    await main.locator("[data-box-body]").evaluate(el => el.scrollTo(0, 0));
    await shot(page, `needs-busy-dark-${width}`);
  });

  test(`German at ${width}px: no button and no line is cut`, async ({ page }) => {
    const { main } = await open(page, width, { asks: BUSY.slice(0, 5) }, { language: "de" });
    await expect(rows(main)).toHaveCount(5);
    await expect(main.getByText("Hier passiert nichts, bis du es sagst.")).toBeVisible();
    await answersApart(rows(main).first().getByRole("group").filter({ has: page.locator("[data-needs-quick]") }), width >= 900);
    await checkLook(page, main);
    await noCutText(main);
    await main.locator("[data-box-body]").evaluate(el => el.scrollTo(0, 0));
    await shot(page, `needs-german-dark-${width}`);
  });
}

test("the page follows its own room: the sidebar open or folded, nothing is lost", async ({ page }) => {
  // 768 to 1100 px starts with the sidebar folded to its pictures
  const { main } = await open(page, 900);
  await expect(rows(main)).toHaveCount(3);
  const folded = (await main.boundingBox())!.width;
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await expect.poll(async () => (await main.boundingBox())!.width).toBeLessThan(folded);
  await checkLook(page, main);
  await noCutText(main);
  await shot(page, "needs-side-dark-900");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect.poll(async () => (await main.boundingBox())!.width).toBeGreaterThan(1300);
  await checkLook(page, main);
  await noCutText(main);
  await shot(page, "needs-noside-dark-1440");
});

test("a finger reaches every control of the row, and a tap on the row opens it", async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const { main } = await open(page, 390);
  await expect(rows(main).getByRole("button", { name: "Approve", exact: true })).toHaveCount(3);
  await touchTargets(main);
  await rows(main).first().getByText("Orion wants to deploy the launch site").tap();
  await expect(page.getByRole("dialog")).toBeVisible();
  await shot(page, "needs-open-dark-390");
  await context.close();
});

test("a press answers at once: the button says so in the width it had, and the row goes when the answer is in", async ({ page }) => {
  let settle!: () => void;
  const { main, world } = await open(page, 1440, { hold: new Promise<void>(done => { settle = done; }) });
  const first = rows(main).first();
  const approve = first.locator("[data-needs-quick]").first();
  await expect(approve).toBeVisible();
  const at = (await approve.boundingBox())!, next = (await rows(main).nth(1).boundingBox())!;
  await approve.click();
  await expect(approve).toHaveAttribute("aria-busy", "true");
  await expect(approve).toContainText("Sending…");
  await expect(approve, "its own word stays in the spoken name").toHaveAccessibleName(/Approve/);
  const during = (await approve.boundingBox())!;
  expect(Math.abs(during.width - at.width), "the button keeps its width").toBeLessThanOrEqual(1);
  expect((await rows(main).nth(1).boundingBox())!.y, "the next row does not move").toBe(next.y);
  settle();
  // the pointer is still over the list: the slot stays, grey and without buttons, and only then says Answered
  await expect(main.locator('[data-needs-resolved="item-a"]')).toContainText("Answered");
  expect((await rows(main).first().boundingBox())!.y, "the row under the pointer's neighbour keeps its place").toBe(next.y);
  expect(world.answered).toHaveLength(1);
  await page.mouse.move(5, 5);
  await expect(main.locator("[data-needs-resolved]")).toHaveCount(0);
  await expect(rows(main)).toHaveCount(2);
});

for (const width of [320, 390]) for (const language of ["en", "de"]) {
  test(`${language} at ${width}px: while the list is held, Approve all goes and comes and no row moves`, async ({ page }) => {
    const { main, world } = await open(page, width, {}, { language });
    await expect(main.locator("[data-approve-all]")).toBeVisible();
    // the page reads its list every five seconds by itself; nothing outside the list is pressed, which would let it go
    const top = async () => (await main.locator('[data-needs-row="item-a"]').boundingBox())!.y;
    const at = await top();
    await rows(main).first().locator("p").first().hover();
    world.asks = [NORMAL[0]!];
    await expect(main.locator("[data-approve-all]")).toHaveCount(0);
    await expect(main.locator("[data-needs-resolved]")).toHaveCount(2);
    expect(await top(), "the button went, the row stays").toBe(at);
    world.asks = [...NORMAL];
    await expect(main.locator("[data-approve-all]")).toBeVisible();
    expect(await top(), "the button came back, the row stays").toBe(at);
  });

  test(`${language} at ${width}px: while the list is held, an Approve all that was not there opens no room above the rows`, async ({ page }) => {
    const { main, world } = await open(page, width, { asks: [NORMAL[0]!] }, { language });
    await expect(rows(main)).toHaveCount(1);
    await expect(rows(main).locator("[data-needs-quick]")).toHaveCount(2);
    const top = async () => (await main.locator('[data-needs-row="item-a"]').boundingBox())!.y;
    const alone = await top();
    await rows(main).first().locator("p").first().hover();
    world.asks = [...NORMAL];
    await expect(rows(main)).toHaveCount(3);
    expect(await top(), "nothing opens above the row under the finger").toBe(alone);
  });
}

for (const [width, y] of [[390, 360], [1280, 280]] as const) {
  test(`at ${width}px a list that comes up under a resting pointer holds still from the pointer's first movement, also within one row`, async ({ page }) => {
    let list = () => {}, cards = () => {};
    const pressed: string[] = [];
    page.on("request", request => { if (request.method() === "POST" && /approve-all\/apply|\/respond/.test(request.url())) pressed.push(request.url()); });
    const { main, world } = await open(page, width, { asks: [{ ...NORMAL[0]! }, { ...NORMAL[1]!, bot: "Orion" }], list: new Promise(done => { list = done; }), cards: new Promise(done => { cards = done; }) });
    const x = Math.round(width * 0.6), under = () => page.evaluate(([x, y]) => { const at = document.elementFromPoint(x!, y!)!; return { row: at.closest("[data-needs-row]")?.getAttribute("data-needs-row"), button: at.closest("button")?.outerHTML }; }, [x, y] as const);
    await page.mouse.move(x, y);
    list();
    await expect(rows(main)).toHaveCount(2);
    await expect(main.locator("[data-approve-all]")).toBeVisible(); // the page's own, in its head
    const before = await under();
    expect(before.row, "the pointer rests on a row").toBeTruthy();
    await page.waitForTimeout(300); // the browser tells a page about a pointer at rest a moment after it drew
    await page.mouse.move(x + 2, y + 1);
    const places = () => rows(main).evaluateAll(all => all.map(row => { const { x, y, width, height } = row.getBoundingClientRect(); return [x, y, width, height]; }));
    const stood = await places(), read = page.waitForResponse(/\/api\/threads\/thread-b\/messages/);
    cards();
    await read;
    await page.waitForTimeout(500);
    expect(await places()).toEqual(stood);
    await expect(main.locator("[data-needs-door]").getByRole("button", { name: /Approve/ })).toHaveCount(0);
    expect(await under()).toEqual(before);
    await page.mouse.down(); await page.mouse.up();
    await page.waitForTimeout(300);
    expect([pressed, world.answered], "nothing is approved").toEqual([[], []]);
  });
}

for (const width of [320, 390, 900, 1440]) {
  test(`at ${width}px Refresh stays where it is when the pointer comes to it from a held list`, async ({ page }) => {
    const { main, world } = await open(page, width);
    await expect(main.locator("[data-approve-all]")).toBeVisible();
    await rows(main).first().locator("p").first().hover();
    world.asks = [NORMAL[0]!];
    await expect(main.locator("[data-approve-all]")).toHaveCount(0);
    const refresh = main.getByRole("button", { name: "Refresh" });
    const at = (await refresh.boundingBox())!;
    // leaving the list ends the hold: what is under the pointer must still be what the person aimed at
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await expect(main.locator("[data-needs-resolved]")).toHaveCount(0);
    const now = (await refresh.boundingBox())!;
    expect([now.x, now.y]).toEqual([at.x, at.y]);
  });
}

/** What Approve all opens, says or fails with is in front of the person who pressed it, however far the list was scrolled:
 *  its button is in the fixed head, its steps are at the top of the list. */
const toTheEnd = async (main: Locator) => {
  await main.locator("[data-box-body]").evaluate(el => { el.scrollTo(0, el.scrollHeight); });
  await expect(rows(main).last()).toBeInViewport();
  await expect(rows(main).first()).not.toBeInViewport();
};
const PHONE = { app: "phone", cautionDismissed: true } as const;
for (const width of [320, 390]) {
  for (const { what, given, sees } of [
    { what: "the caution", given: { surface: { ...PHONE, cautionDismissed: false } }, sees: (main: Locator) => main.locator("[aria-labelledby=approve-all-caution]") },
    { what: "the phone's list", given: { surface: PHONE }, sees: (main: Locator) => main.locator("#approve-all-sheet") },
    { what: "a failure", given: { surface: PHONE, preview: "fails" }, sees: (main: Locator) => main.getByRole("alert") },
    { what: "the word that the list changed", given: { surface: PHONE, preview: "moved" }, sees: (main: Locator) => main.locator("[data-approve-all-line]") },
  ] satisfies Array<{ what: string; given: Partial<World>; sees: (main: Locator) => Locator }>) {
    test(`at ${width}px in a scrolled list, Approve all brings ${what} into view`, async ({ page }) => {
      const { main } = await open(page, width, { asks: [...BUSY], ...given });
      await expect(rows(main)).toHaveCount(14);
      await toTheEnd(main);
      await main.locator("[data-approve-all]").click();
      await expect(sees(main)).toBeVisible();
      await expect(sees(main)).toBeInViewport({ ratio: 1 });
    });
  }

  test(`at ${width}px in a scrolled list, the result of Approve all comes into view`, async ({ page }) => {
    let settle!: () => void;
    const { main } = await open(page, width, { asks: [...BUSY], surface: PHONE, apply: new Promise<void>(done => { settle = done; }) });
    await expect(rows(main)).toHaveCount(14);
    await main.locator("[data-approve-all]").click();
    await main.locator("[aria-labelledby=approve-all-sheet]").getByRole("button", { name: "Approve 13" }).click();
    await expect(main.locator("[data-approve-all]")).toBeDisabled();
    await toTheEnd(main);
    settle();
    await expect(main.locator("[data-approve-all-line]")).toBeInViewport({ ratio: 1 });
  });
}

test("on a computer in a scrolled list, the review, its result and a failure come into view", async ({ page }) => {
  let settle!: () => void;
  const { main, world } = await open(page, 1440, { asks: [...BUSY], preview: "fails", apply: new Promise<void>(done => { settle = done; }) });
  await expect(rows(main)).toHaveCount(14);
  await page.setViewportSize({ width: 1440, height: 420 });
  await toTheEnd(main);
  await main.locator("[data-approve-all]").click();
  await expect(main.getByRole("alert")).toBeInViewport({ ratio: 1 });
  world.preview = "answers";
  await toTheEnd(main);
  await main.locator("[data-approve-all]").click();
  await expect(main.locator("#approve-all-review")).toBeInViewport({ ratio: 1 });
  await main.locator("[data-review-approve]").click();
  await toTheEnd(main);
  settle();
  await expect(main.locator("[data-approve-all-line]")).toBeInViewport({ ratio: 1 });
});

// A finger or a pointer that rests on a row holds the list: a result that comes then moves nothing under it.
for (const { width, how } of [{ width: 320, how: "finger" }, { width: 390, how: "finger" }, { width: 1440, how: "pointer" }] as const) {
  test(`at ${width}px a ${how} on a row of a scrolled list: the result stands in the head and no row moves`, async ({ page }) => {
    let settle!: () => void;
    const { main } = await open(page, width, { asks: [...BUSY], ...(how === "finger" ? { surface: PHONE } : {}), apply: new Promise<void>(done => { settle = done; }) });
    await expect(rows(main)).toHaveCount(14);
    if (how === "pointer") await page.setViewportSize({ width, height: 420 });
    await main.locator("[data-approve-all]").click();
    if (how === "finger") await main.locator("[aria-labelledby=approve-all-sheet]").getByRole("button", { name: "Approve 13" }).click();
    else await main.locator("[data-review-approve]").click();
    await expect(main.locator("[data-approve-all]")).toBeDisabled();
    await toTheEnd(main);
    const row = rows(main).last(), at = (await row.boundingBox())!, x = at.x + 40, y = at.y + 12;
    if (how === "finger") await (await page.context().newCDPSession(page)).send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    else await page.mouse.move(x, y);
    // a browser that does not keep a scrolled list in place by itself (iPhone) shows the same
    await main.locator("[data-box-body]").evaluate(el => { (el as HTMLElement).style.overflowAnchor = "none"; });
    const seen = () => main.evaluate(el => [...el.querySelectorAll("li[data-needs-row]")].map(one => Math.round(one.getBoundingClientRect().top)));
    const before = await seen();
    settle();
    const line = main.locator("[data-approve-all-line]");
    await expect(line).toBeInViewport({ ratio: 1 });
    // not shot(): it moves the pointer and the list
    if (process.env.LOOK_NEEDS_SHOTS) await page.screenshot({ path: join(process.env.LOOK_NEEDS_SHOTS, `held-result-${width}.png`) });
    expect(await seen()).toEqual(before);
    await noSidewaysScroll(page, main);
    // let go by a press elsewhere: the line stays, now with its own room
    await main.locator("#inbox-title").click();
    await expect(line).toBeInViewport({ ratio: 1 });
  });
}

// The line lies over the rows while they are held: a press on it, also on its very edge, is a press on nothing.
for (const { width, how } of [{ width: 320, how: "finger" }, { width: 390, how: "finger" }, { width: 1440, how: "pointer" }] as const) {
  test(`at ${width}px a ${how} on the result line answers no card under it`, async ({ page }) => {
    let settle!: () => void;
    const { main, world } = await open(page, width, { asks: [...BUSY], ...(how === "finger" ? { surface: PHONE } : {}), apply: new Promise<void>(done => { settle = done; }) });
    await expect(rows(main)).toHaveCount(14);
    if (how === "pointer") await page.setViewportSize({ width, height: 420 });
    await main.locator("[data-approve-all]").click();
    if (how === "finger") await main.locator("[aria-labelledby=approve-all-sheet]").getByRole("button", { name: "Approve 13" }).click();
    else await main.locator("[data-review-approve]").click();
    await expect(main.locator("[data-approve-all]")).toBeDisabled();
    await toTheEnd(main);
    const cdp = await page.context().newCDPSession(page);
    if (how === "finger") await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const press = async (x: number, y: number) => {
      if (how === "pointer") { await page.mouse.move(x, y, { steps: 4 }); await page.mouse.down(); await page.mouse.up(); return; }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const rest = (await rows(main).last().boundingBox())!;
    if (how === "pointer") await page.mouse.move(rest.x + 40, rest.y + 12);
    else {
      // a finger that rests and slides off: it holds the list and presses nothing
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: rest.x + 40, y: rest.y + 12 }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    }
    settle();
    const line = main.locator("[data-approve-all-line]");
    await expect(line).toBeInViewport({ ratio: 1 });
    const over = () => line.evaluate(el => { const at = el.getBoundingClientRect(), list = document.querySelector("[data-box-body]")!.getBoundingClientRect(); return at.bottom - 2 > list.top; });
    expect(await over(), "the line lies over the held rows").toBe(true);
    // each time an answer button is scrolled to lie under that spot of the line
    const under = async (y: number) => main.evaluate((el, at) => {
      const list = el.querySelector("[data-box-body]")!;
      const button = [...el.querySelectorAll<HTMLElement>("li[data-needs-row]")].at(6)!.querySelector<HTMLElement>("[data-needs-quick]")!;
      const box = () => button.getBoundingClientRect();
      list.scrollTop += box().top + box().height / 2 - at;
      return { x: box().left + box().width / 2, y: box().top + box().height / 2 };
    }, y);
    const box = (await line.boundingBox())!;
    for (const y of [box.y + box.height / 2, box.y + box.height - 2]) {
      const at = await under(y);
      expect(Math.abs(at.y - y), "the button lies under that spot").toBeLessThan(2);
      // A sticky heading can catch a missed press before it reaches the card.
      expect(await line.evaluate((el, point) => el.contains(document.elementFromPoint(point.x, point.y)), { x: at.x, y }), "the result itself receives the press").toBe(true);
      await press(at.x, y);
      await page.waitForTimeout(400);
      expect(world.answered, "a press on the line answers nothing").toEqual([]);
    }
    // the same press beside the line answers the card: the presses above were real ones
    const free = await under(box.y + box.height + 120);
    await press(free.x, free.y);
    await expect.poll(() => world.answered.length).toBe(1);
  });
}

test("a list that is out of date says so in the head while a pointer rests on a scrolled list, and no row moves", async ({ page }) => {
  let settle!: () => void;
  const { main } = await open(page, 1440, { asks: [...BUSY], expired: true, apply: new Promise<void>(done => { settle = done; }) });
  await expect(rows(main)).toHaveCount(14);
  await page.setViewportSize({ width: 1440, height: 420 });
  await main.locator("[data-approve-all]").click();
  await main.locator("[data-review-approve]").click();
  await expect(main.locator("[data-approve-all]")).toBeDisabled();
  await toTheEnd(main);
  const row = (await rows(main).last().boundingBox())!;
  await page.mouse.move(row.x + 40, row.y + 12);
  await main.locator("[data-box-body]").evaluate(el => { (el as HTMLElement).style.overflowAnchor = "none"; });
  const seen = () => main.evaluate(el => [...el.querySelectorAll("li[data-needs-row]")].map(one => Math.round(one.getBoundingClientRect().top)));
  const before = await seen();
  settle();
  await expect(main.getByRole("button", { name: "Refresh list" })).toBeAttached();
  const line = main.getByText("This list is out of date. Nothing was approved.");
  await page.waitForTimeout(400);
  expect(await seen(), "no row moves under the pointer").toEqual(before);
  await expect(line).toHaveCount(1);
  await expect(line).toBeInViewport({ ratio: 1 });
});

test("answering the lowest row on screen scrolls nothing under the pointer", async ({ page }) => {
  const { main, world } = await open(page, 1440, { asks: [...BUSY] });
  await expect(rows(main)).toHaveCount(14);
  await page.setViewportSize({ width: 1440, height: 420 });
  const low = rows(main).nth(8), button = low.locator("[data-needs-quick]").first();
  await main.locator("[data-box-body]").evaluate((el, row) => { el.scrollTop += row!.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom; }, await low.elementHandle());
  const at = (await button.boundingBox())!;
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  const top = () => main.locator("[data-box-body]").evaluate(el => Math.round(el.scrollTop));
  const before = await top();
  await page.mouse.down(); await page.mouse.up();
  await expect.poll(() => world.answered.length).toBe(1);
  await expect(main.locator("[data-needs-resolved]")).toHaveCount(1);
  await page.waitForTimeout(300);
  expect(await top()).toBe(before);
});

// GitHub #46: a press that lands a little off, or a row that moves by a line, must never turn a yes into a no.
for (const { width, languages } of [{ width: 320, languages: ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"] }, { width: 390, languages: ["en", "de"] }, { width: 900, languages: ["de"] }, { width: 1440, languages: ["en", "de"] }]) for (const language of languages) {
  test(`${language} at ${width}px: Approve and Deny lie clearly apart on one line, also while an answer is out`, async ({ page }) => {
    let settle!: () => void;
    const { main } = await open(page, width, { hold: new Promise<void>(done => { settle = done; }) }, { language });
    await expect(rows(main).locator("[data-needs-quick]")).toHaveCount(6);
    const pairs = () => rows(main).evaluateAll(all => all.map(row => [...row.querySelectorAll("[data-needs-quick]")].map(one => { const { x, y, right, height } = one.getBoundingClientRect(); return { x, y, right, height }; })));
    const before = await pairs();
    for (const [yes, no] of before) {
      expect(no!.y, "both on one line").toBe(yes!.y);
      expect(no!.x - yes!.right, "clear space between them").toBeGreaterThanOrEqual(16);
      expect([yes!.x, no!.x], "the same places in every row").toEqual([before[0]![0]!.x, before[0]![1]!.x]);
    }
    await noCutText(main);
    await noSidewaysScroll(page, main);
    await rows(main).first().locator("[data-needs-quick]").first().click();
    await expect(rows(main).first().locator("[data-needs-quick]").first()).toHaveAttribute("aria-busy", "true");
    expect(await pairs(), "nothing moves while the answer is out").toEqual(before);
    await noCutText(main);
    await shot(page, `needs-pair-${language}-${width}`);
    settle();
  });
}

for (const width of [320, 390, 1440]) {
  test(`at ${width}px the open card's yes and no lie clearly apart on one line`, async ({ page }) => {
    const { main } = await open(page, width);
    await rows(main).first().getByRole("button", { name: "Show details" }).click();
    const yes = (await page.getByRole("button", { name: "Allow once" }).boundingBox())!, no = (await page.getByRole("group", { name: "Answer" }).getByRole("button", { name: "Deny" }).boundingBox())!;
    expect(no.y).toBe(yes.y);
    expect(no.x - yes.x - yes.width).toBeGreaterThanOrEqual(16);
  });
}

test("an open card has the one primary button; the page's own steps back", async ({ page }) => {
  const { main } = await open(page, 1440);
  await rows(main).first().getByRole("button", { name: "Show details" }).click();
  await expect(rows(main).first().getByRole("button", { name: "Allow once" })).toBeVisible();
  await expect(main.locator("[data-approve-all]")).toHaveAttribute("data-kind", "secondary");
  await noCutText(main);
  await shot(page, "needs-open-dark-1440");
  await rows(main).first().getByRole("button", { name: "Hide details" }).click();
  await expect(main.locator("[data-approve-all]")).toHaveAttribute("data-kind", "secondary");
  await expect(rows(main).first().locator('.lk-btn[data-kind="primary"]')).toHaveAccessibleName("Approve");
});

test("while it loads the page shows the shape of the list and claims nothing", async ({ page }) => {
  const { main } = await open(page, 1440, { read: "waits" });
  await expect(main.getByRole("status").filter({ hasText: "Loading…" })).toBeVisible();
  await expect(main.locator(".lk-count")).toHaveCount(0);
  await expect(main.getByText("Nothing is waiting on you right now.")).toHaveCount(0);
  await checkLook(page, main);
  await shot(page, "needs-loading-dark-1440");
});

test("a list that could not be read says so and never says nothing is waiting", async ({ page }) => {
  const { main } = await open(page, 1440, { read: "fails" });
  await expect(main.getByRole("alert")).toContainText("What is shown may be out of date.");
  await expect(main.getByText("Nothing is waiting on you right now.")).toHaveCount(0);
  await expect(main.locator(".lk-count")).toHaveCount(0);
  await checkLook(page, main);
  await shot(page, "needs-failed-dark-1440");
});

test("nothing waiting: one sentence, no number, no Approve all", async ({ page }) => {
  const { main } = await open(page, 1440, { asks: [] });
  await expect(main.getByRole("heading", { name: "Nothing is waiting on you right now." })).toBeVisible();
  await expect(main.locator(".lk-count")).toHaveCount(0);
  await expect(main.locator("[data-approve-all]")).toHaveCount(0);
  await checkLook(page, main);
  await shot(page, "needs-empty-dark-1440");
});

for (const width of [390, 820, 1000, 1440]) {
  test(`at ${width}px the owner can group, inspect a deletion and return to urgency without losing tabs`, async ({ page }) => {
    const asks: Ask[] = [...BUSY.slice(0, 11), { id: "archive", bot: "Moss", risk: "delete", wants: "Remove archived drafts", minutes: 5 }];
    const { main, world } = await open(page, width, { asks });
    const check = async (label: string) => {
      await expect(rows(main)).toHaveCount(12);
      await expect(main.getByText("File names not provided", { exact: true })).toBeVisible();
      await expect(main.getByRole("button", { name: "Allow once" })).toBeVisible();
      await expect(main.getByRole("navigation", { name: "Inbox views" }).getByRole("button")).toHaveText([/Needs you/, /Approvals/, /Decisions/, "Connections", "Routines", "Results", "All"]);
      await noSidewaysScroll(page, main);
      await noCutText(main);
      for (const skin of ["light", "dark"]) {
        await page.evaluate(value => { document.documentElement.dataset.skin = value; }, skin);
        await shot(page, `needs-${label}-${skin}-${width}`);
      }
    };
    await check("urgency");
    await main.getByRole("radio", { name: "By bot", exact: true }).click();
    await expect(main.getByRole("button", { name: /Approve all .* from Orion/ })).toBeVisible();
    await check("bybot");
    await page.reload();
    await expect(page.locator("aside").first()).toBeAttached();
    if (!await main.isVisible()) {
      if (width < 768) await page.getByRole("button", { name: "Open bot list" }).click();
      await page.locator('aside [data-door="needs-you"]').first().click();
    }
    await expect(main.getByRole("radio", { name: "By bot", exact: true })).toHaveAttribute("aria-checked", "true");
    await main.getByRole("radio", { name: "By urgency" }).click();
    await expect(main.getByRole("button", { name: /Approve all .* from Orion/ })).toHaveCount(0);
    expect(world.answered).toEqual([]);
  });
}

for (const mode of ["By urgency", "By bot"]) {
  test(`${mode} keeps the last approval in place when the group drops to one`, async ({ page }) => {
    const asks = [NORMAL[0]!, { ...NORMAL[1]!, bot: "Orion" }, { id: "sign", bot: "Juno", signIn: true, minutes: 1 }];
    const { main } = await open(page, 390, { asks });
    await main.getByRole("radio", { name: mode, exact: true }).click();
    const bulk = main.locator("[data-needs-bot-approve-all]");
    await expect(bulk).toHaveText(["Approve all 2 from Orion"]);
    const last = rows(main).last().getByRole("button", { name: "Approve", exact: true });
    const before = (await last.boundingBox())!.y;
    await rows(main).getByRole("button", { name: "Approve", exact: true }).first().click();
    await expect(main.locator('[data-needs-resolved="item-a"]')).toBeVisible();
    await expect(bulk).toHaveCount(0);
    expect((await last.boundingBox())!.y).toBe(before);
  });
}

test.describe("holding mixed groups", () => {
  test.use({ hasTouch: true });
  for (const width of [390, 1440]) test(`at ${width}px the second Yes stays steady under a tap`, async ({ page }) => {
    const asks = [NORMAL[0]!, { ...NORMAL[1]!, bot: "Orion" }, ...["first", "second"].map((id, i) => ({
      id, bot: "Orion", minutes: 5 - i, question: { text: `Send the ${id} draft?`, options: ["Yes", "No"] },
    }))];
    let release!: () => void;
    const { main, world } = await open(page, width, { asks, hold: new Promise<void>(done => { release = done; }) });
    await page.mouse.move(0, 0);
    const bulk = main.locator("[data-needs-bot-approve-all]");
    await expect(bulk).toHaveText(["Approve all 2 from Orion"]);
    await expect(main.locator("[data-approve-all]")).toHaveAccessibleName(/Approve all 2/);
    const yes = rows(main).filter({ hasText: "Send the second draft?" }).getByRole("button", { name: "Yes" });
    await yes.scrollIntoViewIfNeeded();
    const positions = () => rows(main).evaluateAll(all => all.map(row => row.getBoundingClientRect().top));
    const before = await positions();
    const at = (await yes.boundingBox())!;
    try {
      await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
      expect(await positions(), "holding the list must not move any question").toEqual(before);
      await expect(bulk).toHaveText(["Approve all 2 from Orion"]);
      await expect.poll(() => world.answered).toEqual([expect.objectContaining({ requestId: "req-second", answers: [{ id: "q1", selected: ["Yes"] }] })]);
      await shot(page, `steady-${width}`);
    } finally { release(); }
  });
});

for (const width of [390, 1440]) test(`at ${width}px settling a risky preview keeps the next Allow once under the pointer`, async ({ page }) => {
  const asks = NORMAL.map(ask => ({ ...ask, risk: "delete" as const, wants: `Remove draft ${ask.id}`,
    command: ask.id === "b" ? "Remove drafts\nfirst\nsecond\nthird" : "Remove draft" }));
  let release!: () => void;
  const { main, world } = await open(page, width, { asks, hold: new Promise<void>(done => { release = done; }) });
  const allow = (id: string) => page.locator(`[data-needs-row="item-${id}"]`).getByRole("button", { name: "Allow once" });
  const toggle = main.locator('[data-needs-open="item-b"]');
  await expect(rows(main).getByRole("button", { name: "Allow once" })).toHaveCount(3);
  if (width === 1440) {
    await toggle.click();
    await expect(allow("b")).toHaveCount(0);
    await toggle.click();
  }
  await allow("a").click();
  await expect.poll(() => world.answered.map(body => body.requestId)).toEqual(["req-a"]);
  // On a phone the sheet covers A, so open it while A's answer is on the way.
  if (width === 390) {
    await toggle.click();
    await expect(page.getByRole("dialog").getByRole("button", { name: "Allow once" })).toBeVisible();
  }
  await allow("b").hover();
  const positions = () => page.locator('[data-needs-row] [aria-label="Answer"] button:first-child').evaluateAll(buttons =>
    buttons.map(button => {
      const { x, y } = button.getBoundingClientRect();
      return { id: button.closest<HTMLElement>("[data-needs-row]")!.dataset.needsRow, x, y };
    }).filter(button => button.id !== "item-a"));
  const before = await positions();
  const box = (await allow("b").boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  const underPointer = () => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-needs-row]")?.dataset.needsRow, { x, y });
  expect(await underPointer()).toBe("item-b");
  release();
  await expect(main.locator('[data-needs-resolved="item-a"]')).toBeAttached();
  const after = await positions();
  console.log(`Risky ${width}px`, JSON.stringify({ before, after, underPointer: await underPointer() }));
  expect(after).toEqual(before);
  await page.mouse.click(x, y);
  await expect.poll(() => world.answered.map(body => body.requestId)).toEqual(["req-a", "req-b"]);
});

test("a risky preview keeps its pending Deny across the phone sheet", async ({ page }) => {
  let release!: () => void;
  const { main, world } = await open(page, 390, { asks: [{ ...NORMAL[0]!, risk: "delete" }], hold: new Promise<void>(done => { release = done; }) });
  const row = rows(main).first();
  await row.getByRole("button", { name: "Deny", exact: true }).click();
  try {
    await expect.poll(() => world.answered.map(body => body.behavior)).toEqual(["deny"]);
    await row.locator("[data-needs-open]").click();
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByRole("group", { name: "Answer" })).toBeVisible();
    expect(await sheet.getByRole("button", { name: "Allow once" }).isDisabled()).toBe(true);
    await sheet.locator("[data-phone-sheet-close]").click();
    await expect(row.getByRole("button", { name: "Deny", exact: true })).toBeDisabled();
    expect(world.answered).toHaveLength(1);
  } finally { release(); }
});

test("a risky preview can be hidden and reopened on desktop", async ({ page }) => {
  const { main, world } = await open(page, 1440, { asks: [{ ...NORMAL[0]!, risk: "delete", wants: "Remove archived drafts" }] });
  const row = rows(main).first();
  await expect(row.getByText("File names not provided")).toBeVisible();
  const toggle = row.locator("[data-needs-open]");
  await expect(toggle).toHaveAccessibleName("Hide details");
  await toggle.click();
  await expect(row.getByText("File names not provided")).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Allow once" })).toHaveCount(0);
  await expect(toggle).toHaveAccessibleName("Show details");
  await shot(page, "hidden-1440");
  await toggle.click();
  await expect(row.getByText("File names not provided")).toBeVisible();
  await expect(row.getByRole("button", { name: "Allow once" })).toBeVisible();
  await shot(page, "reopened-1440");
  expect(world.answered).toEqual([]);
});

for (const width of [390, 1440]) {
  test(`at ${width}px two approvals keep the bulk action beside a sign-in and question, one alone does not`, async ({ page }) => {
    const ordinary = NORMAL[0]!;
    const asks = [ordinary, { ...NORMAL[1]!, risk: "delete" as const, wants: "Remove archived drafts" },
      BUSY[3]!, { id: "sign", bot: "Juno", signIn: true, minutes: 1 }];
    const { main, world } = await open(page, width, { asks, surface: { app: width === 390 ? "phone" : "desktop", cautionDismissed: false } });
    const tabs = main.getByRole("navigation", { name: "Inbox views" });
    for (const [view, count] of [["Needs you", 4], ["Approvals", 2]] as const) {
      await tabs.getByRole("button", { name: `${view} (${count})` }).click();
      await expect(rows(main)).toHaveCount(count);
      await expect(main.locator("[data-approve-all]")).toHaveAccessibleName(/Approve all 1/);
      await expect(main.getByText(/1 need.*look/).first()).toBeVisible();
      await expect(main.getByText("File names not provided", { exact: true })).toBeVisible();
      await shot(page, `two-${count}-${width}`);
    }
    const badge = page.locator(width === 390 ? "[data-phone-needs-count]" : "[data-needs-you-count]:visible");
    await expect(badge).toHaveText("4");
    world.asks = [ordinary];
    await main.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(rows(main)).toHaveCount(1);
    await expect(main.locator("[data-approve-all]")).toHaveCount(0);
    await expect(rows(main).getByRole("button", { name: "Approve", exact: true })).toBeVisible();
    await expect(badge).toHaveText("1");
    await shot(page, `one-${width}`);
    expect(world.answered).toEqual([]);
  });
}
